/**
 * The fake backend's /v1/responses playback. The Responses create shape the extension sends is folded onto the chat
 * request shape the % command dispatcher reads, and the chat scenario it dispatches is rendered as OpenAI's own
 * streaming grammar (developers.openai.com/api/reference/resources/responses/streaming-events), so the one command
 * library serves both routes. Deterministic like commands.ts: fixed ids, no clocks, the openai imports are types only.
 *
 *   input messages, function calls, call outputs  -> user, assistant, and tool chat messages; flat tools -> chat tools
 *   content deltas                                -> one message item, streamed as response.output_text.delta
 *   reasoning_content, reasoning, thinking text   -> one reasoning item, streamed as response.reasoning_summary_text.delta
 *   tool_calls, one item per chat index           -> function_call items, open until the stream ends, streamed as
 *                                                    function_call_arguments.delta
 *   refusal deltas                                -> a refusal part of the message item
 *   a usage chunk                                 -> response.completed's usage; none means no usage at all
 *   finish_reason length or content_filter        -> the items still open close as incomplete, then
 *                                                    response.incomplete names the reason
 *   media, citations, redacted thinking           -> dropped: no Responses event carries them
 *   annotations                                   -> dropped: not rendered here; the decoder's annotation branch keeps
 *                                                    its hand-authored unit fixtures
 *
 * The events keep the chunks' grouping, so a paced chat scenario paces the Responses stream the same way.
 */

import { createHash } from "node:crypto";
import type { ServerResponse } from "node:http";
import type {
	ResponseOutputItem,
	ResponseReasoningItem,
	ResponseStreamEvent,
	Response as ResponsesResponse,
	ResponseUsage,
} from "openai/resources/responses/responses";
import { isRecord } from "../../shared/util/json";
import type { Scenario } from "../scenarios";
import { playScenario, sendJson } from "../scenarios";

/** Every encrypted_content this fake mints starts with it, so a host-side test can tell the fake's stamp apart. */
export const ENCRYPTED_REASONING_PREFIX = "fake-encrypted-reasoning:";

/** The legacy include entry; OpenAI returns encrypted reasoning on store: false without it and still accepts it. */
const ENCRYPTED_REASONING_INCLUDE = "reasoning.encrypted_content";

const RESPONSE_ID = "resp_fake";

/** Fixed epoch constant, realistic-looking and never clock-derived, like the chat envelope's created. */
const CREATED_AT = 1740000000;

type IncompleteReason = "max_output_tokens" | "content_filter";

/** How an item closes: completed when its deltas ran out, incomplete when the finish reason cut the response. */
type ItemStatus = "completed" | "incomplete";

/** Chat finish reasons that end a response as incomplete, under the Responses reason names. */
const INCOMPLETE_REASONS: ReadonlyMap<string, IncompleteReason> = new Map([
	["length", "max_output_tokens"],
	["content_filter", "content_filter"],
]);

const ITEM_ID_PREFIXES = { message: "msg", reasoning: "rs", function_call: "fc" } as const;

const SSE_HEADERS: Readonly<Record<string, string>> = {
	"Content-Type": "text/event-stream",
	"Cache-Control": "no-cache",
	Connection: "keep-alive",
};

/** A reasoning item's stamp as it travels: the item id and the encrypted_content issued under it, one pair per issue. */
export interface ReasoningStamp {
	id: string;
	encrypted_content: string;
}

/** The Responses route's counters, as GET /_test/responses-stats serves them; they only grow, so tests assert deltas. */
export interface ResponsesStats {
	requests: number;
	/** Reasoning items whose encrypted_content went out on the wire. */
	encryptedReasoningIssued: number;
	/** Input reasoning items carrying an id and encrypted_content this fake issued together: the round trip's proof. */
	encryptedReasoningReplayed: number;
	/** Input reasoning items whose encrypted_content this fake never issued, or issued under another id, a corrupted replay included. */
	encryptedReasoningForeign: number;
	/** The stamps the latest request replayed, so a suite can pin the exact pair it sent back. */
	lastReplayed: ReasoningStamp[];
}

export interface ResponsesState extends ResponsesStats {
	/** The item id each issued encrypted_content rode on; a stamp is unique per issue, so one id each. */
	readonly issued: Map<string, string>;
}

/** What the renderer reads off one create request. */
export interface ResponsesRequest {
	model: string;
	stream: boolean;
	maxOutputTokens: number | null;
	/** store is false or include names reasoning.encrypted_content, so every reasoning item carries one. */
	encryptedReasoning: boolean;
	/** The request's ordinal on this fake, folded into every stamp it mints, so no two issues share one. */
	serial: number;
}

/**
 * The SDK's Response without output_text: the reference marks that field the SDK's own join of the text parts, so the
 * wire never carries it. Everything else stays the SDK's, which keeps every lifecycle event checkable against the typings.
 */
type ResponsesWireResponse = Omit<ResponsesResponse, "output_text">;

/** A stream event as the wire carries it: the SDK's, with each lifecycle event's response in the wire shape. */
type ResponsesWireEvent<E = ResponseStreamEvent> = E extends { response: ResponsesResponse }
	? Omit<E, "response"> & { response: ResponsesWireResponse }
	: E;

export interface ResponsesRendering {
	response: ResponsesWireResponse;
	/** Every event in stream order: the lifecycle head, the chunks' events, the closing tail. */
	events: readonly ResponsesWireEvent[];
	/** The streamed events grouped by the chat chunk that produced them, the lifecycle head in the first group. */
	streamed: ReadonlyArray<readonly ResponsesWireEvent[]>;
	/** The events that close the response: the open items' closing events and the final event. An abort never sends them. */
	closing: readonly ResponsesWireEvent[];
}

/** A wire event before its place in the stream is known; emit stamps sequence_number with that place. */
type Unsequenced<E = ResponsesWireEvent> = E extends unknown ? Omit<E, "sequence_number"> : never;

type RawScenario = Extract<Scenario, { type: "raw" }>;

interface OpenPart {
	type: "output_text" | "refusal";
	text: string;
}

/** An output item whose events are streaming. */
type OpenItem =
	| { kind: "message"; id: string; index: number; parts: OpenPart[] }
	| { kind: "reasoning"; id: string; index: number; text: string }
	| {
			kind: "function_call";
			id: string;
			index: number;
			chatIndex: number;
			callId: string | undefined;
			name: string | undefined;
			args: string;
	  };

type OpenCall = Extract<OpenItem, { kind: "function_call" }>;

/** The message or reasoning item streaming its text; at most one is open at a time. */
type OpenText = Exclude<OpenItem, OpenCall>;

export function createResponsesState(): ResponsesState {
	return {
		requests: 0,
		encryptedReasoningIssued: 0,
		encryptedReasoningReplayed: 0,
		encryptedReasoningForeign: 0,
		lastReplayed: [],
		issued: new Map(),
	};
}

export function responsesStats(state: ResponsesState): ResponsesStats {
	return {
		requests: state.requests,
		encryptedReasoningIssued: state.encryptedReasoningIssued,
		encryptedReasoningReplayed: state.encryptedReasoningReplayed,
		encryptedReasoningForeign: state.encryptedReasoningForeign,
		lastReplayed: state.lastReplayed,
	};
}

// The dispatcher's view of the request

function chatContentPart(part: unknown): unknown {
	if (!isRecord(part)) {
		return part;
	}
	if ((part.type === "input_text" || part.type === "output_text") && typeof part.text === "string") {
		return { type: "text", text: part.text };
	}
	if (part.type === "input_image") {
		return { type: "image_url", image_url: { url: part.image_url } };
	}
	if (part.type === "input_file") {
		return { type: "file", file: { file_data: part.file_data, filename: part.filename } };
	}
	return part;
}

/** One input item as the chat message it stands for; a reasoning item, or any other item kind, is no message. */
function chatMessageOf(item: Record<string, unknown>): Record<string, unknown> | undefined {
	if (item.type === "function_call") {
		const call = { id: item.call_id, type: "function", function: { name: item.name, arguments: item.arguments } };
		return { role: "assistant", content: null, tool_calls: [call] };
	}
	if (item.type === "function_call_output") {
		const output = typeof item.output === "string" ? item.output : JSON.stringify(item.output);
		return { role: "tool", tool_call_id: item.call_id, content: output };
	}
	if (typeof item.role !== "string") {
		return undefined;
	}
	const role = item.role === "developer" ? "system" : item.role;
	const content = Array.isArray(item.content) ? item.content.map(chatContentPart) : item.content;
	return { role, content };
}

function chatMessagesOf(input: unknown): Record<string, unknown>[] {
	if (typeof input === "string") {
		return [{ role: "user", content: input }];
	}
	if (!Array.isArray(input)) {
		return [];
	}
	return input.filter(isRecord).flatMap((item) => {
		const message = chatMessageOf(item);
		return message === undefined ? [] : [message];
	});
}

/** A flat Responses function tool under the nested chat shape offeredTools reads; anything else passes as is. */
function chatToolOf(tool: unknown): unknown {
	if (!isRecord(tool) || tool.type !== "function" || typeof tool.name !== "string") {
		return tool;
	}
	const { name, description, parameters, strict } = tool;
	return { type: "function", function: { name, description, parameters, strict } };
}

/**
 * The create body as the % command dispatcher reads it: the input list as chat messages and the flat tools as chat
 * tools. Every other key stays as sent, under its Responses name.
 */
export function chatRequestOf(body: Record<string, unknown>): Record<string, unknown> {
	const { input, tools, ...rest } = body;
	const request: Record<string, unknown> = { ...rest, messages: chatMessagesOf(input) };
	if (Array.isArray(tools)) {
		request.tools = tools.map(chatToolOf);
	}
	return request;
}

/**
 * Counts the request and the reasoning items its input replays, and reads what the renderer needs. A replay is the
 * exact pair the fake issued: the same encrypted_content under the same item id; anything else is foreign.
 */
export function observeResponsesRequest(state: ResponsesState, body: Record<string, unknown>): ResponsesRequest {
	state.requests += 1;
	state.lastReplayed = [];
	const input = Array.isArray(body.input) ? body.input : [];
	for (const item of input) {
		if (!isRecord(item) || item.type !== "reasoning" || typeof item.encrypted_content !== "string") {
			continue;
		}
		const issuedUnder = state.issued.get(item.encrypted_content);
		if (issuedUnder !== undefined && issuedUnder === item.id) {
			state.encryptedReasoningReplayed += 1;
			state.lastReplayed.push({ id: issuedUnder, encrypted_content: item.encrypted_content });
		} else {
			state.encryptedReasoningForeign += 1;
		}
	}

	const include = Array.isArray(body.include) ? body.include : [];
	return {
		model: typeof body.model === "string" ? body.model : "fake",
		stream: body.stream === true,
		maxOutputTokens: typeof body.max_output_tokens === "number" ? body.max_output_tokens : null,
		encryptedReasoning: body.store === false || include.includes(ENCRYPTED_REASONING_INCLUDE),
		serial: state.requests,
	};
}

// Chat chunks to events

/** The first reasoning spelling a chunk carries wins: thinking-blocks chunks repeat their text under two of them. */
function reasoningTextOf(delta: Record<string, unknown>): string | undefined {
	if (typeof delta.reasoning_content === "string") {
		return delta.reasoning_content;
	}
	if (typeof delta.reasoning === "string") {
		return delta.reasoning;
	}
	if (isRecord(delta.thinking) && typeof delta.thinking.text === "string") {
		return delta.thinking.text;
	}
	const blocks = Array.isArray(delta.thinking_blocks) ? delta.thinking_blocks.filter(isRecord) : [];
	const texts = blocks.flatMap((block) => (typeof block.thinking === "string" ? [block.thinking] : []));
	return texts.length > 0 ? texts.join("") : undefined;
}

function contentTextOf(delta: Record<string, unknown>): string | undefined {
	if (typeof delta.content === "string") {
		return delta.content;
	}
	if (!Array.isArray(delta.content)) {
		return undefined;
	}
	const parts = delta.content.filter(isRecord);
	const texts = parts.flatMap((part) => (part.type === "text" && typeof part.text === "string" ? [part.text] : []));
	return texts.length > 0 ? texts.join("") : undefined;
}

/**
 * Unique per issue, like a real ciphertext: the request's serial and the item id go into the digest beside the summary,
 * so a repeated %think:2 never re-mints a stamp an earlier turn already issued.
 */
function encryptedContentOf(request: ResponsesRequest, item: Extract<OpenItem, { kind: "reasoning" }>): string {
	const digest = createHash("sha256").update(`${request.serial}\n${item.id}\n${item.text}`).digest("hex");
	return `${ENCRYPTED_REASONING_PREFIX}${digest}`;
}

/**
 * The chat usage keys the Responses usage has names for. The cache counts arrive nested under prompt_tokens_details on
 * OpenAI chunks (cached_tokens, cache_write_tokens), and LiteLLM's Anthropic routes put cache_creation_input_tokens at
 * the usage root; the extension reads that spelling nested as well (streaming/usage.ts), so the fake does too. A count
 * is a finite number, as the extension's reader has it (a literal like 1e999 parses to Infinity and would serialize as
 * null), and non-negative here; anything else lets the next spelling through.
 */
function usageOf(chat: Record<string, unknown>): ResponseUsage {
	const isCount = (value: unknown): value is number => Number.isFinite(value) && (value as number) >= 0;
	const first = (...values: unknown[]): number => values.find(isCount) ?? 0;
	const prompt = isRecord(chat.prompt_tokens_details) ? chat.prompt_tokens_details : {};
	const completion = isRecord(chat.completion_tokens_details) ? chat.completion_tokens_details : {};
	return {
		input_tokens: first(chat.prompt_tokens),
		output_tokens: first(chat.completion_tokens),
		total_tokens: first(chat.total_tokens),
		input_tokens_details: {
			cached_tokens: first(prompt.cached_tokens, chat.cache_read_input_tokens),
			cache_write_tokens: first(
				prompt.cache_write_tokens,
				prompt.cache_creation_input_tokens,
				chat.cache_creation_input_tokens
			),
		},
		output_tokens_details: { reasoning_tokens: first(completion.reasoning_tokens) },
	};
}

function responseOf(
	request: ResponsesRequest,
	status: "in_progress" | ItemStatus,
	output: ResponseOutputItem[],
	usage: ResponseUsage | undefined,
	incompleteReason: IncompleteReason | undefined
): ResponsesWireResponse {
	return {
		id: RESPONSE_ID,
		object: "response",
		created_at: CREATED_AT,
		status,
		model: request.model,
		output,
		error: null,
		incomplete_details: incompleteReason === undefined ? null : { reason: incompleteReason },
		instructions: null,
		metadata: null,
		parallel_tool_calls: true,
		temperature: null,
		top_p: null,
		tool_choice: "auto",
		tools: [],
		max_output_tokens: request.maxOutputTokens,
		access_programs: null,
		...(usage === undefined ? {} : { usage }),
	};
}

function callFields(item: OpenCall): { call_id: string; name: string } {
	return { call_id: item.callId ?? `call_${item.id}`, name: item.name ?? "unknown_tool" };
}

/**
 * One response's events, emitted as the chat chunks arrive, each landing in the group of the chunk that caused it.
 * A message or reasoning item opens on its first delta and closes when any other item starts; a tool call stays open
 * under its chat index until the stream ends, since chat may interleave its argument deltas with other calls' and
 * with text across chunks. What is still open when a finish reason cuts the response closes as incomplete.
 */
class EventStream {
	readonly events: ResponsesWireEvent[] = [];
	readonly streamed: ResponsesWireEvent[][] = [];
	readonly closing: ResponsesWireEvent[] = [];
	/** Indexed by output_index; dense once every open item has closed. */
	private readonly output: ResponseOutputItem[] = [];
	/** The message or reasoning item streaming its text, if one is; any other item's start closes it. */
	private openText: OpenText | undefined;
	/** The open tool calls by chat tool-call index; they close only when the stream ends. */
	private readonly openCalls = new Map<number, OpenCall>();
	private sink: ResponsesWireEvent[];
	private usage: ResponseUsage | undefined;
	private finishReason: string | undefined;

	constructor(private readonly request: ResponsesRequest) {
		this.sink = this.nextGroup();
		const opened = responseOf(request, "in_progress", [], undefined, undefined);
		this.emit({ type: "response.created", response: opened });
		this.emit({ type: "response.in_progress", response: opened });
	}

	private nextGroup(): ResponsesWireEvent[] {
		const group: ResponsesWireEvent[] = [];
		this.streamed.push(group);
		return group;
	}

	private emit(event: Unsequenced): void {
		const sequenced = { ...event, sequence_number: this.events.length };
		this.events.push(sequenced);
		this.sink.push(sequenced);
	}

	/** The first chunk shares the lifecycle head's group; every later chunk opens its own. */
	chunk(index: number, raw: unknown): void {
		if (index > 0) {
			this.sink = this.nextGroup();
		}
		if (!isRecord(raw)) {
			return;
		}
		if (isRecord(raw.usage)) {
			this.usage = usageOf(raw.usage);
		}
		const choice = Array.isArray(raw.choices) ? raw.choices[0] : undefined;
		if (!isRecord(choice)) {
			return;
		}
		if (typeof choice.finish_reason === "string") {
			this.finishReason = choice.finish_reason;
		}

		const delta = isRecord(choice.delta) ? choice.delta : {};
		const reasoning = reasoningTextOf(delta);
		if (reasoning !== undefined && reasoning !== "") {
			this.reasoning(reasoning);
		}
		const content = contentTextOf(delta);
		if (content !== undefined && content !== "") {
			this.text("output_text", content);
		}
		if (typeof delta.refusal === "string" && delta.refusal !== "") {
			this.text("refusal", delta.refusal);
		}
		const calls = Array.isArray(delta.tool_calls) ? delta.tool_calls.filter(isRecord) : [];
		for (const call of calls) {
			this.call(call);
		}
	}

	/** Closes what is open, then the response itself; the tail lands in `closing`, outside every chunk group. */
	finish(): ResponsesRendering {
		this.sink = this.closing;
		const reason = this.finishReason === undefined ? undefined : INCOMPLETE_REASONS.get(this.finishReason);
		const status: ItemStatus = reason === undefined ? "completed" : "incomplete";
		this.closeAll(status);

		const response = responseOf(this.request, status, this.output, this.usage, reason);
		this.emit({ type: reason === undefined ? "response.completed" : "response.incomplete", response });
		return { response, events: this.events, streamed: this.streamed, closing: this.closing };
	}

	private text(type: OpenPart["type"], delta: string): void {
		const message = this.openMessage();
		let part = message.parts[message.parts.length - 1];
		if (part === undefined || part.type !== type) {
			if (part !== undefined) {
				this.closePart(message, part);
			}
			part = { type, text: "" };
			message.parts.push(part);
			const at = { item_id: message.id, output_index: message.index, content_index: message.parts.length - 1 };
			const opened = type === "output_text" ? { type, text: "", annotations: [] } : { type, refusal: "" };
			this.emit({ type: "response.content_part.added", ...at, part: opened });
		}
		part.text += delta;

		const at = { item_id: message.id, output_index: message.index, content_index: message.parts.length - 1 };
		if (type === "output_text") {
			this.emit({ type: "response.output_text.delta", ...at, delta, logprobs: [] });
		} else {
			this.emit({ type: "response.refusal.delta", ...at, delta });
		}
	}

	private reasoning(delta: string): void {
		const item = this.openReasoning();
		item.text += delta;
		this.emit({
			type: "response.reasoning_summary_text.delta",
			item_id: item.id,
			output_index: item.index,
			summary_index: 0,
			delta,
		});
	}

	/** A chat tool call's id and name may arrive on any frame, the first one on OpenAI's. */
	private call(raw: Record<string, unknown>): void {
		const chatIndex = typeof raw.index === "number" ? raw.index : 0;
		const fn = isRecord(raw.function) ? raw.function : {};
		const callId = typeof raw.id === "string" ? raw.id : undefined;
		const name = typeof fn.name === "string" ? fn.name : undefined;
		const item = this.openCall(chatIndex, callId, name);
		item.callId = callId ?? item.callId;
		item.name = name ?? item.name;
		if (typeof fn.arguments === "string" && fn.arguments !== "") {
			item.args += fn.arguments;
			this.emit({
				type: "response.function_call_arguments.delta",
				item_id: item.id,
				output_index: item.index,
				delta: fn.arguments,
			});
		}
	}

	/** The open text item when it is a message, else a new one once the open reasoning item, if any, has closed. */
	private openMessage(): Extract<OpenItem, { kind: "message" }> {
		if (this.openText?.kind === "message") {
			return this.openText;
		}
		this.closeText();
		const index = this.output.length;
		const item: OpenItem = { kind: "message", id: `${ITEM_ID_PREFIXES.message}_${index}`, index, parts: [] };
		this.openText = item;
		const opened: ResponseOutputItem = {
			id: item.id,
			type: "message",
			role: "assistant",
			status: "in_progress",
			content: [],
		};
		this.output.push(opened);
		this.emit({ type: "response.output_item.added", output_index: index, item: opened });
		return item;
	}

	private openReasoning(): Extract<OpenItem, { kind: "reasoning" }> {
		if (this.openText?.kind === "reasoning") {
			return this.openText;
		}
		this.closeText();
		const index = this.output.length;
		const item: OpenItem = { kind: "reasoning", id: `${ITEM_ID_PREFIXES.reasoning}_${index}`, index, text: "" };
		this.openText = item;
		const opened: ResponseOutputItem = { id: item.id, type: "reasoning", status: "in_progress", summary: [] };
		this.output.push(opened);
		this.emit({ type: "response.output_item.added", output_index: index, item: opened });
		this.emit({
			type: "response.reasoning_summary_part.added",
			item_id: item.id,
			output_index: index,
			summary_index: 0,
			part: { type: "summary_text", text: "" },
		});
		return item;
	}

	/** The open call under this chat index, else a new one once the open text item, if any, has closed. */
	private openCall(chatIndex: number, callId: string | undefined, name: string | undefined): OpenCall {
		const existing = this.openCalls.get(chatIndex);
		if (existing !== undefined) {
			return existing;
		}
		this.closeText();
		const index = this.output.length;
		const item: OpenCall = {
			kind: "function_call",
			id: `${ITEM_ID_PREFIXES.function_call}_${index}`,
			index,
			chatIndex,
			callId,
			name,
			args: "",
		};
		this.openCalls.set(chatIndex, item);
		const opened: ResponseOutputItem = {
			id: item.id,
			type: "function_call",
			status: "in_progress",
			...callFields(item),
			arguments: "",
		};
		this.output.push(opened);
		this.emit({ type: "response.output_item.added", output_index: index, item: opened });
		return item;
	}

	private closePart(message: Extract<OpenItem, { kind: "message" }>, part: OpenPart): void {
		const at = { item_id: message.id, output_index: message.index, content_index: message.parts.length - 1 };
		if (part.type === "output_text") {
			this.emit({ type: "response.output_text.done", ...at, text: part.text, logprobs: [] });
			this.emit({
				type: "response.content_part.done",
				...at,
				part: { type: "output_text", text: part.text, annotations: [] },
			});
			return;
		}
		this.emit({ type: "response.refusal.done", ...at, refusal: part.text });
		this.emit({ type: "response.content_part.done", ...at, part: { type: "refusal", refusal: part.text } });
	}

	/** Closes the open message or reasoning item, if any: another item's start ends it. */
	private closeText(): void {
		if (this.openText !== undefined) {
			this.close(this.openText, "completed");
			this.openText = undefined;
		}
	}

	/** Closes every open item in output order: the stream's end, so a cut response closes them incomplete. */
	private closeAll(status: ItemStatus): void {
		const open: OpenItem[] = [...this.openCalls.values()];
		if (this.openText !== undefined) {
			open.push(this.openText);
		}
		for (const item of open.sort((a, b) => a.index - b.index)) {
			this.close(item, status);
		}
		this.openCalls.clear();
		this.openText = undefined;
	}

	/** The item's done form replaces its in-progress placeholder and goes out as output_item.done. */
	private close(item: OpenItem, status: ItemStatus): void {
		const done = this.closeItem(item, status);
		this.output[item.index] = done;
		this.emit({ type: "response.output_item.done", output_index: item.index, item: done });
	}

	/** The item's own closing events, then the item as output_item.done and the final response carry it. */
	private closeItem(item: OpenItem, status: ItemStatus): ResponseOutputItem {
		switch (item.kind) {
			case "message": {
				const last = item.parts[item.parts.length - 1];
				if (last !== undefined) {
					this.closePart(item, last);
				}
				const content = item.parts.map((part) =>
					part.type === "output_text"
						? { type: part.type, text: part.text, annotations: [] }
						: { type: part.type, refusal: part.text }
				);
				return { id: item.id, type: "message", role: "assistant", status, content };
			}
			case "reasoning": {
				const at = { item_id: item.id, output_index: item.index, summary_index: 0 };
				this.emit({ type: "response.reasoning_summary_text.done", ...at, text: item.text });
				this.emit({
					type: "response.reasoning_summary_part.done",
					...at,
					part: { type: "summary_text", text: item.text },
				});
				return this.reasoningItem(item, status);
			}
			case "function_call":
				this.emit({
					type: "response.function_call_arguments.done",
					item_id: item.id,
					output_index: item.index,
					arguments: item.args,
				});
				return { id: item.id, type: "function_call", status, ...callFields(item), arguments: item.args };
		}
	}

	private reasoningItem(item: Extract<OpenItem, { kind: "reasoning" }>, status: ItemStatus): ResponseReasoningItem {
		const done: ResponseReasoningItem = {
			id: item.id,
			type: "reasoning",
			status,
			summary: [{ type: "summary_text", text: item.text }],
		};
		return this.request.encryptedReasoning
			? { ...done, encrypted_content: encryptedContentOf(this.request, item) }
			: done;
	}
}

/** A chat scenario's chunks as the Responses stream and the complete response object behind it. */
export function renderResponses(chunks: unknown[], request: ResponsesRequest): ResponsesRendering {
	const stream = new EventStream(request);
	for (const [index, chunk] of chunks.entries()) {
		stream.chunk(index, chunk);
	}
	return stream.finish();
}

// The reply, and the stamps it issues as its bytes go out

/** Raw frames are written as latin1, one character per byte, so the UTF-8 bytes are spelled as latin1 characters. */
function latin1(text: string): string {
	return Buffer.from(text, "utf8").toString("latin1");
}

function sseText(events: readonly ResponsesWireEvent[]): string {
	return latin1(events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""));
}

function doneItemsOf(events: readonly ResponsesWireEvent[]): ResponseOutputItem[] {
	return events.flatMap((event) => (event.type === "response.output_item.done" ? [event.item] : []));
}

function stampsOf(output: readonly ResponseOutputItem[]): ReasoningStamp[] {
	return output.flatMap((item) =>
		item.type === "reasoning" && typeof item.encrypted_content === "string"
			? [{ id: item.id, encrypted_content: item.encrypted_content }]
			: []
	);
}

function issue(state: ResponsesState, stamps: readonly ReasoningStamp[]): void {
	for (const stamp of stamps) {
		state.issued.set(stamp.encrypted_content, stamp.id);
		state.encryptedReasoningIssued += 1;
	}
}

/** A written chunk as the frame text it is: one character per byte, the spelling the frames use. */
function writtenText(chunk: unknown): string {
	if (typeof chunk === "string") {
		return chunk;
	}
	if (chunk instanceof Uint8Array) {
		return Buffer.from(chunk).toString("latin1");
	}
	return "";
}

/** A response still able to carry bytes: neither ended nor destroyed. */
function isOpen(res: ServerResponse): boolean {
	return !res.destroyed && !res.writableEnded;
}

/**
 * Counts a frame's stamps issued once the write carrying that frame completes: the boolean a write returns is
 * backpressure as well, so the callback decides. The bytes are matched to the frame they are, never searched for a
 * stamp, so a stamp quoted inside assistant text is text. playScenario writes each frame as one Buffer argument, so
 * the callback slot is free.
 */
function issueOnWrite(
	res: ServerResponse,
	state: ResponsesState,
	frames: readonly string[],
	frameStamps: ReadonlyArray<readonly ReasoningStamp[]>
): void {
	const stampsByFrame = new Map(frames.map((frame, index) => [frame, frameStamps[index] ?? []]));
	const write = res.write.bind(res) as (
		chunk: unknown,
		callback?: (error: Error | null | undefined) => void
	) => boolean;
	res.write = ((chunk: unknown): boolean => {
		const stamps = stampsByFrame.get(writtenText(chunk)) ?? [];
		if (stamps.length === 0 || !isOpen(res)) {
			return write(chunk);
		}
		return write(chunk, (error) => {
			if (!error) {
				issue(state, stamps);
			}
		});
	}) as typeof res.write;
}

/** Counts a body's stamps issued once the whole response is handed off; a response dead before it never finishes. */
function issueOnFinish(res: ServerResponse, state: ResponsesState, stamps: readonly ReasoningStamp[]): void {
	if (stamps.length === 0 || !isOpen(res)) {
		return;
	}
	res.once("finish", () => issue(state, stamps));
}

/** The chat scenario the dispatcher chose, as the Responses route answers it. */
export type ResponsesReply =
	/** An error or raw bytes: the chat scenario as it is. */
	| { type: "verbatim"; scenario: Extract<Scenario, { type: "error" | "raw" }> }
	/** A non-streaming request: the complete response object. */
	| { type: "json"; response: ResponsesWireResponse }
	/** A streaming request: the events as SSE frames, and the stamps each frame carries, issued as that frame goes out. */
	| { type: "stream"; scenario: RawScenario; frameStamps: ReadonlyArray<readonly ReasoningStamp[]> };

/**
 * An error or raw bytes play as they are; a non-streaming request gets the complete response object; the SSE kinds
 * play as one verbatim frame per chat chunk (so a paced scenario keeps its pacing), the closing events riding the last
 * chunk's frame; an abort plays the chunks' frames alone under its own tail, so the peer sees a response that never
 * closed.
 */
export function responsesReply(scenario: Scenario, request: ResponsesRequest): ResponsesReply {
	if (scenario.type === "error" || scenario.type === "raw") {
		return { type: "verbatim", scenario };
	}
	const { response, streamed, closing } = renderResponses(scenario.chunks, request);
	if (!request.stream) {
		return { type: "json", response };
	}

	const frames = streamed.map((group) => ({ text: sseText(group), stamps: stampsOf(doneItemsOf(group)) }));
	if (scenario.type === "sse-abort") {
		const aborted: RawScenario = {
			type: "raw",
			statusCode: 200,
			headers: SSE_HEADERS,
			frames: frames.map((frame) => frame.text),
			tail: scenario.tail === "no-done" ? "end" : scenario.tail,
			...(scenario.stallMs === undefined ? {} : { stallMs: scenario.stallMs }),
			...(scenario.delayMs === undefined ? {} : { frameDelayMs: scenario.delayMs }),
		};
		return { type: "stream", scenario: aborted, frameStamps: frames.map((frame) => frame.stamps) };
	}

	const last = frames[frames.length - 1] ?? { text: "", stamps: [] };
	frames[frames.length - 1] = {
		text: last.text + sseText(closing),
		stamps: [...last.stamps, ...stampsOf(doneItemsOf(closing))],
	};
	const closed: RawScenario = {
		type: "raw",
		statusCode: 200,
		headers: SSE_HEADERS,
		frames: frames.map((frame) => frame.text),
		tail: "end",
		...(scenario.type === "sse-delayed" ? { frameDelayMs: scenario.delayMs } : {}),
	};
	return { type: "stream", scenario: closed, frameStamps: frames.map((frame) => frame.stamps) };
}

/**
 * Writes the reply to the socket. A stamp counts as issued once the bytes carrying it are handed to the socket (the
 * frame's write callback, the JSON body's finish event), so a stamp whose bytes never left (an abort's unsent tail, a
 * frame a disconnect suppressed, a reply to a dead socket) stays foreign when it comes back. The guards skip the
 * registration alone; what a dead response does with the write is the fake's writer's.
 */
export function playResponses(res: ServerResponse, reply: ResponsesReply, state: ResponsesState): void {
	switch (reply.type) {
		case "verbatim":
			playScenario(res, reply.scenario, false);
			return;
		case "json":
			issueOnFinish(res, state, stampsOf(reply.response.output));
			sendJson(res, 200, reply.response);
			return;
		case "stream":
			issueOnWrite(res, state, reply.scenario.frames, reply.frameStamps);
			playScenario(res, reply.scenario, true);
			return;
	}
}
