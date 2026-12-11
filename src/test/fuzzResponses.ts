import { cloneJson, isRecord } from "../shared/util/json";
import type { ResponsesRequest } from "./fakeStack/responses";
import { renderResponses } from "./fakeStack/responses";
import type { FuzzEvent } from "./fuzzCorpus";
import {
	generateEvents,
	interleave,
	mulberry32,
	PROPERTY_EVENT_KIND_WEIGHTS,
	type PropertyEventKindWeight,
	TAIL_EVENT_KINDS,
	type TailEventKind,
} from "./fuzzStream";
import { expectDefined } from "./pureHelpers";

/**
 * The Responses decoder's fuzzing layer over the shared chat machinery: which chat FuzzEvents the oracle in
 * fuzzStream.ts covers on the Responses wire, their rendering into OpenAI's event grammar through the fake's renderer,
 * and the mutations of a rendered stream the chat generators cannot spell. Generators and mutators only: assemble()
 * and the suites' own asserts hold the expectations.
 */

/** Every control token the chat text parser reads opens with it. */
const CONTROL_TOKEN_PREFIX = "<|";

/** The chat kinds no event of which passes appliesOnResponses, left out of the Responses draws. */
const KINDS_OFF_RESPONSES: ReadonlySet<string> = new Set([
	"inline-tool",
	"duplicate-tool",
	"split-inline-tool",
	"inline-no-index",
	"stray-sigil-prose",
	"citation",
	"indexless-delta-tool",
	"unterminated-inline-tail",
	"truncated-token-tail",
]);

/** Argument text an orphan delta may carry: nothing, blanks, two whole objects, and three that never parse as one. */
const ORPHAN_DELTAS = ["", " ", "{}", '{"seq":99}', '{"q":', "nope", "[1]"] as const;

const INCOMPLETE_REASONS = ["max_output_tokens", "content_filter"] as const;

/** How a cut call's terminal item reports it: a status short of completed, none, or no item at its position. */
const CUT_ITEM_SHAPES = ["incomplete", "in_progress", "status-less", "hole"] as const;

/** The events a cut strips from its call; the output_item.added stays, so the call was opened. */
const CUT_EVENT_TYPES: ReadonlySet<string> = new Set([
	"response.function_call_arguments.delta",
	"response.function_call_arguments.done",
	"response.output_item.done",
]);

const TERMINAL_TYPES: ReadonlySet<string> = new Set(["response.completed", "response.incomplete"]);

export const RESPONSES_MUTATION_KINDS = [
	"drop-item-done",
	"share-item-id",
	"orphan-delta",
	"interleave-call-deltas",
	"truncate-call",
	"incomplete-verdict",
	"cut-call",
	"failed-terminal",
	"error-event",
] as const;

/** The chat kinds drawn for the Responses decoder, at the chat weights. */
export const RESPONSES_EVENT_KIND_WEIGHTS: readonly PropertyEventKindWeight[] = PROPERTY_EVENT_KIND_WEIGHTS.filter(
	(entry) => !KINDS_OFF_RESPONSES.has(entry.kind)
);

export const RESPONSES_TAIL_EVENT_KINDS: readonly TailEventKind[] = TAIL_EVENT_KINDS.filter(
	(kind) => !KINDS_OFF_RESPONSES.has(kind)
);

export type ResponsesMutationKind = (typeof RESPONSES_MUTATION_KINDS)[number];
type IncompleteReason = (typeof INCOMPLETE_REASONS)[number];
type CutItemShape = (typeof CUT_ITEM_SHAPES)[number];

export type OrphanDeltaText = (typeof ORPHAN_DELTAS)[number];

/** A Responses stream event as its SSE payload parses: plain JSON. */
export type ResponsesWireEvent = Record<string, unknown>;

/** A function_call item a stream opened, read off its output_item.added event. */
export interface OpenedCall {
	id: string;
	callId: string;
	name: string;
	outputIndex: number;
}

export interface SharedItemId {
	events: ResponsesWireEvent[];
	/** The call whose events now carry the earlier call's item id; undefined when the stream opened fewer than two. */
	absorbed: OpenedCall | undefined;
}

export interface OrphanDelta {
	events: ResponsesWireEvent[];
	delta: OrphanDeltaText;
	outputIndex: number;
}

export interface IncompleteVerdict {
	events: ResponsesWireEvent[];
	reason: IncompleteReason | undefined;
}

export interface CutCall {
	events: ResponsesWireEvent[];
	/** The call that lost its argument bytes; undefined when the stream opened none. */
	cut: OpenedCall | undefined;
	reason: IncompleteReason | undefined;
	shape: CutItemShape;
}

export interface InterleavedCalls {
	events: ResponsesWireEvent[];
	/** The two calls whose deltas now alternate; undefined when no two calls both stream arguments after both opened. */
	interleaved: [OpenedCall, OpenedCall] | undefined;
}

export interface TruncatedCall {
	events: ResponsesWireEvent[];
	/** The call left with one argument byte; undefined when no opened call streamed a delta. */
	truncated: OpenedCall | undefined;
}

export interface ErrorEvent {
	events: ResponsesWireEvent[];
	/** The position the error frame was inserted at, the far side of the terminal event included. */
	at: number;
}

/** A uniform draw; random() stays below 1, so the index is always inside the list. */
function pick<T>(random: () => number, items: readonly T[]): T {
	return items[Math.floor(random() * items.length)] as T;
}

function deltaOf(chunk: unknown): Record<string, unknown> | undefined {
	if (!isRecord(chunk) || !Array.isArray(chunk.choices)) {
		return undefined;
	}
	const choice: unknown = chunk.choices[0];
	return isRecord(choice) && isRecord(choice.delta) ? choice.delta : undefined;
}

/** The chat delta's visible text: the content string, or the text parts of a content array. */
function contentTextOf(delta: Record<string, unknown>): string {
	if (typeof delta.content === "string") {
		return delta.content;
	}
	if (!Array.isArray(delta.content)) {
		return "";
	}
	return delta.content
		.filter(isRecord)
		.map((part) => (typeof part.text === "string" ? part.text : ""))
		.join("");
}

function hasNumericIndex(call: unknown): boolean {
	return isRecord(call) && typeof call.index === "number";
}

/**
 * Whether the chat oracle's expectations for the event hold on the Responses wire. Every other event renders through
 * fakeStack/responses.ts with the same text, calls, and thinking.
 *
 *   content carrying a control token ("<|")     -> the inline text tool-call parser does not run on Responses: the
 *                                                  sigils and the call's JSON stay visible text and dispatch nothing
 *                                                  (inline-tool, duplicate-tool, split-inline-tool, inline-no-index,
 *                                                  stray-sigil-prose, unterminated-inline-tail, truncated-token-tail)
 *   a citation                                  -> the renderer carries no annotations, so no Sources trailer forms
 *                                                  (the decoder's annotation branch keeps its unit fixtures)
 *   a tool_calls frame without a numeric index  -> the renderer keys a chat call by its numeric index alone; the
 *                                                  numeric-string and the absent index are the chat wire's leniency
 *                                                  (lenient-delta-tool's first variant, indexless-delta-tool)
 *
 * The thinking expectation holds on text: for the next turn's reasoning replay the Responses decoder adds an empty
 * stamped part per reasoning item, which the chat decoder never does, and the oracle compares the text alone. The
 * spacer's place differs too: both decoders space once before the first tool call, the Responses decoder at dispatch
 * as well (processor.test.ts pins the flush behind the text), which streaming.property.test.ts applies to the text.
 */
export function appliesOnResponses(event: FuzzEvent): boolean {
	if (event.citation !== undefined) {
		return false;
	}
	const deltas = event.chunks.flatMap((chunk) => {
		const delta = deltaOf(chunk);
		return delta === undefined ? [] : [delta];
	});
	// The event's content as one text: a slice may cut the opener between its two characters.
	const content = deltas.map(contentTextOf).join("");
	const calls = deltas.flatMap((delta) => (Array.isArray(delta.tool_calls) ? delta.tool_calls : []));
	return !content.includes(CONTROL_TOKEN_PREFIX) && calls.every(hasNumericIndex);
}

/** The docker Responses targets' streams: the chat generator over the Responses kinds, every event applying there. */
export function generateResponsesEvents(random: () => number, directMode: boolean): FuzzEvent[] {
	return generateEvents(random, directMode, RESPONSES_EVENT_KIND_WEIGHTS, RESPONSES_TAIL_EVENT_KINDS).filter(
		appliesOnResponses
	);
}

/**
 * The chat chunks' stream in OpenAI's Responses grammar: the fake's rendering, serialized and parsed back as the wire
 * carries it. encryptedReasoning stamps every reasoning item's done event, the shape the extension's store: false
 * request gets.
 */
export function responsesWireEvents(chunks: unknown[], encryptedReasoning: boolean): ResponsesWireEvent[] {
	const request: ResponsesRequest = {
		model: "fake-fuzz",
		stream: true,
		maxOutputTokens: null,
		encryptedReasoning,
		serial: 1,
	};
	return renderResponses(chunks, request).events.map((event) => JSON.parse(JSON.stringify(event)));
}

export function openedCalls(events: readonly ResponsesWireEvent[]): OpenedCall[] {
	return events.flatMap((event) => {
		const item = isRecord(event.item) ? event.item : undefined;
		if (event.type !== "response.output_item.added" || item?.type !== "function_call") {
			return [];
		}
		return [
			{
				id: String(item.id),
				callId: String(item.call_id),
				name: String(item.name),
				outputIndex: Number(event.output_index),
			},
		];
	});
}

/** Whether the event names the item: an argument event by item_id, an item event by its item's id. */
function namesItem(event: ResponsesWireEvent, id: string): boolean {
	return event.item_id === id || (isRecord(event.item) && event.item.id === id);
}

/** Whether the event is one of the call's own: it names the item under the call's output index. */
function belongsTo(event: ResponsesWireEvent, call: OpenedCall): boolean {
	return namesItem(event, call.id) && event.output_index === call.outputIndex;
}

function isArgumentDelta(event: ResponsesWireEvent): boolean {
	return event.type === "response.function_call_arguments.delta";
}

/** The position of the call's output_item.added event. */
function openedAt(events: readonly ResponsesWireEvent[], call: OpenedCall): number {
	return events.findIndex((event) => event.type === "response.output_item.added" && belongsTo(event, call));
}

function terminalIndex(events: readonly ResponsesWireEvent[]): number {
	return events.findIndex((event) => TERMINAL_TYPES.has(String(event.type)));
}

/** The stream with its terminal event rewritten on a deep copy; unchanged when no terminal event exists. */
function withTerminal(
	events: readonly ResponsesWireEvent[],
	rewrite: (terminal: ResponsesWireEvent) => ResponsesWireEvent
): ResponsesWireEvent[] {
	const at = terminalIndex(events);
	return events.map((event, index) => (index === at ? rewrite(cloneJson(event)) : event));
}

function without(record: Record<string, unknown>, key: string): Record<string, unknown> {
	return Object.fromEntries(Object.entries(record).filter(([name]) => name !== key));
}

function incompleteTerminal(terminal: ResponsesWireEvent, reason: IncompleteReason | undefined): ResponsesWireEvent {
	const response = isRecord(terminal.response) ? terminal.response : {};
	return {
		...terminal,
		type: "response.incomplete",
		response: { ...response, status: "incomplete", incomplete_details: reason === undefined ? null : { reason } },
	};
}

/** The cut call's terminal item: no argument bytes anywhere, under a status short of completed, none, or no item at all. */
function cutItem(item: Record<string, unknown>, shape: CutItemShape): unknown {
	switch (shape) {
		case "incomplete":
		case "in_progress":
			return { ...item, arguments: "", status: shape };
		case "status-less":
			return without({ ...item, arguments: "" }, "status");
		case "hole":
			return null;
	}
}

/**
 * The calls' arguments survive in their deltas alone: no arguments.done event, and empty arguments on their done and
 * terminal items, which the decoder reads as nothing to replace the deltas with.
 */
function withoutArgumentCopies(events: readonly ResponsesWireEvent[], ids: ReadonlySet<string>): ResponsesWireEvent[] {
	return events.flatMap((event) => {
		if (event.type === "response.function_call_arguments.done" && ids.has(String(event.item_id))) {
			return [];
		}
		const copy = cloneJson(event);
		if (isRecord(copy.item) && ids.has(String(copy.item.id))) {
			copy.item.arguments = "";
		}
		if (isRecord(copy.response) && Array.isArray(copy.response.output)) {
			for (const item of copy.response.output) {
				if (isRecord(item) && ids.has(String(item.id))) {
					item.arguments = "";
				}
			}
		}
		return [copy];
	});
}

/** The event with the item under `from` renamed to `to`, on a deep copy: an argument event, an item event, or the terminal output. */
function renamedItem(event: ResponsesWireEvent, from: string, to: string): ResponsesWireEvent {
	const copy = cloneJson(event);
	if (copy.item_id === from) {
		copy.item_id = to;
	}
	if (isRecord(copy.item) && copy.item.id === from) {
		copy.item.id = to;
	}
	if (isRecord(copy.response) && Array.isArray(copy.response.output)) {
		for (const item of copy.response.output) {
			if (isRecord(item) && item.id === from) {
				item.id = to;
			}
		}
	}
	return copy;
}

/** One output_item.done event removed, whichever item it closed. */
export function dropItemDone(events: readonly ResponsesWireEvent[], random: () => number): ResponsesWireEvent[] {
	const positions = events.flatMap((event, index) => (event.type === "response.output_item.done" ? [index] : []));
	if (positions.length === 0) {
		return [...events];
	}
	const dropped = pick(random, positions);
	return events.filter((_, index) => index !== dropped);
}

/** A later opened call takes an earlier one's item id on every event naming it, the terminal output included. */
export function shareItemId(events: readonly ResponsesWireEvent[], random: () => number): SharedItemId {
	const calls = openedCalls(events);
	if (calls.length < 2) {
		return { events: [...events], absorbed: undefined };
	}
	const first = Math.floor(random() * (calls.length - 1));
	const keeper = expectDefined(calls[first]);
	const absorbed = pick(random, calls.slice(first + 1));
	return { events: events.map((event) => renamedItem(event, absorbed.id, keeper.id)), absorbed };
}

/** An argument delta under an output index no item holds, with no item_id, anywhere up to the terminal event. */
export function insertOrphanDelta(events: readonly ResponsesWireEvent[], random: () => number): OrphanDelta {
	const used = events.flatMap((event) => (typeof event.output_index === "number" ? [event.output_index] : []));
	const outputIndex = Math.max(-1, ...used) + 1 + Math.floor(random() * 3);
	const delta = pick(random, ORPHAN_DELTAS);
	const end = terminalIndex(events);
	const at = Math.floor(random() * ((end === -1 ? events.length : end) + 1));
	const orphan: ResponsesWireEvent = {
		type: "response.function_call_arguments.delta",
		output_index: outputIndex,
		delta,
		sequence_number: -1,
	};
	return { events: [...events.slice(0, at), orphan, ...events.slice(at)], delta, outputIndex };
}

/**
 * Two opened calls' argument deltas alternate across the slots those deltas held after both calls opened, so no delta
 * moves ahead of its own output_item.added, and the deltas are the only copy of those arguments left: the decoder
 * must reassemble each call from them.
 */
export function interleaveCallDeltas(events: readonly ResponsesWireEvent[], random: () => number): InterleavedCalls {
	const calls = openedCalls(events);
	if (calls.length < 2) {
		return { events: [...events], interleaved: undefined };
	}
	const first = pick(random, calls);
	const second = pick(
		random,
		calls.filter((call) => call !== first)
	);
	const bothOpen = Math.max(openedAt(events, first), openedAt(events, second));
	const slotsOf = (call: OpenedCall): number[] =>
		events.flatMap((event, index) =>
			index > bothOpen && isArgumentDelta(event) && belongsTo(event, call) ? [index] : []
		);
	const firstSlots = slotsOf(first);
	const secondSlots = slotsOf(second);
	if (firstSlots.length === 0 || secondSlots.length === 0) {
		return { events: [...events], interleaved: undefined };
	}
	const slots = [...firstSlots, ...secondSlots].sort((a, b) => a - b);
	const merged = interleave(
		firstSlots.map((slot) => expectDefined(events[slot])),
		secondSlots.map((slot) => expectDefined(events[slot]))
	);
	const result = [...events];
	slots.forEach((slot, position) => {
		result[slot] = expectDefined(merged[position]);
	});
	return { events: withoutArgumentCopies(result, new Set([first.id, second.id])), interleaved: [first, second] };
}

/** The terminal event as response.incomplete, under a reason or none; every item keeps its own status. */
export function endIncomplete(events: readonly ResponsesWireEvent[], random: () => number): IncompleteVerdict {
	const reason = pick(random, [...INCOMPLETE_REASONS, undefined]);
	return { events: withTerminal(events, (terminal) => incompleteTerminal(terminal, reason)), reason };
}

/** The stream with the terminal output item at `index` rewritten; the output array is positional, so no id is read. */
function withTerminalItem(
	events: readonly ResponsesWireEvent[],
	index: number,
	rewrite: (item: Record<string, unknown>) => unknown
): ResponsesWireEvent[] {
	return withTerminal(events, (terminal) => {
		const response = isRecord(terminal.response) ? terminal.response : {};
		const output = Array.isArray(response.output) ? response.output : [];
		terminal.response = {
			...response,
			output: output.map((item, at) => (at === index && isRecord(item) ? rewrite(item) : item)),
		};
		return terminal;
	});
}

/**
 * One opened call loses every argument byte and both of its done events, and the response ends incomplete with that
 * call's terminal item short of completed: the shape of a server that stopped mid-call. The cut reaches the one wire
 * item at the call's output index, so a stream where two items share an id keeps the other item whole.
 */
export function cutCall(events: readonly ResponsesWireEvent[], random: () => number): CutCall {
	const calls = openedCalls(events);
	const reason = pick(random, [...INCOMPLETE_REASONS, undefined]);
	const shape = pick(random, CUT_ITEM_SHAPES);
	if (calls.length === 0) {
		return { events: [...events], cut: undefined, reason, shape };
	}
	const cut = pick(random, calls);
	const kept = events.filter((event) => !(belongsTo(event, cut) && CUT_EVENT_TYPES.has(String(event.type))));
	const ended = withTerminal(kept, (terminal) => incompleteTerminal(terminal, reason));
	return { events: withTerminalItem(ended, cut.outputIndex, (item) => cutItem(item, shape)), cut, reason, shape };
}

/**
 * One opened call keeps the first byte of its first argument delta and nothing else: no later delta, no done event,
 * a hole at its terminal position. Pending and unparsable at EOF, it is the flush's invalid-JSON drop on an uncut
 * response, and the drop a cancelled request must never log.
 */
export function truncateCallArguments(events: readonly ResponsesWireEvent[], random: () => number): TruncatedCall {
	const streaming = openedCalls(events).filter((call) =>
		events.some((event) => isArgumentDelta(event) && belongsTo(event, call))
	);
	if (streaming.length === 0) {
		return { events: [...events], truncated: undefined };
	}
	const truncated = pick(random, streaming);
	let kept = false;
	const stripped = events.flatMap((event) => {
		if (!belongsTo(event, truncated)) {
			return [event];
		}
		if (isArgumentDelta(event) && !kept) {
			kept = true;
			return [{ ...event, delta: String(event.delta).slice(0, 1) }];
		}
		return CUT_EVENT_TYPES.has(String(event.type)) ? [] : [event];
	});
	return { events: withTerminalItem(stripped, truncated.outputIndex, () => null), truncated };
}

/** The terminal event as response.failed, with an error object, a null one, or none at all. */
export function endFailed(events: readonly ResponsesWireEvent[], random: () => number): ResponsesWireEvent[] {
	const error = pick(random, [{ code: "server_error", message: "upstream failed" }, null, undefined]);
	return withTerminal(events, (terminal) => {
		const response = isRecord(terminal.response) ? terminal.response : {};
		const failed = { ...without(response, "error"), status: "failed" };
		return { ...terminal, type: "response.failed", response: error === undefined ? failed : { ...failed, error } };
	});
}

/**
 * A bare error event, or the typeless envelope of LiteLLM's shared SSE generator (the chat endpoint's error frame, which
 * the decoder reads on this route too), at any point of the stream, the terminal's far side included.
 */
export function insertErrorEvent(events: readonly ResponsesWireEvent[], random: () => number): ErrorEvent {
	const frame = pick<ResponsesWireEvent>(random, [
		{ type: "error", code: "server_error", message: "upstream failed", param: null, sequence_number: -1 },
		{ error: { message: "upstream failed", type: "internal_error", code: 500 } },
	]);
	const at = Math.floor(random() * (events.length + 1));
	return { events: [...events.slice(0, at), frame, ...events.slice(at)], at };
}

/** One mutation by its shrinkable coordinates: a pure function of (kind, seed, events). */
export function mutateResponsesStream(
	kind: ResponsesMutationKind,
	seed: number,
	events: readonly ResponsesWireEvent[]
): ResponsesWireEvent[] {
	const random = mulberry32(seed);
	switch (kind) {
		case "drop-item-done":
			return dropItemDone(events, random);
		case "share-item-id":
			return shareItemId(events, random).events;
		case "orphan-delta":
			return insertOrphanDelta(events, random).events;
		case "interleave-call-deltas":
			return interleaveCallDeltas(events, random).events;
		case "truncate-call":
			return truncateCallArguments(events, random).events;
		case "incomplete-verdict":
			return endIncomplete(events, random).events;
		case "cut-call":
			return cutCall(events, random).events;
		case "failed-terminal":
			return endFailed(events, random);
		case "error-event":
			return insertErrorEvent(events, random).events;
	}
}
