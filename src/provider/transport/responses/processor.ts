import type * as vscode from "vscode";
import type { DataPartCtor } from "../../../shared/conversion/dataPart";
import { dataPartCtor } from "../../../shared/conversion/dataPart";
import { isSafeMimeType } from "../../../shared/conversion/mime";
import type { EncryptedReasoningStamp, ThinkingPartCtor } from "../../../shared/conversion/thinkingPart";
import { thinkingPartCtor } from "../../../shared/conversion/thinkingPart";
import { errorLabel } from "../../../shared/util/errorLabel";
import { tryParseJSONObject } from "../../../shared/util/json";
import { decodeBase64Strict } from "../streaming/media";
import type { RequestFacts, ToolCallIdSource } from "../streaming/partEmitter";
import { flushArgsText, PartEmitter, toolCallFlushError } from "../streaming/partEmitter";
import { sseFrames } from "../streaming/sse";
import { streamErrorFrame } from "../transportErrors";
import type { ResponsesEvent, ResponsesOutputItem, ResponsesUsage } from "./wire";
import { parseResponsesEvent } from "./wire";

/**
 * The image tool's output formats (the SDK's vocabulary) this decoder hands the host, each mapped to the mime stamped on
 * the DataPart. svg rides as the chat decoder admits it: an image/* mime past the safe-mime gate goes out as a part.
 */
const IMAGE_FORMAT_MIMES: Readonly<Record<string, string>> = {
	png: "image/png",
	jpeg: "image/jpeg",
	webp: "image/webp",
	gif: "image/gif",
	svg: "image/svg+xml",
};

type FunctionCallItem = Extract<ResponsesOutputItem, { type: "function_call" }>;
type ReasoningItem = Extract<ResponsesOutputItem, { type: "reasoning" }>;
type ImageGenerationItem = Extract<ResponsesOutputItem, { type: "image_generation_call" }>;

/** The keys an event may name a function_call item by: argument events carry the first two, item events all three. */
interface CallKeys {
	id?: string | undefined;
	index?: number | undefined;
	callId?: string | undefined;
}

/** A function_call item between its first event and its output_item.done. */
interface PendingCall {
	callId: string | undefined;
	name: string | undefined;
	args: string;
}

interface RequestState {
	calls: CallLedger;
	/** Reasoning item ids that streamed text, so output_item.done does not repeat their summary. */
	streamedReasoning: Set<string>;
	/** Reasoning item ids whose output_item.done ran, so a repeat emits neither summary nor stamp again. */
	doneReasoning: Set<string>;
	invalidToolCalls: number;
	cutByOutputLimit: boolean;
	ignoredEvents: number;
	/** One log per request, so a burst of bad items cannot flood the issue-report buffer. */
	loggedImageSkip: boolean;
}

/**
 * The function_call items of one response, reachable by item id, output index, and call id: the argument events
 * carry the first two, not always both, and an item event carries all three. The keys one event names belong to one
 * item: open records they reach are joined, or retired together once any of them is retired, so no item emits twice.
 */
class CallLedger {
	private readonly _open = new Set<PendingCall>();
	private readonly _byId = new Map<string, PendingCall>();
	private readonly _byIndex = new Map<number, PendingCall>();
	private readonly _byCallId = new Map<string, PendingCall>();
	private readonly _retiredIds = new Set<string>();
	private readonly _retiredIndexes = new Set<number>();
	private readonly _retiredCallIds = new Set<string>();

	/**
	 * The item's record, created on first sight; undefined once the item is retired. An event with no key at all gets
	 * a record nothing can reach again: a keyless done item still emits once, keyless argument text goes nowhere.
	 */
	track(keys: CallKeys): PendingCall | undefined {
		const known = this.recordsUnder(keys);
		if (this.isRetired(keys)) {
			for (const alias of known) {
				this.retire(alias);
			}
			return undefined;
		}

		const call = known[0] ?? { callId: undefined, name: undefined, args: "" };
		for (const other of known.slice(1)) {
			this.join(call, other);
		}

		const { id, index, callId } = keys;
		if (id === undefined && index === undefined && callId === undefined) {
			return call;
		}
		this._open.add(call);
		if (id !== undefined) {
			this._byId.set(id, call);
		}
		if (index !== undefined) {
			this._byIndex.set(index, call);
		}
		if (callId !== undefined) {
			this._byCallId.set(callId, call);
		}
		return call;
	}

	private isRetired({ id, index, callId }: CallKeys): boolean {
		return (
			(id !== undefined && this._retiredIds.has(id)) ||
			(index !== undefined && this._retiredIndexes.has(index)) ||
			(callId !== undefined && this._retiredCallIds.has(callId))
		);
	}

	/** The distinct open records the keys reach, in key order. */
	private recordsUnder({ id, index, callId }: CallKeys): PendingCall[] {
		const reached = [
			id === undefined ? undefined : this._byId.get(id),
			index === undefined ? undefined : this._byIndex.get(index),
			callId === undefined ? undefined : this._byCallId.get(callId),
		];
		const distinct: PendingCall[] = [];
		for (const call of reached) {
			if (call !== undefined && !distinct.includes(call)) {
				distinct.push(call);
			}
		}
		return distinct;
	}

	/**
	 * The first record keeps what it has and takes the name and call id it lacks; the other's keys now reach the first.
	 * The other's argument text is dropped: no server splits one item's arguments across disjoint keys, and keeping it
	 * would undo an authoritative empty replacement.
	 */
	private join(call: PendingCall, other: PendingCall): void {
		call.callId = call.callId ?? other.callId;
		call.name = call.name ?? other.name;
		CallLedger.repoint(this._byId, other, call);
		CallLedger.repoint(this._byIndex, other, call);
		CallLedger.repoint(this._byCallId, other, call);
		this._open.delete(other);
	}

	private static repoint<K>(keys: Map<K, PendingCall>, from: PendingCall, to: PendingCall): void {
		for (const [key, call] of keys) {
			if (call === from) {
				keys.set(key, to);
			}
		}
	}

	retire(call: PendingCall): void {
		this._open.delete(call);
		CallLedger.forget(this._byId, this._retiredIds, call);
		CallLedger.forget(this._byIndex, this._retiredIndexes, call);
		CallLedger.forget(this._byCallId, this._retiredCallIds, call);
	}

	private static forget<K>(keys: Map<K, PendingCall>, retired: Set<K>, call: PendingCall): void {
		for (const [key, open] of keys) {
			if (open === call) {
				keys.delete(key);
				retired.add(key);
			}
		}
	}

	unfinished(): PendingCall[] {
		return Array.from(this._open);
	}
}

function freshRequestState(): RequestState {
	return {
		calls: new CallLedger(),
		streamedReasoning: new Set(),
		doneReasoning: new Set(),
		invalidToolCalls: 0,
		cutByOutputLimit: false,
		ignoredEvents: 0,
		loggedImageSkip: false,
	};
}

/**
 * The Responses usage counts under the chat keys, so the shared usage trailer and the "Token usage" log line read one
 * shape (streaming/usage.ts).
 */
function chatUsageOf(usage: ResponsesUsage): Record<string, unknown> {
	const record: Record<string, unknown> = {};
	if (usage.input_tokens !== undefined) {
		record.prompt_tokens = usage.input_tokens;
	}
	if (usage.output_tokens !== undefined) {
		record.completion_tokens = usage.output_tokens;
	}
	if (usage.total_tokens !== undefined) {
		record.total_tokens = usage.total_tokens;
	}

	const cached = usage.input_tokens_details?.cached_tokens;
	if (cached !== undefined) {
		record.prompt_tokens_details = { cached_tokens: cached };
	}
	const reasoning = usage.output_tokens_details?.reasoning_tokens;
	if (reasoning !== undefined) {
		record.completion_tokens_details = { reasoning_tokens: reasoning };
	}
	return record;
}

/** The events a [DONE] frame retires: each would otherwise fail a reply the user has already watched complete. */
function isErrorEvent(event: ResponsesEvent): boolean {
	return event.type === "error" || event.type === "response.failed" || event.type === "error_envelope";
}

/**
 * The /v1/responses stream decoder: Responses API events in, VS Code parts out through the same PartEmitter as the
 * chat decoder. It builds no part itself.
 */
export class ResponsesStreamProcessor {
	private _req: RequestState;
	private readonly _parts: PartEmitter;
	private readonly _log: (message: string, data?: unknown) => void;

	constructor(
		toolCallIds: ToolCallIdSource,
		log: (message: string, data?: unknown) => void,
		progress: vscode.Progress<vscode.LanguageModelResponsePart>,
		partCtor: ThinkingPartCtor | null | undefined = thinkingPartCtor,
		dataCtor: DataPartCtor | null | undefined = dataPartCtor,
		request: RequestFacts = {}
	) {
		this._req = freshRequestState();
		this._parts = new PartEmitter(toolCallIds, log, progress, partCtor, dataCtor, request.hostToolName);
		this._log = log;
	}

	/**
	 * Every way a request ends (the finish, an error event, a reader failure) closes the emitter here, so its two
	 * end-of-request log lines and the ignored-event count report exactly once.
	 */
	private closeRequest(): void {
		if (this._req.ignoredEvents > 0) {
			// A count only: the event type strings are server text.
			this._log("Ignoring unhandled Responses events", { count: this._req.ignoredEvents });
		}
		this._parts.close();
		this._req = freshRequestState();
	}

	async processStreamingResponse(
		responseBody: ReadableStream<Uint8Array>,
		token: vscode.CancellationToken
	): Promise<void> {
		// [DONE] is the chat endpoint's frame; a proxy that sends one here ends nothing, since only EOF finishes. It does
		// retire the error events, so a straggler cannot fail a reply the user has already watched complete.
		let sawDone = false;
		try {
			for await (const frame of sseFrames(responseBody, token)) {
				if (frame.kind === "done") {
					sawDone = true;
					continue;
				}
				const data = frame.payload;
				let payload: unknown;
				try {
					payload = JSON.parse(data);
				} catch (e) {
					// Classifications only: neither the raw line nor the JSON error message (V8 embeds an input
					// excerpt) may reach the logs.
					this._log("Skipping malformed SSE line", { length: data.length, errorClass: errorLabel(e) });
					continue;
				}
				const event = parseResponsesEvent(payload);
				if (event === undefined || (sawDone && isErrorEvent(event))) {
					this._req.ignoredEvents += 1;
					continue;
				}
				this.processEvent(event);
			}
		} catch (e) {
			// A failed request has no end-of-stream finish: nothing buffered may flush behind the error.
			this.closeRequest();
			throw e;
		}
		this.endOfStream(!token.isCancellationRequested);
	}

	/** The one finish, run at EOF: the pending calls flush, then the emitter closes whatever the flush did. */
	private endOfStream(finishedNormally: boolean): void {
		try {
			this.finishStream(finishedNormally);
		} finally {
			this.closeRequest();
		}
	}

	/**
	 * The error events throw the classified transport error, so a stream that dies after the 200 never ends as a silent
	 * truncation.
	 */
	private processEvent(event: ResponsesEvent): void {
		switch (event.type) {
			case "response.output_item.added":
				this.itemAdded(event.item, event.output_index);
				break;
			case "response.output_item.done":
				this.itemDone(event.item, event.output_index);
				break;
			case "response.function_call_arguments.delta": {
				const call = this._req.calls.track({ id: event.item_id, index: event.output_index });
				if (call !== undefined) {
					call.args += event.delta;
				}
				break;
			}
			case "response.function_call_arguments.done": {
				const call = this._req.calls.track({ id: event.item_id, index: event.output_index });
				if (call !== undefined) {
					call.args = event.arguments;
				}
				break;
			}
			case "response.output_text.delta":
				this._parts.emitText(event.delta);
				break;
			case "response.refusal.delta":
				this._parts.emitRefusal(event.delta);
				break;
			case "response.output_text.annotation.added":
				this._parts.recordSource(event.annotation.url, event.annotation.title);
				break;
			case "response.reasoning_summary_text.delta":
			case "response.reasoning_text.delta":
				if (event.delta !== "" && event.item_id !== undefined) {
					this._req.streamedReasoning.add(event.item_id);
				}
				this._parts.emitThinking({ text: event.delta, id: event.item_id });
				break;
			case "response.completed":
			case "response.incomplete":
				if (event.response.usage !== undefined) {
					this._parts.retainUsage(chatUsageOf(event.response.usage));
				}
				if (event.response.incomplete_details?.reason === "max_output_tokens") {
					this._req.cutByOutputLimit = true;
				}
				break;
			case "response.failed":
				throw streamErrorFrame({ ...event.response.error, type: "response.failed" });
			case "error":
				throw streamErrorFrame({ code: event.code, message: event.message, param: event.param, type: "error" });
			case "error_envelope":
				throw streamErrorFrame(event.error);
			default: {
				// Exhaustive by construction: a new wire event must land a case here, never fall through unseen.
				const unhandled: never = event;
				throw new Error(`unhandled Responses event ${(unhandled as { type: string }).type}`);
			}
		}
	}

	private itemAdded(item: FunctionCallItem, index: number | undefined): void {
		this._parts.beginToolCalls();
		this.trackCall(item, index);
	}

	private itemDone(item: ResponsesOutputItem, index: number | undefined): void {
		switch (item.type) {
			case "function_call":
				this.completeCall(item, index);
				break;
			case "reasoning":
				this.completeReasoning(item);
				break;
			case "image_generation_call":
				this.completeImage(item);
				break;
			default: {
				// Exhaustive by construction: a new output item kind must land a case here, never fall through unseen.
				const unhandled: never = item;
				throw new Error(`unhandled Responses output item ${(unhandled as { type: string }).type}`);
			}
		}
	}

	/** The item's own fields win over what earlier events left; an empty arguments string leaves the deltas standing. */
	private trackCall(item: FunctionCallItem, index: number | undefined): PendingCall | undefined {
		const call = this._req.calls.track({ id: item.id, index, callId: item.call_id });
		if (call === undefined) {
			return undefined;
		}
		call.callId = item.call_id ?? call.callId;
		call.name = item.name ?? call.name;
		if (item.arguments !== undefined && item.arguments !== "") {
			call.args = item.arguments;
		}
		return call;
	}

	private completeCall(item: FunctionCallItem, index: number | undefined): void {
		const call = this.trackCall(item, index);
		if (call === undefined) {
			return;
		}
		this._req.calls.retire(call);

		if (item.status === "incomplete") {
			// The server cut the call short, so the arguments are not what the model meant to send: never run, counted
			// for the end-of-stream error like a chat call cut under finish_reason "length".
			this._log("Dropping incomplete tool call", { argsLength: call.args.length });
			this._req.invalidToolCalls += 1;
			return;
		}
		this.emitCall(call, flushArgsText(call.args));
	}

	/** A body that is not a JSON object is counted for the end-of-stream error instead of going out. */
	private emitCall(call: PendingCall, argsText: string): void {
		const parsed = tryParseJSONObject(argsText);
		if (!parsed.ok) {
			// Classification only: the arguments are response text, and so is a server-minted call id.
			this._log("Invalid JSON for tool call", { argsLength: argsText.length });
			this._req.invalidToolCalls += 1;
			return;
		}
		this._parts.beginToolCalls();
		this._parts.emitToolCall({ id: call.callId, name: call.name ?? "unknown_tool", parsedArgs: parsed.value });
	}

	/**
	 * The summary goes out only when none of it streamed. The encrypted content rides an empty part whose metadata is
	 * the stamp shared/conversion/messages.ts reads back, and the stamp needs the item id, so an item without one keeps
	 * its summary and loses the stamp.
	 */
	private completeReasoning(item: ReasoningItem): void {
		const id = item.id === "" ? undefined : item.id;

		if (id !== undefined) {
			if (this._req.doneReasoning.has(id)) {
				return;
			}
			this._req.doneReasoning.add(id);
		}

		if (id === undefined || !this._req.streamedReasoning.has(id)) {
			// Summary entries are separate paragraphs.
			const summary = item.summary.flatMap((entry) => (entry.text ? [entry.text] : [])).join("\n\n");
			if (summary !== "") {
				this._parts.emitThinking({ text: summary, id });
			}
		}

		if (id !== undefined && item.encrypted_content) {
			const stamp: EncryptedReasoningStamp = { type: "reasoning", id, encrypted_content: item.encrypted_content };
			this._parts.emitThinking({ text: "", id, metadata: stamp });
		}
	}

	private completeImage(item: ImageGenerationItem): void {
		if (!this._parts.canEmitDataParts()) {
			return;
		}
		const mime = IMAGE_FORMAT_MIMES[item.output_format];
		const bytes = item.result === undefined ? undefined : decodeBase64Strict(item.result);
		if (mime === undefined || !isSafeMimeType(mime) || bytes === undefined || bytes.length === 0) {
			if (!this._req.loggedImageSkip) {
				this._req.loggedImageSkip = true;
				// Classification only: the result and the format are response text.
				this._log("Skipping generated image: undecodable result or unsupported format");
			}
			return;
		}
		this._parts.emitDataPart(bytes, mime);
	}

	/**
	 * finishedNormally is false only when the request was cancelled: the open calls are dropped. flushArgsText's
	 * empty-argument reading applies only to a complete, uncut stream: a call the output limit cut off before any
	 * argument bytes classifies instead of running with arguments the model never sent.
	 */
	private finishStream(finishedNormally: boolean): void {
		if (!finishedNormally) {
			return;
		}

		const emptyArgsAreNoArgs = !this._req.cutByOutputLimit;
		for (const call of this._req.calls.unfinished()) {
			this.emitCall(call, emptyArgsAreNoArgs ? flushArgsText(call.args) : call.args);
		}

		if (this._req.invalidToolCalls > 0) {
			throw toolCallFlushError(this._req.invalidToolCalls, this._req.cutByOutputLimit);
		}

		this._parts.finish();
	}
}
