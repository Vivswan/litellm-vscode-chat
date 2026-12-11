import type {
	ResponseCompletedEvent,
	ResponseError,
	ResponseErrorEvent,
	ResponseFailedEvent,
	ResponseFunctionCallArgumentsDeltaEvent,
	ResponseFunctionCallArgumentsDoneEvent,
	ResponseFunctionToolCall,
	ResponseIncompleteEvent,
	ResponseOutputItem,
	ResponseOutputItemAddedEvent,
	ResponseOutputItemDoneEvent,
	ResponseOutputTextAnnotationAddedEvent,
	ResponseReasoningItem,
	ResponseReasoningSummaryTextDeltaEvent,
	ResponseReasoningTextDeltaEvent,
	ResponseRefusalDeltaEvent,
	ResponseStreamEvent,
	Response as ResponsesResponse,
	ResponseTextDeltaEvent,
	ResponseUsage,
} from "openai/resources/responses/responses";
import { isRecord } from "../../../shared/util/json";

/**
 * Streaming wire format for /v1/responses SSE events, and the lenient per-event narrowing the stream processor runs
 * on the hot path. Every shape below is a projection of the SDK's own event interface, so a field the SDK renames
 * fails the typecheck here; the reads stay hand-rolled so nothing throws and no event is dropped for a field this file
 * does not know.
 *   numeric-string output_index -> accepted
 */

/** A literal vocabulary widened to its primitive: a value the SDK does not list still narrows. */
type Widened<T> = T extends string ? string : T extends number ? number : T;

/** The leaf fields of an SDK shape the decoder reads, each as the wire may omit it. */
type Read<T, K extends keyof T> = { readonly [P in K]-?: Widened<NonNullable<T[P]>> | undefined };

/** One nested SDK field read as a narrowed shape of its own; the key stays the SDK's. */
type Within<T, K extends keyof T, Shape> = { readonly [P in K]-?: Shape };

type Tagged<E extends ResponseStreamEvent> = Pick<E, "type">;

type FunctionCallItem = Pick<ResponseFunctionToolCall, "type"> &
	Read<ResponseFunctionToolCall, "id" | "call_id" | "name" | "arguments" | "status">;

type ReasoningItem = Pick<ResponseReasoningItem, "type"> &
	Read<ResponseReasoningItem, "id" | "encrypted_content"> &
	Within<ResponseReasoningItem, "summary", ReadonlyArray<Read<ResponseReasoningItem.Summary, "text">>>;

type ImageGenerationItem = Pick<ResponseOutputItem.ImageGenerationCall, "type"> &
	Read<ResponseOutputItem.ImageGenerationCall, "result"> &
	Within<ResponseOutputItem.ImageGenerationCall, "output_format", string>;

/** The output items the decoder acts on; a message item needs none, its text arrives as deltas. */
export type ResponsesOutputItem = FunctionCallItem | ReasoningItem | ImageGenerationItem;

type UrlCitation = Pick<ResponseOutputTextAnnotationAddedEvent.URLCitation, "type"> &
	Read<ResponseOutputTextAnnotationAddedEvent.URLCitation, "url" | "title">;

export type ResponsesUsage = Read<ResponseUsage, "input_tokens" | "output_tokens" | "total_tokens"> &
	Within<ResponseUsage, "input_tokens_details", Read<ResponseUsage.InputTokensDetails, "cached_tokens"> | undefined> &
	Within<
		ResponseUsage,
		"output_tokens_details",
		Read<ResponseUsage.OutputTokensDetails, "reasoning_tokens"> | undefined
	>;

/**
 * What the decoder reads off the terminal payload, a full Response: its usage, its incomplete reason, and its output
 * array's function_call items at their positions (each one's output_index), other kinds left as holes.
 */
type ResponseFacts = Within<ResponsesResponse, "usage", ResponsesUsage | undefined> &
	Within<ResponsesResponse, "incomplete_details", Read<ResponsesResponse.IncompleteDetails, "reason"> | undefined> &
	Within<ResponsesResponse, "output", ReadonlyArray<FunctionCallItem | undefined>>;

type FailedResponse = Within<ResponsesResponse, "error", Read<ResponseError, "code" | "message"> | undefined>;

/** The handled events, discriminated by the wire's own type string. */
export type ResponsesEvent =
	| (Tagged<ResponseOutputItemAddedEvent> &
			Read<ResponseOutputItemAddedEvent, "output_index"> &
			Within<ResponseOutputItemAddedEvent, "item", FunctionCallItem>)
	| (Tagged<ResponseOutputItemDoneEvent> &
			Read<ResponseOutputItemDoneEvent, "output_index"> &
			Within<ResponseOutputItemDoneEvent, "item", ResponsesOutputItem>)
	| (Pick<ResponseFunctionCallArgumentsDeltaEvent, "type" | "delta"> &
			Read<ResponseFunctionCallArgumentsDeltaEvent, "item_id" | "output_index">)
	| (Pick<ResponseFunctionCallArgumentsDoneEvent, "type" | "arguments"> &
			Read<ResponseFunctionCallArgumentsDoneEvent, "item_id" | "output_index">)
	| Pick<ResponseTextDeltaEvent, "type" | "delta">
	| Pick<ResponseRefusalDeltaEvent, "type" | "delta">
	| (Tagged<ResponseOutputTextAnnotationAddedEvent> &
			Within<ResponseOutputTextAnnotationAddedEvent, "annotation", UrlCitation>)
	| (Pick<ResponseReasoningSummaryTextDeltaEvent, "type" | "delta"> &
			Read<ResponseReasoningSummaryTextDeltaEvent, "item_id">)
	| (Pick<ResponseReasoningTextDeltaEvent, "type" | "delta"> & Read<ResponseReasoningTextDeltaEvent, "item_id">)
	| (Tagged<ResponseCompletedEvent> & Within<ResponseCompletedEvent, "response", ResponseFacts>)
	| (Tagged<ResponseIncompleteEvent> & Within<ResponseIncompleteEvent, "response", ResponseFacts>)
	| (Tagged<ResponseFailedEvent> & Within<ResponseFailedEvent, "response", FailedResponse>)
	| (Tagged<ResponseErrorEvent> & Read<ResponseErrorEvent, "code" | "message" | "param">)
	// LiteLLM's in-band envelope, the chat endpoint's typeless `{"error": {...}}` payload, which the proxy streams here
	// too when the upstream fails after the 200. The tag is this file's: the wire carries none.
	| { type: "error_envelope"; error: Record<string, unknown> };

function stringField(raw: Record<string, unknown>, key: string): string | undefined {
	const value = raw[key];
	return typeof value === "string" ? value : undefined;
}

function numberField(raw: Record<string, unknown>, key: string): number | undefined {
	const value = raw[key];
	return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

/** OpenAI-compatible proxies may send the index as a numeric string. */
function indexField(raw: Record<string, unknown>, key: string): number | undefined {
	const value = raw[key];
	if (typeof value === "string" && /^\d+$/.test(value)) {
		return Number(value);
	}
	return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function narrowItem(raw: unknown): ResponsesOutputItem | undefined {
	if (!isRecord(raw)) {
		return undefined;
	}
	const type = raw.type;
	if (type === "function_call") {
		return {
			type,
			id: stringField(raw, "id"),
			call_id: stringField(raw, "call_id"),
			name: stringField(raw, "name"),
			arguments: stringField(raw, "arguments"),
			status: stringField(raw, "status"),
		};
	}
	if (type === "reasoning") {
		const entries = Array.isArray(raw.summary) ? raw.summary.filter(isRecord) : [];
		return {
			type,
			id: stringField(raw, "id"),
			encrypted_content: stringField(raw, "encrypted_content"),
			summary: entries.map((entry) => ({ text: stringField(entry, "text") })),
		};
	}
	if (type === "image_generation_call") {
		// An absent format reads as png, the image tool's documented default
		// (developers.openai.com/api/docs/guides/image-generation); a present value of another type stays unusable.
		const format = raw.output_format;
		const outputFormat = format === undefined || format === null ? "png" : (stringField(raw, "output_format") ?? "");
		return { type, result: stringField(raw, "result"), output_format: outputFormat };
	}
	return undefined;
}

function narrowUrlCitation(raw: unknown): UrlCitation | undefined {
	if (!isRecord(raw) || raw.type !== "url_citation") {
		return undefined;
	}
	return { type: "url_citation", url: stringField(raw, "url"), title: stringField(raw, "title") };
}

function narrowUsage(raw: unknown): ResponsesUsage | undefined {
	if (!isRecord(raw)) {
		return undefined;
	}
	const input = isRecord(raw.input_tokens_details) ? raw.input_tokens_details : undefined;
	const output = isRecord(raw.output_tokens_details) ? raw.output_tokens_details : undefined;
	return {
		input_tokens: numberField(raw, "input_tokens"),
		output_tokens: numberField(raw, "output_tokens"),
		total_tokens: numberField(raw, "total_tokens"),
		input_tokens_details: input ? { cached_tokens: numberField(input, "cached_tokens") } : undefined,
		output_tokens_details: output ? { reasoning_tokens: numberField(output, "reasoning_tokens") } : undefined,
	};
}

function narrowResponseFacts(raw: unknown): ResponseFacts {
	const response = isRecord(raw) ? raw : {};
	const incomplete = isRecord(response.incomplete_details) ? response.incomplete_details : undefined;
	const output: unknown[] = Array.isArray(response.output) ? response.output : [];
	return {
		usage: narrowUsage(response.usage),
		incomplete_details: incomplete ? { reason: stringField(incomplete, "reason") } : undefined,
		output: output.map((item) => {
			const narrowed = narrowItem(item);
			return narrowed?.type === "function_call" ? narrowed : undefined;
		}),
	};
}

function narrowFailedResponse(raw: unknown): FailedResponse {
	const error = isRecord(raw) && isRecord(raw.error) ? raw.error : undefined;
	return { error: error ? { code: stringField(error, "code"), message: stringField(error, "message") } : undefined };
}

/**
 * The handled event behind one SSE payload, or undefined for a payload the decoder does not act on: a lifecycle event,
 * an output item of another kind (on the added event, any kind but a function call), an annotation that is no URL
 * citation, or a delta with no text. A typeless payload is LiteLLM's error envelope when its `error` is a record, the
 * rule chat/wire.ts applies to the same field.
 *   hand-rolled like chat/wire.ts -> the two wires read the same way
 */
export function parseResponsesEvent(raw: unknown): ResponsesEvent | undefined {
	if (!isRecord(raw)) {
		return undefined;
	}
	const type = raw.type;
	if (type === undefined && isRecord(raw.error)) {
		return { type: "error_envelope", error: raw.error };
	}
	switch (type) {
		case "response.output_item.added": {
			const item = narrowItem(raw.item);
			if (item?.type !== "function_call") {
				return undefined;
			}
			return { type, output_index: indexField(raw, "output_index"), item };
		}
		case "response.output_item.done": {
			const item = narrowItem(raw.item);
			return item === undefined ? undefined : { type, output_index: indexField(raw, "output_index"), item };
		}
		case "response.function_call_arguments.delta": {
			const delta = stringField(raw, "delta");
			if (delta === undefined) {
				return undefined;
			}
			return { type, delta, item_id: stringField(raw, "item_id"), output_index: indexField(raw, "output_index") };
		}
		case "response.function_call_arguments.done": {
			const args = stringField(raw, "arguments");
			if (args === undefined) {
				return undefined;
			}
			return {
				type,
				arguments: args,
				item_id: stringField(raw, "item_id"),
				output_index: indexField(raw, "output_index"),
			};
		}
		case "response.output_text.delta":
		case "response.refusal.delta": {
			const delta = stringField(raw, "delta");
			return delta === undefined ? undefined : { type, delta };
		}
		case "response.output_text.annotation.added": {
			const annotation = narrowUrlCitation(raw.annotation);
			return annotation === undefined ? undefined : { type, annotation };
		}
		case "response.reasoning_summary_text.delta":
		case "response.reasoning_text.delta": {
			const delta = stringField(raw, "delta");
			return delta === undefined ? undefined : { type, delta, item_id: stringField(raw, "item_id") };
		}
		case "response.completed":
		case "response.incomplete":
			return { type, response: narrowResponseFacts(raw.response) };
		case "response.failed":
			return { type, response: narrowFailedResponse(raw.response) };
		case "error":
			return {
				type,
				code: stringField(raw, "code"),
				message: stringField(raw, "message"),
				param: stringField(raw, "param"),
			};
		default:
			return undefined;
	}
}
