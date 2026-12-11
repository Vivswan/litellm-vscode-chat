import { afterAll, afterEach, beforeAll, describe, test } from "bun:test";
import * as assert from "node:assert";
import { once } from "node:events";
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import { setTimeout as sleep } from "node:timers/promises";
import type * as vscode from "vscode";
import type { ResponsesEvent } from "../../../provider/transport/responses/wire";
import { parseResponsesEvent } from "../../../provider/transport/responses/wire";
import { sseFrames } from "../../../provider/transport/streaming/sse";
import type { CommandContext } from "../../fakeStack/commands";
import { COMMAND_SIGIL, dispatchCommand, fallbackReply } from "../../fakeStack/commands";
import type { ReasoningStamp, ResponsesRendering, ResponsesReply, ResponsesState } from "../../fakeStack/responses";
import {
	chatRequestOf,
	createResponsesState,
	ENCRYPTED_REASONING_PREFIX,
	observeResponsesRequest,
	playResponses,
	renderResponses,
	responsesReply,
	responsesStats,
} from "../../fakeStack/responses";
import type { Scenario } from "../../scenarios";
import { BUILTIN_SCENARIOS, collapseChunks } from "../../scenarios";

/**
 * The fake's /v1/responses route is pinned from both sides without docker. Every reply travels over a loopback
 * node:http socket, as the fake server plays it, and the tests read the bytes back through the extension's own SSE
 * framing and event parser, exactly where the decoder acts; the rendering behind the bytes is typed against the
 * installed openai package (an SDK rename fails the typecheck). Drifts this catches: a field the decoder reads that the
 * fake stopped sending, an event order the docker-responses-native leg would then misreport, a rendering that disagrees
 * with the chat route's own collapse of the same chunks, and the encrypted-reasoning round trip the leg asserts through
 * /_test/responses-stats, stamps counted as they go out on the socket.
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

/** Frames of the paced scenarios go out this far apart: long enough for a peer to hang up between two of them. */
const PACE_MS = 150;

/** A paced stream whose stamped reasoning item closes in the third frame; `first` is the opening text. */
function pacedStampAfterText(first: string): Scenario {
	return {
		type: "sse-abort",
		tail: "no-done",
		delayMs: PACE_MS,
		chunks: [
			chunk({ role: "assistant", content: first }),
			chunk({ reasoning_content: "later thought" }),
			chunk({ content: "last" }),
		],
	};
}

/** A text reply whose usage trailer carries `cache` beside fixed prompt, completion, and total counts. */
function cachedReply(cache: Record<string, unknown>): Scenario {
	return {
		type: "sse",
		chunks: [
			chunk({ role: "assistant", content: "cached" }),
			chunk({}, "stop"),
			{ choices: [], usage: { prompt_tokens: 30, completion_tokens: 2, total_tokens: 32, ...cache } },
		],
	};
}

// Hand-authored shapes the built-in library lacks: parallel calls whose argument deltas interleave across chunks (chat
// allows it), one call's argument deltas interleaved with text, a call the output limit cuts off before its arguments,
// a reasoning-only stream that aborts, a paced stream whose stamped reasoning item closes two frames in, usage trailers
// whose cache-write count rides each nested spelling alone or a non-finite nested count beside a root one, and a finish
// reason that names an inherited object property.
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
scenarios.set("paced-stamp-after-text", pacedStampAfterText("first"));
scenarios.set("usage-cache-write", cachedReply({ prompt_tokens_details: { cached_tokens: 9, cache_write_tokens: 7 } }));
scenarios.set(
	"usage-cache-creation-nested",
	cachedReply({ prompt_tokens_details: { cached_tokens: 9, cache_creation_input_tokens: 7 } })
);
// A server literal like 1e999 parses to Infinity, which serializes as null; the root count stands in for it.
scenarios.set(
	"usage-cache-creation-nonfinite",
	cachedReply({
		cache_creation_input_tokens: 7,
		prompt_tokens_details: { cached_tokens: 9, cache_creation_input_tokens: Number.POSITIVE_INFINITY },
	})
);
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

/** The socket a reply plays to: live, or destroyed before playback so the reply plays against a dead response. */
type SocketFate = "live" | "destroyed";

interface Serving {
	reply: ResponsesReply;
	state: ResponsesState;
	socket: SocketFate;
}

/** The fake's side of one served request: its response, and the moment its socket closed, however it closed. */
interface Served {
	res: http.ServerResponse;
	closed: Promise<void>;
}

/** What the next request to the loopback server gets; a test sets it right before it fetches. */
let serving: Serving | undefined;

/** The requests served so far, newest last, so a test can watch the fake's own view of a socket's death. */
const served: Served[] = [];

/** One loopback server for the file: the replies travel over a real socket, so a hang-up is a real one. */
const server = http.createServer((_req, res) => {
	assert.ok(serving, "a test set what to serve");
	served.push({ res, closed: once(res, "close").then(() => undefined) });
	if (serving.socket === "destroyed") {
		res.destroy();
	}
	playResponses(res, serving.reply, serving.state);
});
let baseUrl = "";

beforeAll(async () => {
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1/responses`;
});

afterAll(async () => {
	server.closeAllConnections();
	await new Promise<void>((resolve) => server.close(() => resolve()));
});

afterEach(() => {
	serving = undefined;
	served.length = 0;
});

interface Prepared {
	state: ResponsesState;
	/** The chat scenario the dispatcher chose. */
	chat: Scenario;
	/** What the route answers with. */
	reply: ResponsesReply;
	/** The rendering behind the reply, typed against the SDK; an abort never sends its tail. */
	rendering: ResponsesRendering;
}

interface Opened extends Prepared {
	/** The peer's side of the socket, body unread. */
	response: Response;
}

/** The fake's Responses path over one body up to the socket (observe, dispatch, render), set to play on the next request. */
function prepare(body: Record<string, unknown>, state: ResponsesState, socket: SocketFate = "live"): Prepared {
	const request = observeResponsesRequest(state, body);
	const context: CommandContext = { request: chatRequestOf(body), scenarios };
	const chat = (dispatchCommand(context) ?? fallbackReply(context)).scenario;
	const reply = responsesReply(chat, request);
	const chunks = chat.type === "error" || chat.type === "raw" ? [] : chat.chunks;
	const rendering = renderResponses(chunks, request);
	serving = { reply, state, socket };
	return { state, chat, reply, rendering };
}

/** The whole path to the peer: prepared, then fetched over the loopback socket. */
async function open(body: Record<string, unknown>, state: ResponsesState): Promise<Opened> {
	const prepared = prepare(body, state);
	// Bun's own fetch: the preload's happy-dom window swaps the global one for a same-origin-checking fetch.
	const response = await Bun.fetch(baseUrl);
	return { ...prepared, response };
}

function expectBody(response: Response): ReadableStream<Uint8Array> {
	assert.ok(response.body, "the reply has a body");
	return response.body;
}

interface DroppedBody {
	/** What arrived before the drop. */
	text: string;
	/** The peer's read failed instead of ending: the fake destroyed the socket mid-body. */
	dropped: boolean;
}

/** Reads a body the fake may drop mid-stream to its end: what arrived, and whether the read ended or failed. */
async function readRest(reader: ReadableStreamDefaultReader<Uint8Array>): Promise<DroppedBody> {
	const chunks: Uint8Array[] = [];
	let dropped = false;
	try {
		for (;;) {
			const { done, value } = await reader.read();
			if (done) {
				break;
			}
			chunks.push(value);
		}
	} catch {
		dropped = true;
	}
	return { text: Buffer.concat(chunks).toString("utf8"), dropped };
}

function bodyUntilDrop(response: Response): Promise<DroppedBody> {
	return readRest(expectBody(response).getReader());
}

interface Played extends Opened {
	/** The body as the peer read it. */
	body: string;
	/** The body's SSE payloads: the chunks the Fetch body delivered, through the extension's framing, each parsed by its parser. */
	payloads: Record<string, unknown>[];
	parsed: ReadonlyArray<ResponsesEvent | undefined>;
}

const NEVER_CANCELLED = {
	isCancellationRequested: false,
	onCancellationRequested: () => ({ dispose() {} }),
} as vscode.CancellationToken;

/** The body's data payloads through the extension's own SSE framing, chunked as the Fetch body delivered them, each parsed as JSON. */
async function payloadsOf(body: ReadableStream<Uint8Array>): Promise<Record<string, unknown>[]> {
	const payloads: Record<string, unknown>[] = [];
	for await (const frame of sseFrames(body, NEVER_CANCELLED)) {
		assert.strictEqual(frame.kind, "data", "no [DONE] on this route");
		payloads.push(JSON.parse((frame as { payload: string }).payload) as Record<string, unknown>);
	}
	return payloads;
}

/** The whole path, the body read to its clean end; a stream is teed, one branch the text, the other the framing's. */
async function play(body: Record<string, unknown>, state = createResponsesState()): Promise<Played> {
	const opened = await open(body, state);
	if (opened.reply.type !== "stream") {
		return { ...opened, body: await opened.response.text(), payloads: [], parsed: [] };
	}
	const [textBranch, frameBranch] = expectBody(opened.response).tee();
	// Bun's own reader: the global Response is happy-dom's under the preload.
	const [text, payloads] = await Promise.all([Bun.readableStreamToText(textBranch), payloadsOf(frameBranch)]);
	return { ...opened, body: text, payloads, parsed: payloads.map((payload) => parseResponsesEvent(payload)) };
}

function typesOf(events: ReadonlyArray<{ type: string }>): string[] {
	return events.map((event) => event.type);
}

function deltasOf(parsed: ReadonlyArray<ResponsesEvent | undefined>, type: string): string {
	return parsed.flatMap((event) => (event?.type === type && "delta" in event ? [event.delta] : [])).join("");
}

/** The function_call items the wire closed, in order, as the decoder reads them. */
function callsDone(parsed: ReadonlyArray<ResponsesEvent | undefined>) {
	return parsed.flatMap((event) =>
		event?.type === "response.output_item.done" && event.item.type === "function_call" ? [event.item] : []
	);
}

/** The argument deltas the wire carried, each with the item id it named. */
function argumentDeltas(parsed: ReadonlyArray<ResponsesEvent | undefined>): Array<[string | undefined, string]> {
	return parsed.flatMap((event) =>
		event?.type === "response.function_call_arguments.delta"
			? [[event.item_id, event.delta] as [string | undefined, string]]
			: []
	);
}

function reasoningDone(parsed: ReadonlyArray<ResponsesEvent | undefined>) {
	const done = parsed.find((event) => event?.type === "response.output_item.done" && event.item.type === "reasoning");
	assert.ok(done?.type === "response.output_item.done" && done.item.type === "reasoning", "a reasoning item closed");
	return done.item;
}

/** The final Response object a stream carried, as the peer read it. */
function finalResponse(payloads: Record<string, unknown>[]): Record<string, unknown> {
	const final = payloads[payloads.length - 1];
	assert.ok(final?.type === "response.completed" || final?.type === "response.incomplete", "the stream closed");
	return final.response as Record<string, unknown>;
}

/** The stamp a rendering minted, as the extension replays it: the item id with its encrypted_content. */
function stampOf(rendering: ResponsesRendering): ReasoningStamp {
	const stamps = rendering.response.output.flatMap((item) =>
		item.type === "reasoning" && typeof item.encrypted_content === "string"
			? [{ id: item.id, encrypted_content: item.encrypted_content }]
			: []
	);
	assert.strictEqual(stamps.length, 1, "one stamped reasoning item");
	return stamps[0] as ReasoningStamp;
}

/** The input item that hands a stamp back, as shared/conversion/messages.ts renders a replayed thinking part. */
function replayItem(stamp: ReasoningStamp): Record<string, unknown> {
	return { type: "reasoning", summary: [], ...stamp };
}

/** The stamp the rendering of a body on a fresh fake would mint, no socket involved. */
function stampIfRendered(body: Record<string, unknown>): ReasoningStamp {
	const state = createResponsesState();
	const request = observeResponsesRequest(state, body);
	const context: CommandContext = { request: chatRequestOf(body), scenarios };
	const chat = (dispatchCommand(context) ?? fallbackReply(context)).scenario;
	assert.ok(chat.type !== "error" && chat.type !== "raw");
	return stampOf(renderResponses(chat.chunks, request));
}

function streamScenario(reply: ResponsesReply): Extract<Scenario, { type: "raw" }> {
	assert.strictEqual(reply.type, "stream");
	return (reply as Extract<ResponsesReply, { type: "stream" }>).scenario;
}

/** The frames are latin1 spellings of UTF-8 bytes; this reads them back as the wire text. */
function frameText(reply: ResponsesReply): string[] {
	return streamScenario(reply).frames.map((frame) => Buffer.from(frame, "latin1").toString("utf8"));
}

function chunkCount(scenario: Scenario): number {
	return (scenario as { chunks: unknown[] }).chunks.length;
}

function lastServed(): Served {
	const last = served[served.length - 1];
	assert.ok(last, "the server answered a request");
	return last;
}

/**
 * Reads the first frame of a paced stream, then hangs up (cancelling the body closes the connection) and waits for
 * the fake's socket to close; runPaced then writes nothing more. Returns the first frame's text.
 */
async function readFirstFrameThenHangUp(opened: Opened): Promise<string> {
	const reader = expectBody(opened.response).getReader();
	const first = await reader.read();
	assert.ok(first.value, "the first frame arrived");
	await reader.cancel();
	await lastServed().closed;
	return new TextDecoder().decode(first.value);
}

describe("fakeStack responses: the event grammar per scenario kind", () => {
	test("a text reply streams one message item in OpenAI's order and the decoder reads the deltas back", async () => {
		const { payloads, parsed, rendering } = await play(responsesBody(`${COMMAND_SIGIL}echo:hello native world`));
		const types = typesOf(payloads as Array<{ type: string }>);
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
		assert.deepStrictEqual(types, typesOf(rendering.events), "the wire carries the rendering's events, in order");
		assert.deepStrictEqual(
			payloads.map((payload) => payload.sequence_number),
			payloads.map((_, index) => index),
			"sequence numbers count the events from zero"
		);
		assert.ok(!("output_text" in finalResponse(payloads)), "output_text is the SDK's own join, never a wire field");
		assert.ok(lastServed().res.writableEnded, "the fake ended the response cleanly");
	});

	test("a tool call streams one function_call item the decoder tracks from added to done", async () => {
		const { payloads, parsed } = await play(
			responsesBody(`${COMMAND_SIGIL}tool:get_weather {"location":"Paris"}`, { tools: [WEATHER_TOOL] })
		);
		assert.deepStrictEqual(typesOf(payloads as Array<{ type: string }>), [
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

	test("parallel calls whose argument deltas interleave across chunks stay two items, each with its whole arguments", async () => {
		const { parsed } = await play(responsesBody(`${COMMAND_SIGIL}play:interleaved-calls`));
		const [first, second] = callsDone(parsed);
		assert.deepStrictEqual(
			callsDone(parsed).map((item) => [item.call_id, item.arguments]),
			[
				["call_a", '{"x":1}'],
				["call_b", '{"x":2}'],
			]
		);
		assert.deepStrictEqual(argumentDeltas(parsed), [
			[first?.id, '{"x":'],
			[second?.id, '{"x":'],
			[first?.id, "1}"],
			[second?.id, "2}"],
		]);
	});

	test("one call's argument deltas interleaved with text stay one item under its chat index, whole arguments and all", async () => {
		// The chat fold reads this as one call with {"x":1}; a renderer that closed the call when the text resumed would
		// hand the decoder two broken calls, {"x": and 1}, and the request would fail on a reply chat completes.
		const { parsed } = await play(responsesBody(`${COMMAND_SIGIL}play:call-around-text`));
		const [only, ...more] = callsDone(parsed);
		assert.deepStrictEqual(more, [], "one call");
		assert.deepStrictEqual(
			{ call_id: only?.call_id, name: only?.name, arguments: only?.arguments },
			{ call_id: "call_x", name: "get_weather", arguments: '{"x":1}' }
		);
		assert.deepStrictEqual(argumentDeltas(parsed), [
			[only?.id, '{"x":'],
			[only?.id, "1}"],
		]);
		assert.strictEqual(deltasOf(parsed, "response.output_text.delta"), "text start text end");
	});

	test("a call the output limit cut off closes as incomplete, the status the decoder drops instead of running it with {}", async () => {
		// processor.ts completeCall: an incomplete function_call item is counted for the output-limit error, never emitted;
		// a completed one with empty arguments runs as a no-argument call. The fake must say which one it rendered.
		const cut = await play(responsesBody(`${COMMAND_SIGIL}play:call-cut-by-length`));
		assert.deepStrictEqual(
			callsDone(cut.parsed).map((item) => ({ status: item.status, arguments: item.arguments })),
			[{ status: "incomplete", arguments: "" }]
		);
		const incomplete = cut.parsed[cut.parsed.length - 1];
		assert.ok(incomplete?.type === "response.incomplete");
		assert.deepStrictEqual(incomplete.response.incomplete_details, { reason: "max_output_tokens" });

		const completed = await play(responsesBody(`${COMMAND_SIGIL}play:tool-call-empty-args`));
		assert.deepStrictEqual(
			callsDone(completed.parsed).map((item) => item.status),
			["completed"]
		);
	});

	test("a function_call_output item reaches the dispatcher as the tool message its summary reads, under the call's own id", async () => {
		const command = `${COMMAND_SIGIL}tool:get_weather {"location":"Paris"}`;
		const body = responsesBody(command, {
			input: [
				{ role: "user", content: command },
				{ type: "function_call", call_id: "call_fake_0", name: "get_weather", arguments: '{"location":"Paris"}' },
				{ type: "function_call_output", call_id: "call_fake_0", output: "sunny in Paris" },
			],
			tools: [WEATHER_TOOL],
		});
		// The conversion keeps the call's id on both the assistant call and the tool message. The dispatcher reads the
		// last tool message by role, so the summary below is the output reaching it.
		const messages = chatRequestOf(body).messages as Array<Record<string, unknown>>;
		const assistant = messages[1] ?? {};
		const tool = messages[2] ?? {};
		const calls = assistant.tool_calls as Array<{ id: string }>;
		assert.strictEqual(calls[0]?.id, "call_fake_0");
		assert.strictEqual(tool.tool_call_id, "call_fake_0");
		assert.strictEqual(tool.role, "tool");

		const { parsed } = await play(body);
		assert.strictEqual(deltasOf(parsed, "response.output_text.delta"), "tool get_weather returned: sunny in Paris");
	});

	test("a reasoning reply streams a reasoning item ahead of the message item", async () => {
		const { payloads, parsed } = await play(responsesBody(`${COMMAND_SIGIL}think:2`));
		assert.deepStrictEqual(typesOf(payloads as Array<{ type: string }>).slice(0, 10), [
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

	test("a usage trailer lands on response.completed under the Responses names, cache counts from every spelling", async () => {
		const detailed = await play(responsesBody(`${COMMAND_SIGIL}play:usage-token-details`));
		const completed = detailed.parsed[detailed.parsed.length - 1];
		assert.ok(completed?.type === "response.completed");
		assert.deepStrictEqual(completed.response.usage, {
			input_tokens: 120,
			output_tokens: 80,
			total_tokens: 200,
			input_tokens_details: { cached_tokens: 90 },
			output_tokens_details: { reasoning_tokens: 40 },
		});

		// Every chat spelling of the cache-write count (OpenAI's nested cache_write_tokens, LiteLLM's nested or root
		// cache_creation_input_tokens) reaches the wire as the Responses cache_write_tokens, read off the raw payload: the
		// extension's Responses parser keeps cached_tokens alone, so the write count is the fake's contract, not its.
		const cacheDetails = async (name: string): Promise<unknown> => {
			const { payloads } = await play(responsesBody(`${COMMAND_SIGIL}play:${name}`));
			const usage = finalResponse(payloads).usage as { input_tokens_details: unknown };
			return usage.input_tokens_details;
		};
		assert.deepStrictEqual(await cacheDetails("usage-cache-write"), { cached_tokens: 9, cache_write_tokens: 7 });
		assert.deepStrictEqual(await cacheDetails("usage-cache-creation-nested"), {
			cached_tokens: 9,
			cache_write_tokens: 7,
		});
		assert.deepStrictEqual(
			await cacheDetails("usage-cache-creation-nonfinite"),
			{ cached_tokens: 9, cache_write_tokens: 7 },
			"a non-finite nested count falls through to the root count, as the extension's own usage read does"
		);
		assert.deepStrictEqual(await cacheDetails("usage-with-cache-tokens"), {
			cached_tokens: 50,
			cache_write_tokens: 150,
		});
	});

	test("without a usage trailer response.completed carries no usage", async () => {
		const { parsed } = await play(responsesBody(`${COMMAND_SIGIL}play:text-only`));
		const completed = parsed[parsed.length - 1];
		assert.ok(completed?.type === "response.completed");
		assert.strictEqual(completed.response.usage, undefined);
	});

	test("finish_reason length closes the open message incomplete and ends in response.incomplete naming max_output_tokens; an unknown reason completes", async () => {
		const { payloads, parsed } = await play(responsesBody(`${COMMAND_SIGIL}play:finish-length`));
		const incomplete = parsed[parsed.length - 1];
		assert.ok(incomplete?.type === "response.incomplete");
		assert.deepStrictEqual(incomplete.response.incomplete_details, { reason: "max_output_tokens" });
		const messageDone = payloads.find((payload) => payload.type === "response.output_item.done") as {
			item: { type: string; status: string };
		};
		assert.deepStrictEqual(
			{ type: messageDone.item.type, status: messageDone.item.status },
			{ type: "message", status: "incomplete" }
		);

		const inherited = await play(responsesBody(`${COMMAND_SIGIL}play:finish-tostring`));
		assert.strictEqual(inherited.payloads[inherited.payloads.length - 1]?.type, "response.completed");
	});

	test("a refusal streams as a refusal content part", async () => {
		const { payloads, parsed } = await play(responsesBody(`${COMMAND_SIGIL}play:refusal`));
		assert.ok(typesOf(payloads as Array<{ type: string }>).includes("response.refusal.delta"));
		assert.strictEqual(deltasOf(parsed, "response.refusal.delta"), "I cannot help with that request.");
	});

	test("every built-in stream scenario renders the text, refusal, and tool calls the chat route's collapse yields", () => {
		// collapseChunks is the chat route's independent fold of the same chunks; the two routes must agree on what a
		// scenario says, or a docker leg would pass on one route and fail on the other. The collapse reads string
		// content only, so the two scenarios whose text rides content parts have no chat oracle here. The rendering
		// alone is compared: the wire carries it event for event (the text-reply test above pins that).
		const partContentScenarios = new Set(["structured-content", "structured-content-mixed"]);
		for (const [name, scenario] of Object.entries(BUILTIN_SCENARIOS)) {
			if (scenario.type === "error" || scenario.type === "raw" || partContentScenarios.has(name)) {
				continue;
			}
			const state = createResponsesState();
			const request = observeResponsesRequest(state, responsesBody(`${COMMAND_SIGIL}play:${name}`));
			const { response } = renderResponses(scenario.chunks, request);
			const message = (collapseChunks(scenario.chunks).choices as Array<{ message: Record<string, unknown> }>)[0]
				?.message as {
				content: string;
				refusal?: string;
				tool_calls?: Array<{ id: string; type: string; function: { name: string; arguments: string } }>;
			};
			const messageParts = response.output.flatMap((item) => (item.type === "message" ? item.content : []));
			const text = messageParts.flatMap((part) => (part.type === "output_text" ? [part.text] : [])).join("");
			assert.strictEqual(text, message.content, `${name}: the message text`);
			const refusals = messageParts.flatMap((part) => (part.type === "refusal" ? [part.refusal] : []));
			assert.strictEqual(refusals.join(""), message.refusal ?? "", `${name}: the refusal`);
			assert.deepStrictEqual(
				response.output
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
	// OpenAI's rule for when a reasoning item carries encrypted_content: store: false alone (the stateless default), or
	// the legacy include on a stored request; a stored request without the include gets none, and nothing is issued.
	test.each([
		{ options: "store: false alone", extra: { include: [] }, stamped: true },
		{ options: "the legacy include on a stored request", extra: { store: true }, stamped: true },
		{ options: "a stored request without the include", extra: { store: true, include: [] }, stamped: false },
	])("$options: the reasoning item is stamped $stamped", async ({ extra, stamped }) => {
		const { parsed, state } = await play(responsesBody(`${COMMAND_SIGIL}think:1`, extra));
		const content = reasoningDone(parsed).encrypted_content;
		assert.strictEqual(content?.startsWith(ENCRYPTED_REASONING_PREFIX) ?? false, stamped, "the stamp's prefix");
		assert.strictEqual(state.encryptedReasoningIssued, stamped ? 1 : 0);
	});

	test.each([
		{ route: "an SSE stream", extra: {} },
		{ route: "a JSON reply", extra: { stream: false } },
	])("a stamp counts only once its bytes went out: $route to a destroyed socket issues nothing", async ({ extra }) => {
		// A count taken as the frame is handed to write, or as sendJson returns, would count a stamp the peer never saw.
		const dead = createResponsesState();
		prepare(responsesBody(`${COMMAND_SIGIL}think:1`, extra), dead, "destroyed");
		await assert.rejects(Bun.fetch(baseUrl), "the peer's request failed: the socket died before any byte");
		await lastServed().closed;
		assert.strictEqual(dead.encryptedReasoningIssued, 0, "a write to a dead socket issues nothing");

		// The control: the same reply over a live socket issues one, and the peer reads it.
		const live = createResponsesState();
		const { body } = await play(responsesBody(`${COMMAND_SIGIL}think:1`, extra), live);
		assert.ok(body.includes(ENCRYPTED_REASONING_PREFIX), "the stamp is in the body that went out");
		assert.strictEqual(live.encryptedReasoningIssued, 1);
	});

	test("a stamp counts as issued when its frame goes out, not when the reply is built: a peer that hangs up first never gets one", async () => {
		// The stamp rides the third frame, where the reasoning item closes. The peer reads the first frame and hangs up,
		// so the stamp is never issued, and a later request handing it back is foreign, as a client that never saw the
		// bytes would be.
		const hungUp = createResponsesState();
		const dropped = await open(responsesBody(`${COMMAND_SIGIL}play:paced-stamp-after-text`), hungUp);
		const first = await readFirstFrameThenHangUp(dropped);
		assert.ok(first.startsWith("event: response.created\n"));
		await sleep(PACE_MS * 3);
		assert.strictEqual(hungUp.encryptedReasoningIssued, 0, "the hang-up stopped the stream before the stamp");
		const stamp = stampOf(dropped.rendering);
		assert.strictEqual(stamp.id, "rs_1", "the stamp the third frame would have carried");

		await play(
			responsesBody(`${COMMAND_SIGIL}echo:next`, { input: [replayItem(stamp), { role: "user", content: "x" }] }),
			hungUp
		);
		assert.deepStrictEqual(responsesStats(hungUp), {
			requests: 2,
			encryptedReasoningIssued: 0,
			encryptedReasoningReplayed: 0,
			encryptedReasoningForeign: 1,
			lastReplayed: [],
		});

		// The control: the same stream read to its end issues the stamp, and only once its frame has gone out.
		const kept = createResponsesState();
		const played = await open(responsesBody(`${COMMAND_SIGIL}play:paced-stamp-after-text`), kept);
		const keptReader = expectBody(played.response).getReader();
		await keptReader.read();
		assert.strictEqual(kept.encryptedReasoningIssued, 0, "the first frame carries no stamp");
		const rest = await readRest(keptReader);
		assert.ok(!rest.dropped, "the stream ended cleanly");
		assert.strictEqual(kept.encryptedReasoningIssued, 1, "the stamp went out with its frame");
		assert.ok(rest.text.includes(stampOf(played.rendering).encrypted_content), "the peer read the stamp");
	});

	test("a stamp spelled inside assistant text is text: only the frame whose reasoning item carries it issues it", async () => {
		// The stamp is deterministic, so the opening text can quote the very bytes the third frame will carry as an item.
		// The peer reads that first frame and hangs up: a watch that searched each write for a scheduled stamp would
		// count the quote as the issue; frame attribution counts nothing, since the stamped frame never went out.
		const quoted = stampIfRendered(responsesBody(`${COMMAND_SIGIL}play:paced-stamp-after-text`));
		scenarios.set("paced-quoted-stamp", pacedStampAfterText(`quoting ${quoted.encrypted_content} in text`));
		const state = createResponsesState();
		const opened = await open(responsesBody(`${COMMAND_SIGIL}play:paced-quoted-stamp`), state);
		assert.deepStrictEqual(stampOf(opened.rendering), quoted, "the same stamp the text quotes");
		const first = await readFirstFrameThenHangUp(opened);
		assert.ok(first.includes(quoted.encrypted_content), "the quote went out in the first frame, as text");
		await sleep(PACE_MS * 3);
		assert.strictEqual(state.encryptedReasoningIssued, 0);

		await play(
			responsesBody(`${COMMAND_SIGIL}echo:next`, { input: [replayItem(quoted), { role: "user", content: "x" }] }),
			state
		);
		assert.deepStrictEqual(responsesStats(state), {
			requests: 2,
			encryptedReasoningIssued: 0,
			encryptedReasoningReplayed: 0,
			encryptedReasoningForeign: 1,
			lastReplayed: [],
		});
	});

	test("a stamp an abort withholds is never issued, so replaying it counts as foreign", async () => {
		const state = createResponsesState();
		const dropped = await play(responsesBody(`${COMMAND_SIGIL}play:reasoning-then-drop`), state);
		assert.ok(!dropped.body.includes("encrypted_content"), "nothing stamped went out");
		const stamp = stampOf(dropped.rendering);

		await play(
			responsesBody(`${COMMAND_SIGIL}echo:next`, { input: [replayItem(stamp), { role: "user", content: "x" }] }),
			state
		);
		assert.deepStrictEqual(responsesStats(state), {
			requests: 2,
			encryptedReasoningIssued: 0,
			encryptedReasoningReplayed: 0,
			encryptedReasoningForeign: 1,
			lastReplayed: [],
		});
	});

	test("every issue mints its own stamp: two turns of the same reasoning text never share one", async () => {
		// A real ciphertext differs per response; a stamp that depended on the summary text alone would let an earlier
		// turn's bytes pass as a replay of a later one, and the docker leg could not pin which item came back.
		const state = createResponsesState();
		const first = stampOf((await play(responsesBody(`${COMMAND_SIGIL}think:2`), state)).rendering);
		const second = stampOf((await play(responsesBody(`${COMMAND_SIGIL}think:2`), state)).rendering);
		assert.strictEqual(first.id, second.id, "the same item id on both turns");
		assert.notStrictEqual(first.encrypted_content, second.encrypted_content);
		assert.strictEqual(state.encryptedReasoningIssued, 2);
	});

	test("only the exact pair the fake issued counts as a replay: another id, a corrupted or foreign stamp are foreign", async () => {
		const state = createResponsesState();
		const stamp = stampOf((await play(responsesBody(`${COMMAND_SIGIL}think:1`), state)).rendering);

		await play(
			responsesBody(`${COMMAND_SIGIL}echo:next`, {
				input: [
					{ role: "user", content: `${COMMAND_SIGIL}think:1` },
					replayItem(stamp),
					replayItem({ id: "rs_9", encrypted_content: stamp.encrypted_content }),
					replayItem({ id: stamp.id, encrypted_content: `${ENCRYPTED_REASONING_PREFIX}garbled` }),
					{ role: "assistant", content: "Finished thinking in 1 steps." },
					replayItem({ id: "rs_x", encrypted_content: "gAAAA-from-another-server" }),
					{ role: "user", content: `${COMMAND_SIGIL}echo:next` },
				],
			}),
			state
		);
		assert.deepStrictEqual(responsesStats(state), {
			requests: 2,
			encryptedReasoningIssued: 1,
			encryptedReasoningReplayed: 1,
			encryptedReasoningForeign: 3,
			lastReplayed: [stamp],
		});
	});

	test("lastReplayed is the latest request's alone", async () => {
		const state = createResponsesState();
		const stamp = stampOf((await play(responsesBody(`${COMMAND_SIGIL}think:1`), state)).rendering);
		await play(
			responsesBody(`${COMMAND_SIGIL}echo:one`, { input: [replayItem(stamp), { role: "user", content: "x" }] }),
			state
		);
		assert.deepStrictEqual(responsesStats(state).lastReplayed, [stamp]);
		await play(responsesBody(`${COMMAND_SIGIL}echo:two`), state);
		assert.deepStrictEqual(responsesStats(state).lastReplayed, []);
		assert.strictEqual(state.encryptedReasoningReplayed, 1, "the counter keeps growing");
	});
});

describe("fakeStack responses: what goes out on the socket", () => {
	test("a streaming reply is verbatim SSE frames, one per chat chunk, each event an event line and a data line, no [DONE]", async () => {
		// An e-acute is two UTF-8 bytes; the frames spell bytes as latin1 characters, and the peer must read it back whole.
		const text = "caf\u00e9";
		const { response, body, reply, chat, payloads } = await play(responsesBody(`${COMMAND_SIGIL}echo:${text}`));
		assert.strictEqual(response.status, 200);
		assert.strictEqual(response.headers.get("content-type"), "text/event-stream");
		const frames = frameText(reply);
		assert.strictEqual(body, frames.join(""), "the frames went out as written");
		assert.strictEqual(frames.length, chunkCount(chat), "one frame per chat chunk keeps a paced scenario's pacing");
		assert.match(frames[0] ?? "", /^event: response\.created\ndata: \{.*\}\n\nevent: response\.in_progress\n/s);
		assert.match(frames[frames.length - 1] ?? "", /event: response\.completed\ndata: \{.*\}\n\n$/s);
		assert.ok(!body.includes("[DONE]"));
		const deltas = payloads.flatMap((payload) =>
			payload.type === "response.output_text.delta" ? [payload.delta as string] : []
		);
		assert.strictEqual(deltas.join(""), text);
	});

	test("a non-streaming request gets the complete response object as JSON, through the shared sendJson", async () => {
		const { response, body, reply } = await play(responsesBody(`${COMMAND_SIGIL}echo:plain`, { stream: false }));
		assert.strictEqual(reply.type, "json");
		assert.strictEqual(response.status, 200);
		assert.strictEqual(response.headers.get("content-type"), "application/json");
		assert.strictEqual(response.headers.get("content-length"), String(Buffer.byteLength(body)));
		const parsed = JSON.parse(body) as {
			object: string;
			status: string;
			output: Array<{ type: string; content: Array<{ text: string }> }>;
		};
		assert.strictEqual(parsed.object, "response");
		assert.strictEqual(parsed.status, "completed");
		assert.strictEqual(parsed.output[0]?.content[0]?.text, "plain");
		assert.ok(!("output_text" in parsed), "output_text is the SDK's own join, never a wire field");
	});

	test("an abort plays the chunks' frames, then kills the socket without closing the item or the response", async () => {
		const opened = await open(responsesBody(`${COMMAND_SIGIL}abort:3`), createResponsesState());
		const { text, dropped } = await bodyUntilDrop(opened.response);
		assert.strictEqual(streamScenario(opened.reply).tail, "destroy");
		assert.strictEqual(streamScenario(opened.reply).frames.length, chunkCount(opened.chat));
		assert.strictEqual(text, frameText(opened.reply).join(""), "every chunk's frame reached the peer before the drop");
		assert.ok(text.includes("event: response.output_text.delta\n"), "the text streamed before the drop");
		assert.ok(!/event: response\.(output_item\.done|completed)\n/.test(text), "nothing closes");
		const { res, closed } = lastServed();
		await closed;
		assert.ok(!res.writableEnded, "the fake never ended the response: the socket died under it");
		assert.ok(dropped, "the peer's read failed instead of ending");
	});

	test("a paced stream keeps the chat pacing on the wire: the first frame reaches the peer before the fake has ended the response", async () => {
		// Pins the delayed route's frameDelayMs: without it every frame and the end go out in one tick, before the peer
		// reads a byte.
		const opened = await open(responsesBody(`${COMMAND_SIGIL}stream:3:${PACE_MS}`), createResponsesState());
		const reader = expectBody(opened.response).getReader();
		const first = await reader.read();
		assert.ok(first.value, "the first frame arrived");
		assert.ok(!lastServed().res.writableEnded, "the response is still open when the first frame arrives");
		const rest = await readRest(reader);
		assert.ok(!rest.dropped, "the stream ended cleanly");
		const frames = frameText(opened.reply);
		assert.strictEqual(new TextDecoder().decode(first.value) + rest.text, frames.join(""), "every frame, in order");
		assert.strictEqual(frames.length, chunkCount(opened.chat), "one frame per chat chunk");
		const deltaFrames = frames.map((frame) => frame.split("event: response.output_text.delta\n").length - 1);
		assert.deepStrictEqual(deltaFrames, [1, 1, 1, 0], "three text chunks, then the stop chunk's frame");
	});

	test("an %error answers with its HTTP status on this route too, never a response.failed event", async () => {
		const { reply, response } = await play(responsesBody(`${COMMAND_SIGIL}error:429`));
		assert.strictEqual(reply.type, "verbatim");
		assert.strictEqual(response.status, 429);
		assert.strictEqual(response.headers.get("content-type"), "application/json");
	});
});
