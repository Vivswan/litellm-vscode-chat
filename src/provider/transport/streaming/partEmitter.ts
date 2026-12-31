import { isDeepStrictEqual } from "node:util";
import * as l10n from "@vscode/l10n";
import type { Link, List, ListItem, Parents, Text } from "mdast";
import { gfmStrikethroughToMarkdown } from "mdast-util-gfm-strikethrough";
import type { Info, State } from "mdast-util-to-markdown";
import { toMarkdown } from "mdast-util-to-markdown";
import * as vscode from "vscode";
import type { DataPartCtor } from "../../../shared/conversion/dataPart";
import {
	dataPartCtor,
	logDataPartProbeErrorOnce,
	logMissingDataPartSupportOnce,
} from "../../../shared/conversion/dataPart";
import type { ThinkingPartCtor } from "../../../shared/conversion/thinkingPart";
import {
	logMissingThinkingPartSupportOnce,
	logThinkingPartProbeErrorOnce,
	thinkingPartCtor,
} from "../../../shared/conversion/thinkingPart";
import { Logger } from "../../../shared/logger";
import type { MirroredError } from "../../../shared/mirroredError";
import { chatErrorMessage, localizedError } from "../../../shared/mirroredError";
import { PendingCall, REAL_TIMER, type Timer } from "../../../shared/util/timer";
import { knownUsageCounts, usageDataPartPayload } from "./usage";

/**
 * A thrown error rather than a fallback text part: text parts round-trip into replayed chat history, and an error
 * surfaces in the chat UI and flows through the provider boundary's single-point logging. Static string only; nothing
 * response-derived.
 */
const REASONING_ONLY_RESPONSE_MESSAGE =
	"The model produced only reasoning output, which this version of VS Code could not display: the LanguageModelThinkingPart API is missing or failed. Update VS Code to a version that supports thinking parts, or use a model that returns final text.";

/** The flush error names the gravest cause with a call behind it: the limit the user can raise, then the server, then the model. */
const FLUSH_CAUSE_PRECEDENCE: readonly ToolCallFlushCause[] = ["output_limit", "server_cut", "invalid_json"];

/*
 * Adjacent reasoning deltas sharing an id and metadata reach the host as one thinking part per flush, not one each.
 * VS Code's Agent Host coalesces text deltas on its chat channel but not thinking parts, and one turn of about 11k
 * five-character reasoning parts overflowed its 1024-message backlog and cancelled the request (#752). Each pending
 * part arms one timer and disarms it as it goes out, at a bound, ahead of another part, or at the request's close,
 * so nothing outlives the request.
 */

/** The pending thinking part goes out once it holds this many characters. */
export const THINKING_FLUSH_CHARS = 512;

/** The pending thinking part goes out this many milliseconds after its first delta, unless something sent it sooner. */
export const THINKING_FLUSH_MS = 100;

/**
 * Shared across concurrent requests, so next() must advance state synchronously: two overlapping streams may
 * interleave calls but can never receive the same ID.
 */
export interface ToolCallIdSource {
	next(): number;
}

/** A tool call whose arguments parsed as an object; a provisional inline call qualifies. The id is the server's. */
export interface DecodedToolCall {
	id?: string | undefined;
	name: string;
	parsedArgs: Record<string, unknown>;
}

/** What the request declared and the response cannot be read without. */
export interface RequestFacts {
	/** The user-set audio.format parameter, the only statement of a returned clip's encoding; chat completions only. */
	audioFormat?: string | undefined;

	/** The host's name for a tool called by its wire name (shared/conversion/tools.ts); an undefined name passes through as is. */
	hostToolName?: ((wireName: string) => string) | undefined;
}

/** What a decoder is built with beside its wire; every field has its production default when absent. */
export interface DecoderOptions {
	/** The host's thinking class; null switches thinking parts off, absent takes the probed class. */
	readonly partCtor?: ThinkingPartCtor | null | undefined;

	/** The host's data part class; null switches data parts off, absent takes the probed class. */
	readonly dataCtor?: DataPartCtor | null | undefined;

	/** Arms the one-shot flush of a pending thinking part; REAL_TIMER when absent, and a test substitutes one it fires by hand. */
	readonly timer?: Timer | undefined;

	/** The request's declarations the response cannot be read without; none when absent. */
	readonly request?: RequestFacts | undefined;
}

export interface ThinkingContent {
	text: string;
	id?: string | undefined;
	metadata?: unknown;
}

/**
 * The host's thinking class, the reasoning the host has not seen yet as the one thinking part it becomes, and the
 * one-shot flush armed with it; a host without the class has none of them.
 */
interface ThinkingSink {
	ctor: ThinkingPartCtor;
	pending: ThinkingContent | undefined;
	flush: PendingCall;
}

/**
 * What stopped a tool call before its arguments were whole: the output limit, or another server-side stop (a content
 * filter).
 */
export type ToolCallCut = "output_limit" | "server_cut";

/** Why the end-of-stream flush dropped a tool call: a cut the server made, or arguments the model itself sent unparsable. */
export type ToolCallFlushCause = ToolCallCut | "invalid_json";

/** How many tool calls the end-of-stream flush dropped, by cause. */
export type ToolCallDropCounts = Readonly<Record<ToolCallFlushCause, number>>;

/**
 * Per-request aggregate of reasoning dropped because no thinking part could be built: counts and lengths only, never
 * the text. "parts" counts thinking items, not SSE chunks.
 */
interface DroppedReasoning {
	parts: number;
	length: number;
}

interface EmitterState {
	hasEmittedAssistantText: boolean;
	emittedBeginToolCallsHint: boolean;
	loggedRefusal: boolean;
	citations: Map<string, string>;
	usage: Record<string, unknown> | undefined;
	/**
	 * Parts the model produced. The trailers emitTrailers adds are not counted, so they cannot stand in for a
	 * response.
	 */
	contentParts: number;
	droppedReasoning: DroppedReasoning;
	/** The request's token once bound; a harness feeding a decoder directly binds none, and nothing cancels it. */
	token: vscode.CancellationToken | undefined;
}

/** Lazy so the display string resolves through the l10n bundle at throw time, not module load. */
function reasoningOnlyResponseMessage(): string {
	return l10n.t(
		"The model produced only reasoning output, which this version of VS Code could not display: the LanguageModelThinkingPart API is missing or failed. Update VS Code to a version that supports thinking parts, or use a model that returns final text."
	);
}

function freshDroppedReasoning(): DroppedReasoning {
	return { parts: 0, length: 0 };
}

function freshEmitterState(): EmitterState {
	return {
		hasEmittedAssistantText: false,
		emittedBeginToolCallsHint: false,
		loggedRefusal: false,
		citations: new Map(),
		usage: undefined,
		contentParts: 0,
		droppedReasoning: freshDroppedReasoning(),
		token: undefined,
	};
}

/** Whether a delta belongs to the pending thinking part: the same id, and metadata equal in content. */
function continuesThinking(pending: ThinkingContent, delta: ThinkingContent): boolean {
	return pending.id === delta.id && isDeepStrictEqual(pending.metadata, delta.metadata);
}

/**
 * An empty accumulation reads as the empty object, the rule textToolCallParser.ts applies to a call with no
 * argument-begin token and shared/conversion/messages.ts applies to a missing input. Both decoders apply it to a call
 * whose arguments are complete: a closed inline call, a done item, or the leftovers of a stream that ended uncut.
 */
export function flushArgsText(args: string): string {
	return args.trim() === "" ? "{}" : args;
}

/** Every dropped call under one cause: the chat decoder's flush, where one finish_reason covers every call. */
export function dropCountsUnder(cause: ToolCallFlushCause, count: number): ToolCallDropCounts {
	const counts: Record<ToolCallFlushCause, number> = { output_limit: 0, server_cut: 0, invalid_json: 0 };
	counts[cause] = count;
	return counts;
}

/**
 * The end-of-stream error for tool calls the flush dropped. The display names one cause and that cause's count; the
 * English mirror, which the output channel and issue-report buffer record, carries all three counts and nothing else:
 * tool names and argument snippets are response text.
 */
export function toolCallFlushError(dropped: ToolCallDropCounts): MirroredError {
	const cause = FLUSH_CAUSE_PRECEDENCE.find((candidate) => dropped[candidate] > 0) ?? "invalid_json";
	const count = dropped[cause];
	const counts = `output limit ${dropped.output_limit}, server cut ${dropped.server_cut}, invalid JSON ${dropped.invalid_json}`;
	switch (cause) {
		case "output_limit": {
			const detail =
				count === 1
					? l10n.t("the output limit cut 1 tool call off mid-arguments")
					: l10n.t("the output limit cut {0} tool calls off mid-arguments", count);
			return localizedError(
				chatErrorMessage(
					l10n.t(
						"The response hit the model's output limit in the middle of a tool call. Raise the model's max output tokens (a models.capabilities override, or max_tokens in models.parameters), or trim the request."
					),
					detail
				),
				`Tool call flush failed at end of stream: output limit cut ${count} tool call(s) mid-arguments (${counts})`
			);
		}
		case "server_cut": {
			const detail =
				count === 1
					? l10n.t("the server cut 1 tool call off mid-arguments")
					: l10n.t("the server cut {0} tool calls off mid-arguments", count);
			return localizedError(
				chatErrorMessage(
					l10n.t(
						"The server stopped this response in the middle of a tool call (a content filter, or another stop on its side), so it could not be completed. Rephrase the request, or try again."
					),
					detail
				),
				`Tool call flush failed at end of stream: the server cut ${count} tool call(s) mid-arguments (${counts})`
			);
		}
		case "invalid_json": {
			const detail =
				count === 1
					? l10n.t("1 tool call arrived with arguments that were not valid JSON")
					: l10n.t("{0} tool calls arrived with arguments that were not valid JSON", count);
			return localizedError(
				chatErrorMessage(
					l10n.t(
						"The model sent a broken tool call, so this response could not be completed. Trying again usually fixes it."
					),
					detail
				),
				`Tool call flush failed at end of stream: ${count} tool call(s) with invalid JSON arguments (${counts})`
			);
		}
	}
}

/**
 * The renderer, VS Code's marked, strips a label's backslash-escaped brackets before it tokenizes the label, so a
 * bracket leaves as a character reference.
 */
function textWithBracketReferences(node: Text, _parent: Parents | undefined, state: State, info: Info): string {
	return state.safe(node.value, { ...info, encode: ["[", "]"] });
}

/**
 * The citation list as Markdown, one `- [title](url)` item per source. The serializer escapes the title's Markdown
 * punctuation and spells the destination in the form CommonMark reads. Both values are masked before they become
 * nodes: an escaped spelling would no longer match the registered one.
 */
function sourcesMarkdown(citations: ReadonlyMap<string, string>): string {
	const items = Array.from(citations, ([url, title]): ListItem => {
		// The renderer ends a bare destination at any whitespace and unescapes a label equal to its href twice.
		const href = Logger.redact(url).replace(/[\s\\]/g, (c) => encodeURIComponent(c));
		// A label spanning lines lets its next line open a GFM table row.
		const label = Logger.redact(title).replace(/[\r\n]+/g, " ");
		const link: Link = { type: "link", url: href, children: [{ type: "text", value: label }] };
		return { type: "listItem", children: [{ type: "paragraph", children: [link] }] };
	});
	const list: List = { type: "list", spread: false, children: items };

	// The serializer ends its document with a newline; the trailer is the response's last text and carries none.
	return toMarkdown(list, {
		bullet: "-",
		listItemIndent: "one",
		resourceLink: true,
		extensions: [gfmStrikethroughToMarkdown()],
		handlers: { text: textWithBracketReferences },
		// Inside a label the renderer autolinks "<0@example.test>", and its optional math extension reads "$x$".
		unsafe: [
			{ character: "<", inConstruct: "label" },
			{ character: "$", inConstruct: "label" },
		],
	}).trimEnd();
}

/**
 * The host-facing half of a response decoder: decoded content becomes VS Code response parts, in arrival order, and
 * the per-request facts the trailers and the end-of-request log lines need live here. A decoder owns the wire and the
 * cross-channel bookkeeping; this owns the parts.
 */
export class PartEmitter {
	private _state: EmitterState;
	private readonly _toolCallIds: ToolCallIdSource;
	private readonly _log: (message: string, data?: unknown) => void;
	private readonly _progress: vscode.Progress<vscode.LanguageModelResponsePart>;
	private readonly _thinking: ThinkingSink | undefined;
	private readonly _dataPartCtor: DataPartCtor | undefined;
	private readonly _hostToolName: (wireName: string) => string;

	/** Of the options this reads the part classes, the timer, and the request's hostToolName, each defaulted when absent. */
	constructor(
		toolCallIds: ToolCallIdSource,
		log: (message: string, data?: unknown) => void,
		progress: vscode.Progress<vscode.LanguageModelResponsePart>,
		options: DecoderOptions = {}
	) {
		const partCtor = options.partCtor === undefined ? thinkingPartCtor : options.partCtor;
		const dataCtor = options.dataCtor === undefined ? dataPartCtor : options.dataCtor;
		const timer = options.timer ?? REAL_TIMER;
		const request = options.request ?? {};

		this._state = freshEmitterState();
		this._toolCallIds = toolCallIds;
		this._log = log;
		this._progress = progress;
		this._thinking = partCtor ? { ctor: partCtor, pending: undefined, flush: new PendingCall(timer) } : undefined;
		if (partCtor === thinkingPartCtor) {
			logThinkingPartProbeErrorOnce(this._log);
		}
		this._dataPartCtor = dataCtor ?? undefined;
		if (dataCtor === dataPartCtor) {
			logDataPartProbeErrorOnce(this._log);
		}
		this._hostToolName = request.hostToolName ?? ((wireName) => wireName);
	}

	/**
	 * Once per request, before its first part. The host may cancel between two parts one event or one flush produces,
	 * so the gate sits here and not at the decoders' call sites.
	 */
	bindCancellation(token: vscode.CancellationToken): void {
		this._state.token = token;
	}

	/** False once the request's token cancelled: the part is dropped, with no log and no throw, and the host never sees it. */
	private deliver(part: vscode.LanguageModelResponsePart): boolean {
		if (this._state.token?.isCancellationRequested) {
			return false;
		}
		this._progress.report(part);
		return true;
	}

	/** A part the model produced, counted when the host got it; the callers may ignore the false of a dropped one. */
	private deliverContent(part: vscode.LanguageModelResponsePart): boolean {
		if (!this.deliver(part)) {
			return false;
		}
		this._state.contentParts += 1;
		return true;
	}

	/** Any model-produced part but reasoning: the pending thinking part goes out first, so it never lands behind what followed it. */
	private emit(part: vscode.LanguageModelResponsePart): boolean {
		this.flushThinking();
		return this.deliverContent(part);
	}

	/**
	 * Delta text streams as received: a chunk can split a value, so no mask here. The emitter masks only the Sources
	 * trailer it builds whole (emitTrailers).
	 */
	emitText(text: string): boolean {
		const emitted = this.emit(new vscode.LanguageModelTextPart(text));
		if (emitted) {
			this._state.hasEmittedAssistantText = true;
		}
		return emitted;
	}

	/** The refusal streams as assistant text; the one log per request says only that a refusal happened. */
	emitRefusal(text: string): void {
		if (!this.emitText(text)) {
			return;
		}
		if (!this._state.loggedRefusal) {
			this._state.loggedRefusal = true;
			// No content: refusal text can echo user data into issue reports.
			this._log("Model refused the request");
		}
	}

	/** Aggregate only (part count and character length); the reasoning text never reaches the logs. */
	private recordDroppedReasoning(thinking: ThinkingContent): void {
		this._state.droppedReasoning.parts += 1;
		this._state.droppedReasoning.length += thinking.text.length;
	}

	/**
	 * Returns whether the host got the part; one the thinking class failed to build counts as dropped reasoning. A
	 * cancelled request builds nothing, so a failing class cannot log behind the cancel.
	 */
	private deliverThinking(ctor: ThinkingPartCtor, thinking: ThinkingContent): boolean {
		if (this._state.token?.isCancellationRequested) {
			return false;
		}

		let part: vscode.LanguageModelResponsePart | undefined;
		try {
			part = new ctor(thinking.text, thinking.id, thinking.metadata);
		} catch (e) {
			this._log("Failed to construct thinking part", { error: String(e) });
		}
		if (!part) {
			this.recordDroppedReasoning(thinking);
			return false;
		}

		return this.deliverContent(part);
	}

	/**
	 * The pending thinking part goes out, as one part; false when the host did not get it, and nothing pending is
	 * nothing dropped. The parts and finish() call it themselves. A decoder calls it when content or a tool call's
	 * arguments begin, so streaming arguments never hide the reasoning, and when the wire ended, before it settles its
	 * tool call leftovers, so a flush error thrown there still leaves the reasoning on screen.
	 */
	flushThinking(): boolean {
		const sink = this._thinking;
		if (sink?.pending === undefined) {
			return true;
		}
		const pending = sink.pending;
		sink.pending = undefined;
		sink.flush.cancel();
		return this.deliverThinking(sink.ctor, pending);
	}

	/**
	 * Returns whether the reasoning was accepted: buffered, or delivered when a bound or an empty part sent it at once.
	 * An empty part goes out in place, never merged: the host reads an empty chunk as the separator between thinking
	 * blocks (a signature, a history stamp). A part carries the wire's id or none.
	 */
	emitThinking(thinking: ThinkingContent): boolean {
		const sink = this._thinking;
		if (sink === undefined) {
			logMissingThinkingPartSupportOnce(this._log);
			this.recordDroppedReasoning(thinking);
			return false;
		}

		if (thinking.text === "") {
			this.flushThinking();
			return this.deliverThinking(sink.ctor, thinking);
		}

		if (sink.pending !== undefined && !continuesThinking(sink.pending, thinking)) {
			this.flushThinking();
		}
		// After the flush: the host may cancel inside the progress callback it just ran.
		if (this._state.token?.isCancellationRequested) {
			return false;
		}

		if (sink.pending === undefined) {
			sink.pending = { text: thinking.text, id: thinking.id, metadata: thinking.metadata };
			// Armed with the text in place: the Timer contract lets a fake fire inside set(), and it must deliver the part.
			sink.flush.arm(() => this.flushThinking(), THINKING_FLUSH_MS);
		} else {
			sink.pending.text += thinking.text;
		}

		if (sink.pending !== undefined && sink.pending.text.length >= THINKING_FLUSH_CHARS) {
			return this.flushThinking();
		}
		return true;
	}

	/**
	 * A structured tool call is beginning: the pending reasoning goes out now, since the arguments can stream for a
	 * while before any part follows. Then, once per request when assistant text already went out, the spacer before
	 * the first structured tool call.
	 */
	beginToolCalls(): void {
		this.flushThinking();
		if (this._state.emittedBeginToolCallsHint || !this._state.hasEmittedAssistantText) {
			return;
		}
		if (this.emit(new vscode.LanguageModelTextPart(" "))) {
			this._state.emittedBeginToolCallsHint = true;
		}
	}

	/** The id is the server's when it minted one, else call_<n> from the shared source. */
	emitToolCall(call: DecodedToolCall): void {
		const id = call.id ?? `call_${this._toolCallIds.next()}`;
		this.emit(new vscode.LanguageModelToolCallPart(id, this._hostToolName(call.name), call.parsedArgs));
	}

	/** False, with the once-per-process log, when the host has no LanguageModelDataPart class. */
	canEmitDataParts(): boolean {
		if (this._dataPartCtor) {
			return true;
		}
		logMissingDataPartSupportOnce(this._log);
		return false;
	}

	private constructDataPart(
		construct: (ctor: DataPartCtor) => vscode.LanguageModelResponsePart
	): vscode.LanguageModelResponsePart | undefined {
		if (!this._dataPartCtor) {
			return undefined;
		}
		try {
			return construct(this._dataPartCtor);
		} catch (e) {
			this._log("Failed to construct data part", { error: String(e) });
			return undefined;
		}
	}

	/** Returns whether a part went out; a missing or throwing constructor drops the bytes, and so does a cancel. */
	emitDataPart(bytes: Uint8Array, mime: string): boolean {
		const part = this.constructDataPart((ctor) => new ctor(bytes, mime));
		if (!part) {
			return false;
		}
		return this.emit(part);
	}

	/**
	 * Truthiness, not presence: an empty-string title is no title, so it can neither label a source nor block a later
	 * upgrade.
	 */
	recordSource(url: string | undefined, title: string | undefined): void {
		if (!url) {
			return;
		}
		const existing = this._state.citations.get(url);
		if (existing === undefined) {
			this._state.citations.set(url, title || url);
		} else if (existing === url && title && title !== url) {
			this._state.citations.set(url, title);
		}
	}

	/** Kept for the end-of-stream usage DataPart and log line; the last trailer wins. */
	retainUsage(usage: Record<string, unknown>): void {
		this._state.usage = usage;
	}

	/** Decoration, not response: the trailers deliver around the contentParts count, so they never satisfy a check. */
	private emitTrailers(): void {
		if (this._state.citations.size > 0) {
			this.deliver(new vscode.LanguageModelTextPart(`\n\nSources:\n${sourcesMarkdown(this._state.citations)}`));
		}

		// The retained usage trailer rides out as one DataPart with the bare mimeType "usage", the convention the
		// host-side consumer decodes into its token accounting. A host without the DataPart class drops it silently.
		if (this._state.usage !== undefined) {
			const payload = usageDataPartPayload(this._state.usage);
			if (payload !== undefined && this._dataPartCtor) {
				const part = this.constructDataPart((ctor) => ctor.text(JSON.stringify(payload), "usage"));
				if (part !== undefined) {
					this.deliver(part);
				}
			}
		}
	}

	/**
	 * The end of a stream that completed. The pending reasoning goes out first, so it counts. A stream that produced
	 * nothing the host can show, but did drop reasoning, fails loudly instead of resolving empty; otherwise the
	 * trailers go out.
	 */
	finish(): void {
		this.flushThinking();
		if (this._state.contentParts === 0 && this._state.droppedReasoning.parts > 0) {
			throw localizedError(reasoningOnlyResponseMessage(), REASONING_ONLY_RESPONSE_MESSAGE);
		}
		this.emitTrailers();
	}

	/**
	 * The two end-of-request log lines, then a fresh state. Reasoning still pending here belonged to a stream that
	 * failed or was cancelled, and it goes nowhere, its timer disarmed: nothing buffered flushes behind an error (the
	 * decoders' rule), and the cancel gate would drop it. Usage is one line per request, never one per chunk: a server
	 * that stamps running usage on every chunk (vLLM's continuous_usage_stats, some proxies) would otherwise push the
	 * real errors out of the issue report's bounded line buffer.
	 */
	close(): void {
		const { droppedReasoning: dropped, usage } = this._state;
		if (dropped.parts > 0) {
			this._log("Dropped reasoning output; LanguageModelThinkingPart missing or failed", {
				parts: dropped.parts,
				totalLength: dropped.length,
			});
		}
		if (usage !== undefined) {
			this._log("Token usage", knownUsageCounts(usage));
		}
		this._state = freshEmitterState();
		if (this._thinking !== undefined) {
			this._thinking.flush.cancel();
			this._thinking.pending = undefined;
		}
	}
}
