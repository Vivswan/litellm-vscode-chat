import { describe, expect, test } from "bun:test";
import type { ResponsesEvent } from "../../../../../provider/transport/responses/wire";
import { parseResponsesEvent } from "../../../../../provider/transport/responses/wire";

interface NarrowCase {
	shape: string;
	raw: unknown;
	event: ResponsesEvent | undefined;
}

describe("provider/transport/responses parseResponsesEvent", () => {
	// Each row pins a leniency rule the wire relies on: which fields may be missing, which value shapes a proxy may
	// substitute, and which payloads the decoder never acts on. A stricter narrowing would drop real events silently.
	test.each<NarrowCase>([
		{
			shape: "an event type outside the handled table is not handled",
			raw: { type: "response.queued", sequence_number: 1 },
			event: undefined,
		},
		{ shape: "a non-string type is not handled", raw: { type: 7 }, event: undefined },
		{
			shape: "a text delta needs only its delta",
			raw: { type: "response.output_text.delta", delta: "hi" },
			event: { type: "response.output_text.delta", delta: "hi" },
		},
		{
			shape: "a text delta without text is nothing to decode",
			raw: { type: "response.output_text.delta", item_id: "msg_1" },
			event: undefined,
		},
		{
			shape: "a refusal delta needs only its delta",
			raw: { type: "response.refusal.delta", delta: "no" },
			event: { type: "response.refusal.delta", delta: "no" },
		},
		{
			shape: "an arguments delta tolerates a missing item_id and a numeric-string output_index",
			raw: { type: "response.function_call_arguments.delta", delta: "{", output_index: "2" },
			event: { type: "response.function_call_arguments.delta", delta: "{", item_id: undefined, output_index: 2 },
		},
		{
			shape: "an arguments done event needs only its arguments",
			raw: { type: "response.function_call_arguments.done", arguments: "{}" },
			event: {
				type: "response.function_call_arguments.done",
				arguments: "{}",
				item_id: undefined,
				output_index: undefined,
			},
		},
		{
			shape: "a function_call item tolerates a missing id and arguments",
			raw: {
				type: "response.output_item.added",
				output_index: 1,
				item: { type: "function_call", call_id: "call_1", name: "lookup" },
			},
			event: {
				type: "response.output_item.added",
				output_index: 1,
				item: {
					type: "function_call",
					id: undefined,
					call_id: "call_1",
					name: "lookup",
					arguments: undefined,
					status: undefined,
				},
			},
		},
		{
			shape: "a reasoning item tolerates a missing summary and encrypted_content",
			raw: { type: "response.output_item.done", output_index: 0, item: { type: "reasoning", id: "rs_1" } },
			event: {
				type: "response.output_item.done",
				output_index: 0,
				item: { type: "reasoning", id: "rs_1", encrypted_content: undefined, summary: [] },
			},
		},
		{
			shape: "a reasoning summary keeps only the entries' text",
			raw: {
				type: "response.output_item.done",
				output_index: 0,
				item: {
					type: "reasoning",
					id: "rs_1",
					summary: [{ type: "summary_text", text: "a" }, "junk", { type: "summary_text" }],
					encrypted_content: "enc",
				},
			},
			event: {
				type: "response.output_item.done",
				output_index: 0,
				item: {
					type: "reasoning",
					id: "rs_1",
					encrypted_content: "enc",
					summary: [{ text: "a" }, { text: undefined }],
				},
			},
		},
		{
			shape: "an image_generation_call item keeps its result and format",
			raw: {
				type: "response.output_item.done",
				output_index: 2,
				item: { type: "image_generation_call", id: "ig_1", status: "completed", result: "AAAA", output_format: "png" },
			},
			event: {
				type: "response.output_item.done",
				output_index: 2,
				item: { type: "image_generation_call", result: "AAAA", output_format: "png" },
			},
		},
		{
			shape: "an image_generation_call item without a format reads as png, the tool's documented default",
			raw: {
				type: "response.output_item.done",
				output_index: 2,
				item: { type: "image_generation_call", id: "ig_1", result: "AAAA" },
			},
			event: {
				type: "response.output_item.done",
				output_index: 2,
				item: { type: "image_generation_call", result: "AAAA", output_format: "png" },
			},
		},
		{
			shape: "an image_generation_call item with a non-string format keeps it unusable, never defaulted",
			raw: {
				type: "response.output_item.done",
				output_index: 2,
				item: { type: "image_generation_call", id: "ig_1", result: "AAAA", output_format: 1 },
			},
			event: {
				type: "response.output_item.done",
				output_index: 2,
				item: { type: "image_generation_call", result: "AAAA", output_format: "" },
			},
		},
		{
			shape: "a done event for an output item of another kind is not handled",
			raw: { type: "response.output_item.done", output_index: 0, item: { type: "message", id: "msg_1" } },
			event: undefined,
		},
		{
			shape: "an added event for any item but a function call is not handled",
			raw: {
				type: "response.output_item.added",
				output_index: 0,
				item: { type: "reasoning", id: "rs_1", summary: [] },
			},
			event: undefined,
		},
		{
			shape: "an output item event without an item is not handled",
			raw: { type: "response.output_item.done", output_index: 0 },
			event: undefined,
		},
		{
			shape: "a url_citation annotation tolerates a missing title",
			raw: {
				type: "response.output_text.annotation.added",
				annotation: { type: "url_citation", url: "https://example.com/doc" },
			},
			event: {
				type: "response.output_text.annotation.added",
				annotation: { type: "url_citation", url: "https://example.com/doc", title: undefined },
			},
		},
		{
			shape: "an annotation of another kind is not handled",
			raw: {
				type: "response.output_text.annotation.added",
				annotation: { type: "file_citation", file_id: "file_1", index: 0 },
			},
			event: undefined,
		},
		{
			shape: "a reasoning summary delta tolerates a missing item_id",
			raw: { type: "response.reasoning_summary_text.delta", delta: "why" },
			event: { type: "response.reasoning_summary_text.delta", delta: "why", item_id: undefined },
		},
		{
			shape: "a reasoning text delta keeps its item_id",
			raw: { type: "response.reasoning_text.delta", delta: "why", item_id: "rs_1" },
			event: { type: "response.reasoning_text.delta", delta: "why", item_id: "rs_1" },
		},
		{
			shape: "a completed event with no response object still narrows",
			raw: { type: "response.completed" },
			event: { type: "response.completed", response: { usage: undefined, incomplete_details: undefined, output: [] } },
		},
		{
			shape: "a completed event keeps the usage counts and both detail groups",
			raw: {
				type: "response.completed",
				response: {
					usage: {
						input_tokens: 10,
						output_tokens: 5,
						total_tokens: 15,
						input_tokens_details: { cached_tokens: 4 },
						output_tokens_details: { reasoning_tokens: 2 },
					},
				},
			},
			event: {
				type: "response.completed",
				response: {
					usage: {
						input_tokens: 10,
						output_tokens: 5,
						total_tokens: 15,
						input_tokens_details: { cached_tokens: 4 },
						output_tokens_details: { reasoning_tokens: 2 },
					},
					incomplete_details: undefined,
					output: [],
				},
			},
		},
		{
			shape: "an incomplete event keeps the reason and tolerates missing usage details",
			raw: {
				type: "response.incomplete",
				response: {
					incomplete_details: { reason: "max_output_tokens" },
					usage: { input_tokens: 1, output_tokens: 2, total_tokens: 3 },
				},
			},
			event: {
				type: "response.incomplete",
				response: {
					usage: {
						input_tokens: 1,
						output_tokens: 2,
						total_tokens: 3,
						input_tokens_details: undefined,
						output_tokens_details: undefined,
					},
					incomplete_details: { reason: "max_output_tokens" },
					output: [],
				},
			},
		},
		{
			shape: "a failed event keeps the error's code and message",
			raw: { type: "response.failed", response: { error: { code: "server_error", message: "boom" } } },
			event: { type: "response.failed", response: { error: { code: "server_error", message: "boom" } } },
		},
		{
			shape: "a failed event without an error object still narrows",
			raw: { type: "response.failed", response: { error: null } },
			event: { type: "response.failed", response: { error: undefined } },
		},
		{
			shape: "an error event reads a null code and param as absent",
			raw: { type: "error", code: null, message: "bad", param: null, sequence_number: 3 },
			event: { type: "error", code: undefined, message: "bad", param: undefined },
		},
	])("$shape", ({ raw, event }) => {
		expect(parseResponsesEvent(raw)).toEqual(event);
	});

	test.each([null, undefined, "text", 7, true, ["response.completed"]])(
		"a payload that is no object is not handled: %p",
		(raw) => {
			expect(parseResponsesEvent(raw)).toBeUndefined();
		}
	);
});
