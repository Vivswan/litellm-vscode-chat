import type * as vscode from "vscode";
import type { DataPartCtor } from "../../../shared/conversion/dataPart";
import { dataPartCtor } from "../../../shared/conversion/dataPart";
import { isSafeMimeType } from "../../../shared/conversion/mime";
import type { EncryptedReasoningStamp, ThinkingPartCtor } from "../../../shared/conversion/thinkingPart";
import { thinkingPartCtor } from "../../../shared/conversion/thinkingPart";
import { errorLabel } from "../../../shared/util/errorLabel";
import { tryParseJSONObject } from "../../../shared/util/json";
import { decodeBase64Strict } from "../streaming/media";
import type { RequestFacts, ToolCallCut, ToolCallIdSource } from "../streaming/partEmitter";
import { dropCountsUnder, flushArgsText, PartEmitter, toolCallFlushError } from "../streaming/partEmitter";
import { sseFrames } from "../streaming/sse";
import { streamErrorFrame } from "../transportErrors";
import type { ResponsesEvent, ResponsesOutputItem, ResponsesUsage } from "./wire";
import { parseResponsesEvent } from "./wire";

/**
 * The image tool's output formats (the SDK's vocabulary) this decoder hands the host, each mapped to the mime stamped on
 * the DataPart. svg rides as the chat decoder admits it: an image/* mime past the safe-mime gate goes out as a part.
 * A Map, since the key is the server's string: a record read would reach Object.prototype ("constructor").
 */
const IMAGE_FORMAT_MIMES: ReadonlyMap<string, string> = new Map([
	["png", "image/png"],
	["jpeg", "image/jpeg"],
	["webp", "image/webp"],
	["gif", "image/gif"],
	["svg", "image/svg+xml"],
]);

type FunctionCallItem = Extract<ResponsesOutputItem, { type: "function_call" }>;
type ReasoningItem = Extract<ResponsesOutputItem, { type: "reasoning" }>;
type ImageGenerationItem = Extract<ResponsesOutputItem, { type: "image_generation_call" }>;
type TerminalResponse = Extract<ResponsesEvent, { type: "response.completed" }>["response"];

/** The keys an event may name a function_call item by: argument events carry the first two, item events all three. */
interface CallKeys {
	id?: string | undefined;
	index?: number | undefined;
	callId?: string | undefined;
}

/** A function_call item between its first event and its settlement. */
interface PendingCall {
	/** The server's call_id, once an event carried it; the host's tool call rides under it. */
	callId: string | undefined;

	/** The tool's wire name, once an event carried it. */
	name: string | undefined;

	/** The argument text so far: deltas appended, a done event's or done item's non-empty string replacing them. */
	args: string;

	/** Whether a stream event placed the item at an output index; a terminal item elsewhere then claims no orphan. */
	indexed: boolean;
}

/** One side of the ledger, its records by item id, output index, and call id: the open side, or the retired side. */
interface KeyMaps {
	byId: Map<string, PendingCall>;
	byIndex: Map<number, PendingCall>;
	byCallId: Map<string, PendingCall>;
}

function freshKeyMaps(): KeyMaps {
	return { byId: new Map(), byIndex: new Map(), byCallId: new Map() };
}

/** Whether the event named its item at all; one that did not gets a record nothing can reach again. */
function namesItem({ id, index, callId }: CallKeys): boolean {
	return id !== undefined || index !== undefined || callId !== undefined;
}

/** The distinct records the keys reach on one side, in key order. */
function recordsUnder({ id, index, callId }: CallKeys, side: KeyMaps): PendingCall[] {
	const reached = [
		id === undefined ? undefined : side.byId.get(id),
		index === undefined ? undefined : side.byIndex.get(index),
		callId === undefined ? undefined : side.byCallId.get(callId),
	];
	const distinct: PendingCall[] = [];
	for (const call of reached) {
		if (call !== undefined && !distinct.includes(call)) {
			distinct.push(call);
		}
	}
	return distinct;
}

function repoint<K>(keys: Map<K, PendingCall>, from: PendingCall, to: PendingCall): void {
	for (const [key, call] of keys) {
		if (call === from) {
			keys.set(key, to);
		}
	}
}

/** The call's keys move from the open map to the retired one, the record with them. */
function forget<K>(open: Map<K, PendingCall>, retired: Map<K, PendingCall>, call: PendingCall): void {
	for (const [key, known] of open) {
		if (known === call) {
			open.delete(key);
			retired.set(key, call);
		}
	}
}

interface RequestState {
	calls: CallLedger;
	/** Reasoning item ids that streamed text, so output_item.done does not repeat their summary. */
	streamedReasoning: Set<string>;
	/** Reasoning item ids whose output_item.done ran, so a repeat emits neither summary nor stamp again. */
	doneReasoning: Set<string>;
	/** The response's own incomplete reason as a cut; any cut also stops empty arguments reading as none. */
	responseCut: ToolCallCut | undefined;
	/** Calls the server cut, by an item's status or a pending call left unparsable under a cut response. */
	cutCalls: number;
	/** Calls whose complete arguments were not a JSON object. */
	invalidJsonCalls: number;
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
	private readonly _unfinished = new Set<PendingCall>();
	private readonly _open = freshKeyMaps();
	private readonly _retired = freshKeyMaps();

	/**
	 * The item's record, created on first sight; undefined once the item is retired. An event with no key at all gets
	 * a record nothing can reach again: a keyless done item still emits once, keyless argument text goes nowhere.
	 */
	track(keys: CallKeys): PendingCall | undefined {
		const known = recordsUnder(keys, this._open);
		if (this.isRetired(keys)) {
			for (const alias of known) {
				this.retire(alias);
			}
			this.bindRetired(keys);
			return undefined;
		}

		const call = known[0] ?? { callId: undefined, name: undefined, args: "", indexed: false };
		for (const other of known.slice(1)) {
			this.join(call, other);
		}

		if (!namesItem(keys)) {
			return call;
		}
		this._unfinished.add(call);
		const { id, index, callId } = keys;
		if (id !== undefined) {
			this._open.byId.set(id, call);
		}
		if (index !== undefined) {
			this._open.byIndex.set(index, call);
			call.indexed = true;
		}
		if (callId !== undefined) {
			this._open.byCallId.set(callId, call);
		}
		return call;
	}

	private isRetired(keys: CallKeys): boolean {
		return recordsUnder(keys, this._retired).length > 0;
	}

	/**
	 * A late event naming a retired item: every key it carries binds to the retired record, so a later event under a key
	 * it added finds the item settled, and an index among them is the item's placement.
	 */
	private bindRetired(keys: CallKeys): void {
		const [retired] = recordsUnder(keys, this._retired);
		if (retired === undefined) {
			return;
		}
		const { id, index, callId } = keys;
		if (id !== undefined) {
			this._retired.byId.set(id, retired);
		}
		if (index !== undefined) {
			this._retired.byIndex.set(index, retired);
			retired.indexed = true;
		}
		if (callId !== undefined) {
			this._retired.byCallId.set(callId, retired);
		}
	}

	/** The other's argument text is dropped, on the assumption that no server splits one item's arguments across disjoint keys. */
	private join(call: PendingCall, other: PendingCall): void {
		call.callId = call.callId ?? other.callId;
		call.name = call.name ?? other.name;
		call.indexed = call.indexed || other.indexed;
		repoint(this._open.byId, other, call);
		repoint(this._open.byIndex, other, call);
		repoint(this._open.byCallId, other, call);
		this._unfinished.delete(other);
	}

	retire(call: PendingCall): void {
		this._unfinished.delete(call);
		forget(this._open.byId, this._retired.byId, call);
		forget(this._open.byIndex, this._retired.byIndex, call);
		forget(this._open.byCallId, this._retired.byCallId, call);
	}

	/**
	 * The record a terminal output item names. Identity (item id, then call id) decides; the item's position reaches
	 * only an orphan there, and only for an item no stream event placed at an index: one placed elsewhere keeps its own
	 * record, since the orphan at its terminal position is another item's bytes. A retired identity retires its orphan
	 * under the same rule: the same item, seen once.
	 */
	trackTerminal(keys: CallKeys): PendingCall | undefined {
		const identity: CallKeys = { id: keys.id, callId: keys.callId };
		const orphan = this.placedAtAnIndex(identity) ? undefined : this.orphanAt(keys.index);
		if (this.isRetired(identity)) {
			if (orphan !== undefined) {
				this.retire(orphan);
			}
			return undefined;
		}
		return this.track(orphan === undefined ? identity : keys);
	}

	/** Whether a stream event placed the identity's item, open or retired, at an output index. */
	private placedAtAnIndex(identity: CallKeys): boolean {
		const records = [...recordsUnder(identity, this._open), ...recordsUnder(identity, this._retired)];
		return records.some((call) => call.indexed);
	}

	/**
	 * The open record at an output index that no item id or call id reaches: argument deltas keyed by the index alone.
	 * None for an item without a position.
	 */
	private orphanAt(index: number | undefined): PendingCall | undefined {
		const call = index === undefined ? undefined : this._open.byIndex.get(index);
		if (call === undefined || call.callId !== undefined) {
			return undefined;
		}
		for (const known of this._open.byId.values()) {
			if (known === call) {
				return undefined;
			}
		}
		return call;
	}

	unfinished(): PendingCall[] {
		return Array.from(this._unfinished);
	}
}

function callKeys(item: FunctionCallItem, index: number | undefined): CallKeys {
	return { id: item.id, index, callId: item.call_id };
}

/** The item's own fields win over what earlier events left; an empty arguments string leaves the deltas standing. */
function adoptItem(call: PendingCall, item: FunctionCallItem): void {
	call.callId = item.call_id ?? call.callId;
	call.name = item.name ?? call.name;
	if (item.arguments !== undefined && item.arguments !== "") {
		call.args = item.arguments;
	}
}

type DoneVerdict = "runs" | "cut" | "waits";

/**
 * What a done item's status settles. completed runs and incomplete is a cut. The SDK makes the status optional: with
 * none, arguments that already parse are the whole call. A call still in_progress, or status-less over empty or
 * unfinished arguments, waits for the terminal payload's verdict on the same item, or for the flush at EOF; one no
 * later event can reach (a keyless item) runs now, since no verdict can come.
 */
function doneVerdict(status: string | undefined, args: string, reachable: boolean): DoneVerdict {
	if (status === "incomplete") {
		return "cut";
	}
	if (status === "completed" || (status === undefined && tryParseJSONObject(args).ok)) {
		return "runs";
	}
	return reachable ? "waits" : "runs";
}

function freshRequestState(): RequestState {
	return {
		calls: new CallLedger(),
		streamedReasoning: new Set(),
		doneReasoning: new Set(),
		responseCut: undefined,
		cutCalls: 0,
		invalidJsonCalls: 0,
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
		this._parts = new PartEmitter(toolCallIds, log, progress, partCtor, dataCtor, request);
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
		this._parts.bindCancellation(token);
		// [DONE] is the chat endpoint's frame; a proxy that sends one here ends nothing, since only EOF finishes. It does
		// retire the error events, so a straggler cannot fail a reply the user has already watched complete.
		let sawDone = false;
		try {
			for await (const frame of sseFrames(responseBody, token)) {
				// A loop exit, not an emission guard (the emitter drops parts itself): the frames a read buffered behind
				// a cancel stay undispatched.
				if (token.isCancellationRequested) {
					break;
				}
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
				this.processEvent(event, token);
			}
			// Inside the try, after the loop: a failed read flushes nothing behind its error.
			this.finishStream(token);
		} finally {
			this.closeRequest();
		}
	}

	/**
	 * The error events throw the classified transport error, so a stream that dies after the 200 never ends as a silent
	 * truncation.
	 */
	private processEvent(event: ResponsesEvent, token: vscode.CancellationToken): void {
		switch (event.type) {
			case "response.output_item.added":
				this.itemAdded(event.item, event.output_index);
				break;
			case "response.output_item.done":
				this.itemDone(event.item, event.output_index);
				break;
			case "response.function_call_arguments.delta": {
				// A call can open with its arguments, no added event ahead: the pending reasoning goes out as it begins.
				this._parts.flushThinking();
				const call = this._req.calls.track({ id: event.item_id, index: event.output_index });
				if (call !== undefined) {
					call.args += event.delta;
				}
				break;
			}
			case "response.function_call_arguments.done": {
				this._parts.flushThinking();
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
				this.responseEnded(event.response, event.type === "response.incomplete", token);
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
		const call = this._req.calls.track(callKeys(item, index));
		if (call !== undefined) {
			adoptItem(call, item);
		}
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

	/**
	 * The terminal payload is the full Response: a call whose own done event never came is settled by its output item
	 * here, as output_item.done would have settled it. The event type says whether the response is incomplete; the
	 * reason, which a server may omit, says only whether the output limit did it. Each settled call reaches the host at
	 * once, so the host may cancel between two of them.
	 */
	private responseEnded(response: TerminalResponse, incomplete: boolean, token: vscode.CancellationToken): void {
		if (response.usage !== undefined) {
			this._parts.retainUsage(chatUsageOf(response.usage));
		}
		for (const [index, item] of response.output.entries()) {
			// A loop exit, not an emission guard: the items behind a cancel are neither settled nor logged as drops.
			if (token.isCancellationRequested) {
				break;
			}
			if (item !== undefined) {
				this.settleTerminalItem(item, index, incomplete);
			}
		}

		if (response.incomplete_details?.reason === "max_output_tokens") {
			this._req.responseCut = "output_limit";
		} else if (incomplete) {
			this._req.responseCut = "server_cut";
		}
	}

	/** A done item settles its call under doneVerdict; a waiting call keeps its record open for the terminal item. */
	private completeCall(item: FunctionCallItem, index: number | undefined): void {
		const keys = callKeys(item, index);
		const call = this._req.calls.track(keys);
		if (call === undefined) {
			return;
		}
		adoptItem(call, item);

		const verdict = doneVerdict(item.status, call.args, namesItem(keys));
		if (verdict !== "waits") {
			this.settleCall(call, verdict === "runs");
		}
	}

	/**
	 * Only a completed terminal item runs. One still in_progress, one incomplete, or one with no status inside an
	 * incomplete response is a cut: the server never finished it.
	 */
	private settleTerminalItem(item: FunctionCallItem, index: number, responseIncomplete: boolean): void {
		const call = this._req.calls.trackTerminal(callKeys(item, index));
		if (call === undefined) {
			return;
		}
		adoptItem(call, item);
		const whole = item.status === "completed" || (item.status === undefined && !responseIncomplete);
		this.settleCall(call, whole);
	}

	/** The record retires either way; a cut call never runs, since its arguments are not what the model meant to send. */
	private settleCall(call: PendingCall, whole: boolean): void {
		this._req.calls.retire(call);
		if (!whole) {
			this.dropCall(call.args.length, "cut");
			return;
		}
		const argsText = flushArgsText(call.args);
		if (!this.emitCall(call, argsText)) {
			this.dropCall(argsText.length, "invalid_json");
		}
	}

	/** One log per dropped call, under its cause: a length only, since the arguments and a server-minted id are response text. */
	private dropCall(argsLength: number, cause: "cut" | "invalid_json"): void {
		if (cause === "cut") {
			this._log("Dropping incomplete tool call", { argsLength });
			this._req.cutCalls += 1;
			return;
		}
		this._log("Invalid JSON for tool call", { argsLength });
		this._req.invalidJsonCalls += 1;
	}

	/** False for a body that is not a JSON object; the caller logs and counts the drop under its cause. */
	private emitCall(call: PendingCall, argsText: string): boolean {
		const parsed = tryParseJSONObject(argsText);
		if (!parsed.ok) {
			return false;
		}
		this._parts.beginToolCalls();
		this._parts.emitToolCall({ id: call.callId, name: call.name ?? "unknown_tool", parsedArgs: parsed.value });
		return true;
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
		const mime = IMAGE_FORMAT_MIMES.get(item.output_format);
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
	 * The open calls flush at EOF unless the request was cancelled. A cancel, before the flush or from a flushed call's
	 * progress callback, drops the rest in silence: no further part, no drop log, no end-of-stream error. flushArgsText's
	 * empty-argument reading applies only when the decoder recorded no cut, a clean EOF included: under any cut, a call
	 * left without argument bytes classifies instead of running with arguments the model never sent.
	 */
	private finishStream(token: vscode.CancellationToken): void {
		// The wire ended: the reasoning goes out ahead of the leftovers, whatever they turn out to be.
		this._parts.flushThinking();

		const { responseCut } = this._req;
		const emptyArgsAreNoArgs = responseCut === undefined;
		for (const call of this._req.calls.unfinished()) {
			// End-of-stream classification, not an emission guard: the calls behind a cancel are neither flushed nor
			// logged as drops.
			if (token.isCancellationRequested) {
				return;
			}
			const argsText = emptyArgsAreNoArgs ? flushArgsText(call.args) : call.args;
			if (!this.emitCall(call, argsText)) {
				this.dropCall(argsText.length, responseCut === undefined ? "invalid_json" : "cut");
			}
		}
		// End-of-stream classification: a cancelled request raises no flush error and sends no trailer.
		if (token.isCancellationRequested) {
			return;
		}

		const { cutCalls, invalidJsonCalls } = this._req;
		if (cutCalls + invalidJsonCalls > 0) {
			// An item cut inside a response that names no reason is still the server's cut.
			const dropped = { ...dropCountsUnder(responseCut ?? "server_cut", cutCalls), invalid_json: invalidJsonCalls };
			throw toolCallFlushError(dropped);
		}

		this._parts.finish();
	}
}
