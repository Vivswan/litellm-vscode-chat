import { describe, test } from "bun:test";
import * as assert from "node:assert";
import type { ResponseStreamEvent } from "openai/resources/responses/responses";
import type { ResponsesEvent } from "../../../provider/transport/responses/wire";
import { parseResponsesEvent } from "../../../provider/transport/responses/wire";
import type { CommandContext } from "../../fakeStack/commands";
import { COMMAND_SIGIL, dispatchCommand, fallbackReply } from "../../fakeStack/commands";
import type { ResponsesState } from "../../fakeStack/responses";
import {
	chatRequestOf,
	createResponsesState,
	ENCRYPTED_REASONING_PREFIX,
	observeResponsesRequest,
	renderResponses,
	responsesScenario,
	responsesStats,
} from "../../fakeStack/responses";
import type { Scenario } from "../../scenarios";
import { BUILTIN_SCENARIOS, collapseChunks } from "../../scenarios";

/**
 * The fake's /v1/responses grammar is pinned from both sides without docker: every emitted event is typed as the
 * installed openai package's ResponseStreamEvent (an SDK rename fails the typecheck) and parses through the
 * extension's own parseResponsesEvent exactly where the decoder acts. Drifts this catches: a field the decoder reads
 * that the fake stopped sending, an event order the docker-responses-native leg would then misreport, a rendering
 * that disagrees with the chat route's own collapse of the same chunks, and the encrypted-reasoning round trip the
 * leg asserts through /_test/responses-stats.
 */

const scenarios = new Map<string, Scenario>(Object.entries(BUILTIN_SCENARIOS));

/** A chat chunk the way the registered custom scenarios spell one: a bare choice, no envelope. */
function chunk(delta: Record<string, unknown>, finishReason?: string): Record<string, unknown> {
	return { choices: [{ index: 0, delta, ...(finishReason === undefined ? {} : { finish_reason: finishReason }) }] };
}

function call(index: number, fields: Record<string, unknown>, args: string): Record<string, unknown> {
	return { index, ...fields, function: { ...(isNamed(fields) ? { name: fields.name } : {}), arguments: args } };
}

function isNamed(fields: Record<string, unknown>): fields is { name: string } {
	return typeof fields.name === "string";
}

// Hand-authored shapes the built-in library lacks: parallel calls whose argument deltas interleave across chunks (chat
// allows it), one call's argument deltas interleaved with text, a call the output limit cuts off before its arguments,
// a reasoning-only stream that aborts, a usage trailer in OpenAI's cache-write spelling, and a finish reason that
// names an inherited object property.
scenarios.set("interleaved-calls", {
	type: "sse",
	chunks: [
		chunk({ role: "assistant", tool_calls: [call(0, { id: "call_a", name: "get_weather" }, '{"x":')] }),
		chunk({ tool_calls: [call(1, { id: "call_b", name: "get_weather" }, '{"x":')] }),
		chunk({ tool_calls: [call(0, {}, "1}"), call(1, {}, "2}")] }),
		chunk({}, "tool_calls"),
	],
});
scenarios.set("call-around-text", {
	type: "sse",
	chunks: [
		chunk({
			role: "assistant",
			content: "text start",
			tool_calls: [call(0, { id: "call_x", name: "get_weather" }, '{"x":')],
		}),
		chunk({ content: " text end", tool_calls: [call(0, {}, "1}")] }),
		chunk({}, "tool_calls"),
	],
});
scenarios.set("call-cut-by-length", {
	type: "sse",
	chunks: [
		chunk({ role: "assistant", tool_calls: [call(0, { id: "call_cut", name: "get_weather" }, "")] }),
		chunk({}, "length"),
	],
});
scenarios.set("reasoning-then-drop", {
	type: "sse-abort",
	chunks: [chunk({ role: "assistant", reasoning_content: "Half a thought" })],
	tail: "no-done",
});
scenarios.set("usage-cache-write", {
	type: "sse",
	chunks: [
		chunk({ role: "assistant", content: "cached" }),
		chunk({}, "stop"),
		{
			choices: [],
			usage: {
				prompt_tokens: 30,
				completion_tokens: 2,
				total_tokens: 32,
				prompt_tokens_details: { cached_tokens: 9, cache_write_tokens: 7 },
			},
		},
	],
});
scenarios.set("finish-tostring", {
	type: "sse",
	chunks: [chunk({ role: "assistant", content: "done" }), chunk({}, "toString")],
});

const WEATHER_TOOL = {
	type: "function",
	name: "get_weather",
	description: "Get the weather",
	parameters: { type: "object", properties: { location: { type: "string" } } },
};

/** The create body the extension sends, around one user line. */
function responsesBody(text: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
	return {
		model: "fake-mini-native",
		input: [{ role: "user", content: [{ type: "input_text", text }] }],
		stream: true,
		max_output_tokens: 4096,
		store: false,
		include: ["reasoning.encrypted_content"],
		...extra,
	};
}

interface Played {
	state: ResponsesState;
	/** The chat scenario the dispatcher chose. */
	chat: Scenario;
	/** What playScenario is handed for it. */
	played: Scenario;
	events: readonly ResponseStreamEvent[];
	parsed: ReadonlyArray<ResponsesEvent | undefined>;
	response: Record<string, unknown>;
}

/** The fake's whole Responses path over one body: observe, dispatch, render, and the playback decision. */
function play(body: Record<string, unknown>, state = createResponsesState()): Played {
	const request = observeResponsesRequest(state, body);
	const context: CommandContext = { request: chatRequestOf(body), scenarios };
	const chat = (dispatchCommand(context) ?? fallbackReply(context)).scenario;
	const played = responsesScenario(chat, request, state);
	const chunks = chat.type === "error" || chat.type === "raw" ? [] : chat.chunks;
	const { events, response } = renderResponses(chunks, request);
	return {
		state,
		chat,
		played,
		events,
		parsed: events.map((event) => parseResponsesEvent(event)),
		response: response as unknown as Record<string, unknown>,
	};
}

function typesOf(events: readonly ResponseStreamEvent[]): string[] {
	return events.map((event) => event.type);
}

function deltasOf(parsed: ReadonlyArray<ResponsesEvent | undefined>, type: string): string {
	return parsed.flatMap((event) => (event?.type === type && "delta" in event ? [event.delta] : [])).join("");
}

function lastEvent(events: readonly ResponseStreamEvent[]): ResponseStreamEvent {
	const last = events[events.length - 1];
	assert.ok(last, "a rendering ends in an event");
	return last;
}

function reasoningDone(parsed: ReadonlyArray<ResponsesEvent | undefined>) {
	const done = parsed.find((event) => event?.type === "response.output_item.done" && event.item.type === "reasoning");
	assert.ok(done?.type === "response.output_item.done" && done.item.type === "reasoning", "a reasoning item closed");
	return done.item;
}

/** The frames are latin1 spellings of UTF-8 bytes; this reads them back as the wire text. */
function frameText(scenario: Scenario): string[] {
	assert.strictEqual(scenario.type, "raw");
	return (scenario as { frames: string[] }).frames.map((frame) => Buffer.from(frame, "latin1").toString("utf8"));
}

function chunkCount(scenario: Scenario): number {
	return (scenario as { chunks: unknown[] }).chunks.length;
}

describe("fakeStack responses: the event grammar per scenario kind", () => {
	test("a text reply streams one message item in OpenAI's order and the decoder reads the deltas back", () => {
		const { events, parsed } = play(responsesBody(`${COMMAND_SIGIL}echo:hello native world`));
		const types = typesOf(events);
		assert.deepStrictEqual(types.slice(0, 5), [
			"response.created",
			"response.in_progress",
			"response.output_item.added",
			"response.content_part.added",
			"response.output_text.delta",
		]);
		assert.deepStrictEqual(types.slice(-5), [
			"response.output_text.delta",
			"response.output_text.done",
			"response.content_part.done",
			"response.output_item.done",
			"response.completed",
		]);
		assert.strictEqual(deltasOf(parsed, "response.output_text.delta"), "hello native world");
		assert.ok(
			types.filter((type) => type === "response.output_text.delta").length > 1,
			"the command's own chunking survives as several deltas"
		);
		assert.deepStrictEqual(
			events.map((event) => event.sequence_number),
			events.map((_, index) => index),
			"sequence numbers count the events from zero"
		);
	});

	test("a tool call streams one function_call item the decoder tracks from added to done", () => {
		const { events, parsed } = play(
			responsesBody(`${COMMAND_SIGIL}tool:get_weather {"location":"Paris"}`, { tools: [WEATHER_TOOL] })
		);
		assert.deepStrictEqual(typesOf(events), [
			"response.created",
			"response.in_progress",
			"response.output_item.added",
			"response.function_call_arguments.delta",
			"response.function_call_arguments.done",
			"response.output_item.done",
			"response.completed",
		]);
		const added = parsed[2];
		assert.ok(added?.type === "response.output_item.added", "the decoder acts on the added function_call item");
		assert.deepStrictEqual(
			{ id: added.item.id, call_id: added.item.call_id, name: added.item.name, arguments: added.item.arguments },
			{ id: "fc_0", call_id: "call_fake_0", name: "get_weather", arguments: "" }
		);
		const done = parsed[5];
		assert.ok(done?.type === "response.output_item.done" && done.item.type === "function_call");
		assert.strictEqual(done.item.arguments, '{"location":"Paris"}');
		assert.strictEqual(done.item.call_id, "call_fake_0");
	});

	test("parallel calls whose argument deltas interleave across chunks stay two items, each with its whole arguments", () => {
		const { response, parsed } = play(responsesBody(`${COMMAND_SIGIL}play:interleaved-calls`));
		const output = response.output as Array<Record<string, unknown>>;
		assert.deepStrictEqual(
			output.map((item) => [item.type, item.call_id, item.arguments]),
			[
				["function_call", "call_a", '{"x":1}'],
				["function_call", "call_b", '{"x":2}'],
			]
		);
		const deltas = parsed.flatMap((event) =>
			event?.type === "response.function_call_arguments.delta" ? [[event.item_id, event.delta]] : []
		);
		assert.deepStrictEqual(deltas, [
			["fc_0", '{"x":'],
			["fc_1", '{"x":'],
			["fc_0", "1}"],
			["fc_1", "2}"],
		]);
	});

	test("one call's argument deltas interleaved with text stay one item under its chat index, whole arguments and all", () => {
		// The chat fold reads this as one call with {"x":1}; a renderer that closed the call when the text resumed would
		// hand the decoder two broken calls, {"x": and 1}, and the request would fail on a reply chat completes.
		const { response, parsed } = play(responsesBody(`${COMMAND_SIGIL}play:call-around-text`));
		const output = response.output as Array<Record<string, unknown>>;
		assert.deepStrictEqual(
			output.map((item) => [item.type, item.id, item.call_id ?? null, item.arguments ?? null]),
			[
				["message", "msg_0", null, null],
				["function_call", "fc_1", "call_x", '{"x":1}'],
				["message", "msg_2", null, null],
			]
		);
		const deltas = parsed.flatMap((event) =>
			event?.type === "response.function_call_arguments.delta" ? [[event.item_id, event.delta]] : []
		);
		assert.deepStrictEqual(deltas, [
			["fc_1", '{"x":'],
			["fc_1", "1}"],
		]);
		assert.strictEqual(deltasOf(parsed, "response.output_text.delta"), "text start text end");
	});

	test("a call the output limit cut off closes as incomplete, the status the decoder drops instead of running it with {}", () => {
		// processor.ts completeCall: an incomplete function_call item is counted for the output-limit error, never emitted;
		// a completed one with empty arguments runs as a no-argument call. The fake must say which one it rendered.
		const cut = play(responsesBody(`${COMMAND_SIGIL}play:call-cut-by-length`));
		const cutDone = cut.parsed.find((event) => event?.type === "response.output_item.done");
		assert.ok(cutDone?.type === "response.output_item.done" && cutDone.item.type === "function_call");
		assert.deepStrictEqual(
			{ status: cutDone.item.status, arguments: cutDone.item.arguments },
			{ status: "incomplete", arguments: "" }
		);
		const incomplete = cut.parsed[cut.parsed.length - 1];
		assert.ok(incomplete?.type === "response.incomplete");
		assert.deepStrictEqual(incomplete.response.incomplete_details, { reason: "max_output_tokens" });

		const completed = play(responsesBody(`${COMMAND_SIGIL}play:tool-call-empty-args`));
		const completedDone = completed.parsed.find((event) => event?.type === "response.output_item.done");
		assert.ok(completedDone?.type === "response.output_item.done" && completedDone.item.type === "function_call");
		assert.strictEqual(completedDone.item.status, "completed");
	});

	test("the second tool turn arrives as function_call and function_call_output items and still summarizes", () => {
		const command = `${COMMAND_SIGIL}tool:get_weather {"location":"Paris"}`;
		const { parsed } = play(
			responsesBody(command, {
				input: [
					{ role: "user", content: command },
					{ type: "function_call", call_id: "call_fake_0", name: "get_weather", arguments: '{"location":"Paris"}' },
					{ type: "function_call_output", call_id: "call_fake_0", output: "sunny in Paris" },
				],
				tools: [WEATHER_TOOL],
			})
		);
		assert.strictEqual(deltasOf(parsed, "response.output_text.delta"), "tool get_weather returned: sunny in Paris");
	});

	test("a reasoning reply streams a reasoning item ahead of the message item", () => {
		const { events, parsed } = play(responsesBody(`${COMMAND_SIGIL}think:2`));
		assert.deepStrictEqual(typesOf(events).slice(0, 10), [
			"response.created",
			"response.in_progress",
			"response.output_item.added",
			"response.reasoning_summary_part.added",
			"response.reasoning_summary_text.delta",
			"response.reasoning_summary_text.delta",
			"response.reasoning_summary_text.done",
			"response.reasoning_summary_part.done",
			"response.output_item.done",
			"response.output_item.added",
		]);
		assert.strictEqual(
			deltasOf(parsed, "response.reasoning_summary_text.delta"),
			"Thinking step 1 of 2. Thinking step 2 of 2. "
		);
		assert.strictEqual(deltasOf(parsed, "response.output_text.delta"), "Finished thinking in 2 steps.");
		const done = reasoningDone(parsed);
		assert.strictEqual(done.id, "rs_0");
		assert.deepStrictEqual(done.summary, [{ text: "Thinking step 1 of 2. Thinking step 2 of 2. " }]);
	});

	test("a usage trailer lands on response.completed under the Responses names, cache counts from either spelling", () => {
		const detailed = play(responsesBody(`${COMMAND_SIGIL}play:usage-token-details`));
		const completed = detailed.parsed[detailed.parsed.length - 1];
		assert.ok(completed?.type === "response.completed");
		assert.deepStrictEqual(completed.response.usage, {
			input_tokens: 120,
			output_tokens: 80,
			total_tokens: 200,
			input_tokens_details: { cached_tokens: 90 },
			output_tokens_details: { reasoning_tokens: 40 },
		});

		const cacheDetails = (played: Played): unknown =>
			(played.response.usage as { input_tokens_details: unknown }).input_tokens_details;
		assert.deepStrictEqual(cacheDetails(play(responsesBody(`${COMMAND_SIGIL}play:usage-cache-write`))), {
			cached_tokens: 9,
			cache_write_tokens: 7,
		});
		assert.deepStrictEqual(cacheDetails(play(responsesBody(`${COMMAND_SIGIL}play:usage-with-cache-tokens`))), {
			cached_tokens: 50,
			cache_write_tokens: 150,
		});
	});

	test("without a usage trailer response.completed carries no usage", () => {
		const { parsed } = play(responsesBody(`${COMMAND_SIGIL}play:text-only`));
		const completed = parsed[parsed.length - 1];
		assert.ok(completed?.type === "response.completed");
		assert.strictEqual(completed.response.usage, undefined);
	});

	test("finish_reason length closes the open message incomplete and ends in response.incomplete naming max_output_tokens; an unknown reason completes", () => {
		const { events, parsed } = play(responsesBody(`${COMMAND_SIGIL}play:finish-length`));
		assert.strictEqual(lastEvent(events).type, "response.incomplete");
		const incomplete = parsed[parsed.length - 1];
		assert.ok(incomplete?.type === "response.incomplete");
		assert.deepStrictEqual(incomplete.response.incomplete_details, { reason: "max_output_tokens" });
		const messageDone = events.find((event) => event.type === "response.output_item.done");
		assert.ok(messageDone?.type === "response.output_item.done" && messageDone.item.type === "message");
		assert.strictEqual(messageDone.item.status, "incomplete");

		const inherited = play(responsesBody(`${COMMAND_SIGIL}play:finish-tostring`));
		assert.strictEqual(lastEvent(inherited.events).type, "response.completed");
	});

	test("a refusal streams as a refusal content part", () => {
		const { events, parsed } = play(responsesBody(`${COMMAND_SIGIL}play:refusal`));
		assert.ok(typesOf(events).includes("response.refusal.delta"));
		assert.strictEqual(deltasOf(parsed, "response.refusal.delta"), "I cannot help with that request.");
	});

	test("every built-in stream scenario renders the text, refusal, and tool calls the chat route's collapse yields", () => {
		// collapseChunks is the chat route's independent fold of the same chunks; the two routes must agree on what a
		// scenario says, or a docker leg would pass on one route and fail on the other. The collapse reads string
		// content only, so the two scenarios whose text rides content parts have no chat oracle here.
		const partContentScenarios = new Set(["structured-content", "structured-content-mixed"]);
		for (const [name, scenario] of Object.entries(BUILTIN_SCENARIOS)) {
			if (scenario.type === "error" || scenario.type === "raw" || partContentScenarios.has(name)) {
				continue;
			}
			const { response } = play(responsesBody(`${COMMAND_SIGIL}play:${name}`));
			const message = (collapseChunks(scenario.chunks).choices as Array<{ message: Record<string, unknown> }>)[0]
				?.message as {
				content: string;
				refusal?: string;
				tool_calls?: Array<{ id: string; type: string; function: { name: string; arguments: string } }>;
			};
			const output = response.output as Array<Record<string, unknown>>;
			assert.strictEqual(response.output_text, message.content, `${name}: the message text`);
			const refusals = output
				.filter((item) => item.type === "message")
				.flatMap((item) => item.content as Array<{ type: string; refusal?: string }>)
				.flatMap((part) => (part.type === "refusal" ? [part.refusal] : []));
			assert.strictEqual(refusals.join(""), message.refusal ?? "", `${name}: the refusal`);
			assert.deepStrictEqual(
				output
					.filter((item) => item.type === "function_call")
					.map((item) => ({
						id: item.call_id,
						type: "function",
						function: { name: item.name, arguments: item.arguments },
					})),
				message.tool_calls ?? [],
				`${name}: the tool calls`
			);
		}
	});
});

describe("fakeStack responses: the encrypted-reasoning round trip", () => {
	test("store: false alone returns the reasoning item with the fake's stamp, OpenAI's stateless default", () => {
		const { parsed, state } = play(responsesBody(`${COMMAND_SIGIL}think:1`, { include: [] }));
		assert.ok(reasoningDone(parsed).encrypted_content?.startsWith(ENCRYPTED_REASONING_PREFIX), "the stamp's prefix");
		assert.strictEqual(state.encryptedReasoningIssued, 1);
	});

	test("the legacy include still asks for it on a stored request", () => {
		const { parsed, state } = play(responsesBody(`${COMMAND_SIGIL}think:1`, { store: true }));
		assert.ok(reasoningDone(parsed).encrypted_content?.startsWith(ENCRYPTED_REASONING_PREFIX), "the stamp's prefix");
		assert.strictEqual(state.encryptedReasoningIssued, 1);
	});

	test("a stored request without the include gets no encrypted_content and nothing is counted as issued", () => {
		const { parsed, state } = play(responsesBody(`${COMMAND_SIGIL}think:1`, { store: true, include: [] }));
		assert.strictEqual(reasoningDone(parsed).encrypted_content, undefined);
		assert.strictEqual(state.encryptedReasoningIssued, 0);
	});

	test("a stamp an abort withholds is never issued, so replaying it counts as foreign", () => {
		const state = createResponsesState();
		const dropped = play(responsesBody(`${COMMAND_SIGIL}play:reasoning-then-drop`), state);
		assert.ok(!frameText(dropped.played).join("").includes("encrypted_content"), "nothing stamped went out");
		const stamp = reasoningDone(dropped.parsed).encrypted_content;
		assert.ok(stamp, "the rendering would have stamped the item the abort withheld");

		play(
			responsesBody(`${COMMAND_SIGIL}echo:next`, {
				input: [
					{ type: "reasoning", id: "rs_0", summary: [], encrypted_content: stamp },
					{ role: "user", content: "x" },
				],
			}),
			state
		);
		assert.deepStrictEqual(responsesStats(state), {
			requests: 2,
			encryptedReasoningIssued: 0,
			encryptedReasoningReplayed: 0,
			encryptedReasoningForeign: 1,
		});
	});

	test("only a stamp the fake sent counts as a replay; a corrupted or foreign one counts as foreign", () => {
		const state = createResponsesState();
		const first = play(responsesBody(`${COMMAND_SIGIL}think:1`), state);
		const stamp = reasoningDone(first.parsed).encrypted_content;
		assert.ok(stamp);

		play(
			responsesBody(`${COMMAND_SIGIL}echo:next`, {
				input: [
					{ role: "user", content: `${COMMAND_SIGIL}think:1` },
					{ type: "reasoning", id: "rs_0", summary: [], encrypted_content: stamp },
					{ type: "reasoning", id: "rs_0", summary: [], encrypted_content: `${ENCRYPTED_REASONING_PREFIX}garbled` },
					{ role: "assistant", content: "Finished thinking in 1 steps." },
					{ type: "reasoning", id: "rs_x", summary: [], encrypted_content: "gAAAA-from-another-server" },
					{ role: "user", content: `${COMMAND_SIGIL}echo:next` },
				],
			}),
			state
		);
		assert.deepStrictEqual(responsesStats(state), {
			requests: 2,
			encryptedReasoningIssued: 1,
			encryptedReasoningReplayed: 1,
			encryptedReasoningForeign: 2,
		});
	});
});

describe("fakeStack responses: what playScenario is handed", () => {
	test("a streaming reply is verbatim SSE frames, one per chat chunk, each event an event line and a data line, no [DONE]", () => {
		const { played, chat } = play(responsesBody(`${COMMAND_SIGIL}echo:café`));
		assert.strictEqual(played.type, "raw");
		assert.strictEqual((played as { headers: Record<string, string> }).headers["Content-Type"], "text/event-stream");
		const frames = frameText(played);
		assert.strictEqual(frames.length, chunkCount(chat), "one frame per chat chunk keeps a paced scenario's pacing");
		assert.match(frames[0] ?? "", /^event: response\.created\ndata: \{.*\}\n\nevent: response\.in_progress\n/s);
		assert.match(frames[frames.length - 1] ?? "", /event: response\.completed\ndata: \{.*\}\n\n$/s);
		assert.ok(frames.every((frame) => !frame.includes("[DONE]")));
		const deltas = frames
			.join("")
			.split("\n\n")
			.filter((frame) => frame.startsWith("event: response.output_text.delta\n"))
			.map((frame) => (JSON.parse(frame.split("\ndata: ")[1] ?? "") as { delta: string }).delta);
		assert.strictEqual(deltas.join(""), "café", "non-latin1 text survives the frame encoding");
	});

	test("a non-streaming request gets the complete response object as JSON", () => {
		const { played } = play(responsesBody(`${COMMAND_SIGIL}echo:plain`, { stream: false }));
		assert.strictEqual(played.type, "raw");
		assert.strictEqual((played as { headers: Record<string, string> }).headers["Content-Type"], "application/json");
		const [body] = frameText(played);
		const response = JSON.parse(body ?? "") as {
			object: string;
			status: string;
			output: Array<{ type: string; content: Array<{ text: string }> }>;
		};
		assert.strictEqual(response.object, "response");
		assert.strictEqual(response.status, "completed");
		assert.strictEqual(response.output[0]?.content[0]?.text, "plain");
	});

	test("an abort plays the chunks' frames under its tail and never closes the item or the response", () => {
		const { played, chat } = play(responsesBody(`${COMMAND_SIGIL}abort:3`));
		assert.strictEqual(played.type, "raw");
		assert.strictEqual((played as { tail: string }).tail, "destroy");
		const frames = frameText(played);
		assert.strictEqual(frames.length, chunkCount(chat));
		const joined = frames.join("");
		assert.ok(joined.includes("event: response.output_text.delta\n"), "the text streamed before the drop");
		assert.ok(!/event: response\.(output_item\.done|completed)\n/.test(joined), "nothing closes");
	});

	test("a paced stream keeps the chat pacing: the chunk delay per frame, one frame per chunk, each delta in its own", () => {
		const { played, chat } = play(responsesBody(`${COMMAND_SIGIL}stream:3:50`));
		assert.strictEqual(played.type, "raw");
		assert.strictEqual((played as { frameDelayMs?: number }).frameDelayMs, 50);
		const frames = frameText(played);
		assert.strictEqual(frames.length, chunkCount(chat));
		const deltaFrames = frames.map((frame) => frame.split("event: response.output_text.delta\n").length - 1);
		assert.deepStrictEqual(deltaFrames, [1, 1, 1, 0], "three text chunks, then the stop chunk's frame");
	});

	test("an %error answers with its HTTP status on this route too, never a response.failed event", () => {
		const { played } = play(responsesBody(`${COMMAND_SIGIL}error:429`));
		assert.strictEqual(played.type, "error");
		assert.strictEqual((played as { statusCode: number }).statusCode, 429);
	});
});
