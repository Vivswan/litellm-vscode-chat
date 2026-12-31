import * as assert from "node:assert";
import * as vscode from "vscode";
import { ResponsesStreamProcessor } from "../../../../provider/transport/responses/processor";
import { RequestError } from "../../../../provider/transport/transportErrors";
import type { ThinkingPartCtor } from "../../../../shared/conversion/thinkingPart";
import { encryptedReasoningStampSchema } from "../../../../shared/conversion/thinkingPart";
import type { Timer } from "../../../../shared/util/timer";
import { expectDefined, FakeDataPart, NEVER_TIMER } from "../../../pureHelpers";
import { collector, eventSequenceOf, idSource, sseStream, toolCallsOf, visibleTextOf } from "../chat/streamingHelpers";

suite("provider/transport/responses stream decoder", () => {
	class FakeThinkingPart {
		constructor(
			public text: string,
			public id?: string,
			public metadata?: unknown
		) {}
	}
	const thinkingCtor = FakeThinkingPart as unknown as ThinkingPartCtor;

	type Event = Record<string, unknown>;

	interface LogLine {
		message: string;
		data: unknown;
	}

	interface Harness {
		parts: vscode.LanguageModelResponsePart[];
		logs: LogLine[];
		stream: ResponsesStreamProcessor;
	}

	interface HarnessOptions {
		/** The host's name for a wire tool name, as the provider's tool table maps it. */
		hostToolName?: (wireName: string) => string;

		/** Runs inside the host's progress callback, where a user's stop lands as a cancel while a part is reported. */
		onPart?: (part: vscode.LanguageModelResponsePart) => void;

		/** The emitter's flush timer; one that never fires leaves the thinking flush to its size bound and the stream's end. */
		timer?: Timer;
	}

	function harness({ hostToolName, onPart, timer }: HarnessOptions = {}): Harness {
		const { parts, progress } = collector();
		const logs: LogLine[] = [];
		const log = (message: string, data?: unknown) => logs.push({ message, data });
		const reporting: vscode.Progress<vscode.LanguageModelResponsePart> = {
			report: (part) => {
				progress.report(part);
				onPart?.(part);
			},
		};
		const stream = new ResponsesStreamProcessor(idSource(), log, reporting, {
			partCtor: thinkingCtor,
			dataCtor: FakeDataPart,
			timer,
			request: { hostToolName },
		});
		return { parts, logs, stream };
	}

	/**
	 * OpenAI's Responses streams carry an `event:` line beside each `data:` payload; the SSE reader ignores it, and the
	 * payload's own type is what the decoder switches on, so a decoder keyed on the `event:` line would see nothing here.
	 * A typeless payload (LiteLLM's error envelope) rides a bare `data:` line, as the proxy sends it.
	 */
	function sseOf(events: Event[]): string[] {
		return events.map((event) => {
			const eventLine = event.type === undefined ? "" : `event: ${String(event.type)}\n`;
			return `${eventLine}data: ${JSON.stringify(event)}\n\n`;
		});
	}

	async function play(h: Harness, events: Event[]): Promise<void> {
		await h.stream.processStreamingResponse(sseStream(sseOf(events)), new vscode.CancellationTokenSource().token);
	}

	function thinkingPartsOf(parts: vscode.LanguageModelResponsePart[]): FakeThinkingPart[] {
		return parts.flatMap((p) => (p instanceof FakeThinkingPart ? [p] : []));
	}

	function dataPartsOf(parts: vscode.LanguageModelResponsePart[], mimeType: string): FakeDataPart[] {
		return parts.filter((p): p is FakeDataPart => p instanceof FakeDataPart && p.mimeType === mimeType);
	}

	function logsNamed(h: Harness, message: string): LogLine[] {
		return h.logs.filter((line) => line.message === message);
	}

	function text(delta: string): Event {
		return { type: "response.output_text.delta", item_id: "msg_1", output_index: 0, content_index: 0, delta };
	}

	function callItem(id: string, name: string, args: string): Event {
		return { type: "function_call", id, call_id: `call_${id}`, name, arguments: args };
	}

	function callAdded(id: string, name: string, index: number): Event {
		return { type: "response.output_item.added", output_index: index, item: callItem(id, name, "") };
	}

	function callArgs(id: string, index: number, delta: string): Event {
		return { type: "response.function_call_arguments.delta", item_id: id, output_index: index, delta };
	}

	function callArgsByIndex(index: number, delta: string): Event {
		return { type: "response.function_call_arguments.delta", output_index: index, delta };
	}

	function callArgsDone(id: string, index: number, args: string): Event {
		return { type: "response.function_call_arguments.done", item_id: id, output_index: index, arguments: args };
	}

	function callDone(id: string, name: string, index: number, args: string): Event {
		return { type: "response.output_item.done", output_index: index, item: callItem(id, name, args) };
	}

	function reasoningDone(id: string, summary: string[], encrypted?: string): Event {
		return {
			type: "response.output_item.done",
			output_index: 0,
			item: {
				type: "reasoning",
				id,
				summary: summary.map((entry) => ({ type: "summary_text", text: entry })),
				...(encrypted === undefined ? {} : { encrypted_content: encrypted }),
			},
		};
	}

	function imageDone(id: string, result: string, format?: string): Event {
		return {
			type: "response.output_item.done",
			output_index: 1,
			item: {
				type: "image_generation_call",
				id,
				status: "completed",
				result,
				...(format === undefined ? {} : { output_format: format }),
			},
		};
	}

	const USAGE = {
		input_tokens: 120,
		output_tokens: 80,
		total_tokens: 200,
		input_tokens_details: { cached_tokens: 30 },
		output_tokens_details: { reasoning_tokens: 10 },
	};

	function completed(usage: Record<string, unknown> = USAGE): Event {
		return { type: "response.completed", sequence_number: 99, response: { id: "resp_1", status: "completed", usage } };
	}

	/** The stream's end when the model's output limit cut it: the one incomplete reason that names the limit. */
	function cutByOutputLimit(): Event {
		return {
			type: "response.incomplete",
			response: {
				id: "resp_1",
				status: "incomplete",
				incomplete_details: { reason: "max_output_tokens" },
				usage: USAGE,
			},
		};
	}

	/** The stream's end when the server stopped it for a reason other than the limit: a content filter, here. */
	function cutByContentFilter(): Event {
		return {
			type: "response.incomplete",
			response: {
				id: "resp_1",
				status: "incomplete",
				incomplete_details: { reason: "content_filter" },
				usage: USAGE,
			},
		};
	}

	test("text then a function call emits the one-space hint and a tool call under the host's name with the server's call_id", async () => {
		const h = harness({ hostToolName: (wireName) => `host_${wireName}` });

		await play(h, [
			text("Checking"),
			callAdded("fc_1", "lookup", 1),
			callArgs("fc_1", 1, '{"q":'),
			callArgs("fc_1", 1, '"x"}'),
			callArgsDone("fc_1", 1, '{"q":"x"}'),
			callDone("fc_1", "lookup", 1, '{"q":"x"}'),
			completed(),
		]);

		assert.strictEqual(visibleTextOf(h.parts), "Checking ", "the spacer separates the text from the call");
		const calls = toolCallsOf(h.parts);
		assert.strictEqual(calls.length, 1);
		const call = expectDefined(calls[0]);
		assert.strictEqual(call.callId, "call_fc_1", "the server's call_id, not a minted one");
		assert.strictEqual(call.name, "host_lookup", "the host's name for the wire name");
		assert.deepStrictEqual(call.input, { q: "x" });
	});

	// LiteLLM's bridge sometimes sends only the done event, OpenAI sends deltas and done, and the done event is the
	// authoritative text when both arrive. doneArgs is what the final item itself carries.
	const argumentChannels: { shape: string; events: Event[]; doneArgs: string; args: Record<string, unknown> }[] = [
		{
			shape: "deltas only",
			events: [callAdded("fc_1", "lookup", 0), callArgs("fc_1", 0, '{"a":'), callArgs("fc_1", 0, "1}")],
			doneArgs: "",
			args: { a: 1 },
		},
		{
			shape: "the arguments done event only",
			events: [callAdded("fc_1", "lookup", 0), callArgsDone("fc_1", 0, '{"a":1}')],
			doneArgs: "",
			args: { a: 1 },
		},
		{
			shape: "both, where the done event wins",
			events: [callAdded("fc_1", "lookup", 0), callArgs("fc_1", 0, '{"a":1}'), callArgsDone("fc_1", 0, '{"a":2}')],
			doneArgs: "",
			args: { a: 2 },
		},
		{
			shape: "the done item alone, with no added event before it",
			events: [],
			doneArgs: '{"a":3}',
			args: { a: 3 },
		},
	];
	for (const channel of argumentChannels) {
		test(`arguments arrive via ${channel.shape}`, async () => {
			const h = harness();

			await play(h, [...channel.events, callDone("fc_1", "lookup", 0, channel.doneArgs), completed()]);

			const calls = toolCallsOf(h.parts);
			assert.strictEqual(calls.length, 1);
			assert.deepStrictEqual(expectDefined(calls[0]).input, channel.args);
		});
	}

	test("a repeated output_item.done for one item emits once", async () => {
		const h = harness();

		await play(h, [callDone("fc_1", "lookup", 0, '{"a":1}'), callDone("fc_1", "lookup", 0, '{"a":1}'), completed()]);

		assert.strictEqual(toolCallsOf(h.parts).length, 1);
	});

	test("a done event naming the item by output_index alone retires it under its id too, so EOF flushes nothing", async () => {
		const h = harness();
		const doneByIndex: Event = {
			type: "response.output_item.done",
			output_index: 3,
			item: { type: "function_call", call_id: "call_fc_3", name: "lookup", arguments: '{"a":1}' },
		};

		await play(h, [callAdded("fc_3", "lookup", 3), doneByIndex, completed()]);

		assert.strictEqual(toolCallsOf(h.parts).length, 1, "the added event's id key must not keep a second copy pending");
	});

	test("an item reached by output_index alone and then by item_id alone is one call, not two", async () => {
		const h = harness();
		const addedByIndex: Event = {
			type: "response.output_item.added",
			output_index: 0,
			item: { type: "function_call", call_id: "call_A", name: "lookup", arguments: "" },
		};
		const deltaById: Event = { type: "response.function_call_arguments.delta", item_id: "fc_A", delta: '{"x":1}' };
		const doneByBoth: Event = {
			type: "response.output_item.done",
			output_index: 0,
			item: { type: "function_call", id: "fc_A", call_id: "call_A", name: "lookup", arguments: "" },
		};

		await play(h, [addedByIndex, deltaById, doneByBoth, completed()]);

		assert.deepStrictEqual(
			toolCallsOf(h.parts).map((call) => [call.callId, call.input]),
			[["call_A", { x: 1 }]],
			"the two records are joined when the done event names both keys; nothing is left for EOF"
		);
	});

	test("argument text with no item key goes nowhere, and a done item keyed by call_id alone emits once", async () => {
		const h = harness();
		const unkeyedArgs: Event = { type: "response.function_call_arguments.done", arguments: '{"x":1}' };
		const doneByCallId: Event = {
			type: "response.output_item.done",
			item: { type: "function_call", call_id: "call_K", name: "lookup", arguments: '{"k":1}' },
		};

		await play(h, [
			callAdded("fc_1", "lookup", 0),
			unkeyedArgs,
			callDone("fc_1", "lookup", 0, ""),
			doneByCallId,
			doneByCallId,
			completed(),
		]);

		assert.deepStrictEqual(
			toolCallsOf(h.parts).map((call) => [call.callId, call.name, call.input]),
			[
				["call_K", "lookup", { k: 1 }],
				["call_fc_1", "lookup", {}],
			],
			"no phantom unknown_tool call at EOF, and the repeat of the call_id-keyed item is retired; fc_1's status-less done over no arguments waits for EOF"
		);
	});

	test("a done event naming a retired item beside an open alias retires the alias too", async () => {
		const h = harness();
		const addedByIndex: Event = {
			type: "response.output_item.added",
			output_index: 0,
			item: { type: "function_call", call_id: "call_A", name: "lookup", arguments: "" },
		};
		const deltaById: Event = { type: "response.function_call_arguments.delta", item_id: "fc_A", delta: '{"x":1}' };
		const doneByCallId: Event = {
			type: "response.output_item.done",
			item: { type: "function_call", call_id: "call_A", name: "lookup", arguments: '{"x":1}' },
		};
		const doneByAll: Event = {
			type: "response.output_item.done",
			output_index: 0,
			item: { type: "function_call", id: "fc_A", call_id: "call_A", name: "lookup", arguments: '{"x":1}' },
		};

		await play(h, [addedByIndex, deltaById, doneByCallId, doneByAll, completed()]);

		assert.deepStrictEqual(
			toolCallsOf(h.parts).map((call) => [call.callId, call.input]),
			[["call_A", { x: 1 }]],
			"the alias the late event linked must not surface as an unknown_tool call at EOF"
		);
	});

	test("an authoritative empty arguments.done under item_id outranks deltas that arrived under output_index", async () => {
		const h = harness();
		const addedByIndex: Event = {
			type: "response.output_item.added",
			output_index: 0,
			item: { type: "function_call", call_id: "call_A", name: "lookup", arguments: "" },
		};
		const emptyDoneById: Event = { type: "response.function_call_arguments.done", item_id: "fc_A", arguments: "" };
		const doneByBoth: Event = {
			type: "response.output_item.done",
			output_index: 0,
			item: { type: "function_call", id: "fc_A", call_id: "call_A", name: "lookup", arguments: "" },
		};

		await play(h, [addedByIndex, callArgsByIndex(0, '{"x":1}'), emptyDoneById, doneByBoth, completed()]);

		assert.deepStrictEqual(
			toolCallsOf(h.parts).map((call) => [call.callId, call.input]),
			[["call_A", {}]],
			"joining must not restore the older JSON over the authoritative empty replacement"
		);
	});

	test("two parallel function calls on different output_index keep their arguments apart, the second routed by index alone", async () => {
		const h = harness();

		await play(h, [
			callAdded("fc_1", "alpha", 1),
			callAdded("fc_2", "bravo", 2),
			callArgs("fc_1", 1, '{"n":'),
			callArgsByIndex(2, '{"m":'),
			callArgs("fc_1", 1, "1}"),
			callArgsByIndex(2, "2}"),
			callDone("fc_1", "alpha", 1, ""),
			callDone("fc_2", "bravo", 2, ""),
			completed(),
		]);

		const calls = toolCallsOf(h.parts).map((call) => [call.name, call.input]);
		assert.deepStrictEqual(calls, [
			["alpha", { n: 1 }],
			["bravo", { m: 2 }],
		]);
	});

	test("a reasoning item streams its summary, then its encrypted content rides an empty part stamped for history", async () => {
		const h = harness({ timer: NEVER_TIMER });

		await play(h, [
			{ type: "response.output_item.added", output_index: 0, item: { type: "reasoning", id: "rs_1", summary: [] } },
			{ type: "response.reasoning_summary_text.delta", item_id: "rs_1", output_index: 0, delta: "Think" },
			{ type: "response.reasoning_summary_text.delta", item_id: "rs_1", output_index: 0, delta: "ing" },
			reasoningDone("rs_1", ["Thinking"], "gAAAAopaque"),
			completed(),
		]);

		const thinking = thinkingPartsOf(h.parts);
		assert.deepStrictEqual(
			thinking.map((part) => [part.text, part.id]),
			[
				["Thinking", "rs_1"],
				["", "rs_1"],
			],
			"the streamed summary is one part, not repeated from the done item; the stamp stands alone behind it"
		);
		const stamp = encryptedReasoningStampSchema.safeParse(expectDefined(thinking[1]).metadata);
		assert.ok(stamp.success, "the metadata is the shape messages.ts reads back as encrypted reasoning");
		assert.deepStrictEqual(stamp.data, { type: "reasoning", id: "rs_1", encrypted_content: "gAAAAopaque" });
	});

	test("a turn of 11k small reasoning deltas reaches the host in fewer thinking parts than the Agent Host's backlog holds, under the item's id", async () => {
		// #752: about 11k five-character reasoning deltas in one turn, one thinking part each, overflowed the Agent
		// Host's 1024-message channel backlog (VS Code 1.151.1, agentHostChannelDelivery.ts maximumQueueLength). The
		// whole turn must fit that backlog even undrained. The timer never fires, so the count is the size bound's.
		const h = harness({ timer: NEVER_TIMER });
		const delta = "abcde";
		const deltas = 11_000;
		const events: Event[] = Array.from({ length: deltas }, () => ({
			type: "response.reasoning_summary_text.delta",
			item_id: "rs_9",
			output_index: 0,
			delta,
		}));

		await play(h, [...events, completed()]);

		const thinking = thinkingPartsOf(h.parts);
		assert.ok(
			thinking.length < 1024,
			`${thinking.length} thinking parts for ${deltas} deltas still overflow the backlog`
		);
		assert.strictEqual(thinking.map((part) => part.text).join(""), delta.repeat(deltas));
		assert.deepStrictEqual(
			thinking.map((part) => [part.id, part.metadata]),
			thinking.map(() => ["rs_9", undefined]),
			"the item id rides every part and no metadata is invented"
		);
	});

	test("a reasoning item whose summary never streamed emits the summary text once, paragraphs apart", async () => {
		const h = harness();

		await play(h, [reasoningDone("rs_2", ["First", "Second"], "gAAAAopaque"), completed()]);

		const thinking = thinkingPartsOf(h.parts);
		assert.deepStrictEqual(
			thinking.map((part) => [part.text, part.id]),
			[
				["First\n\nSecond", "rs_2"],
				["", "rs_2"],
			]
		);
	});

	test("an empty reasoning delta does not count as streamed text, so the final summary still goes out", async () => {
		const h = harness();

		await play(h, [
			{ type: "response.reasoning_summary_text.delta", item_id: "rs_3", output_index: 0, delta: "" },
			reasoningDone("rs_3", ["Only here"]),
			completed(),
		]);

		assert.deepStrictEqual(
			thinkingPartsOf(h.parts).map((part) => part.text),
			["", "Only here"]
		);
	});

	test("a repeated reasoning done item emits its summary and stamp once", async () => {
		const h = harness();

		await play(h, [
			reasoningDone("rs_4", ["Once"], "gAAAAopaque"),
			reasoningDone("rs_4", ["Once"], "gAAAAopaque"),
			completed(),
		]);

		assert.deepStrictEqual(
			thinkingPartsOf(h.parts).map((part) => part.text),
			["Once", ""],
			"a second stamp would become a second reasoning item in the replayed history"
		);
	});

	for (const { opening, callEvents, thinkingBeforeEachRead } of [
		{
			opening: "an added event",
			callEvents: [
				callAdded("fc_1", "write_file", 1),
				callArgs("fc_1", 1, '{"path":"a.txt","content":"'),
				callArgs("fc_1", 1, 'long"}'),
			],
			thinkingBeforeEachRead: [0, 0, 1, 1, 1, 1],
		},
		{
			opening: "argument events alone",
			callEvents: [callArgsByIndex(1, '{"path":"a.txt","content":"'), callArgsByIndex(1, 'long"}')],
			thinkingBeforeEachRead: [0, 0, 1, 1, 1],
		},
		{
			opening: "an arguments done event alone",
			callEvents: [callArgsDone("fc_1", 1, '{"path":"a.txt","content":"long"}')],
			thinkingBeforeEachRead: [0, 0, 1, 1],
		},
	]) {
		test(`a function call opening with ${opening} flushes the pending reasoning on its first event`, async () => {
			// In agent mode the model reasons, then streams a long tool call; the reasoning must show as the call opens,
			// not when its arguments close. One read per event, and each read first notes what the reads before it
			// produced.
			const h = harness({ timer: NEVER_TIMER });
			const pieces = sseOf([
				{ type: "response.reasoning_summary_text.delta", item_id: "rs_1", output_index: 0, delta: "plan" },
				...callEvents,
				callDone("fc_1", "write_file", 1, '{"path":"a.txt","content":"long"}'),
				completed(),
			]);
			const thinkingBeforeRead: number[] = [];
			const encoder = new TextEncoder();
			async function* reads(): AsyncGenerator<Uint8Array> {
				for (const piece of pieces) {
					thinkingBeforeRead.push(thinkingPartsOf(h.parts).length);
					yield encoder.encode(piece);
				}
			}

			await h.stream.processStreamingResponse(ReadableStream.from(reads()), new vscode.CancellationTokenSource().token);

			assert.deepStrictEqual(
				thinkingBeforeRead,
				thinkingBeforeEachRead,
				"the thinking part went out with the call's first event, before its remaining argument deltas"
			);
			assert.deepStrictEqual(
				thinkingPartsOf(h.parts).map((part) => [part.text, part.id]),
				[["plan", "rs_1"]]
			);
			assert.deepStrictEqual(eventSequenceOf(h.parts), ["tool:write_file"], "the call, and no spacer without text");
		});
	}

	test("reasoning pending when response.failed arrives goes nowhere: a failed stream earns nothing behind its last event", async () => {
		// The streaming property pins this too, but its default seed never reaches a failed terminal with reasoning
		// pending; this example always does.
		const h = harness({ timer: NEVER_TIMER });

		await assert.rejects(
			() =>
				play(h, [
					{ type: "response.reasoning_summary_text.delta", item_id: "rs_8", output_index: 0, delta: "Think" },
					{
						type: "response.failed",
						response: { id: "resp_8", status: "failed", error: { code: "server_error", message: "upstream died" } },
					},
				]),
			(e: unknown) => e instanceof RequestError && e.kind === "http"
		);

		assert.deepStrictEqual(thinkingPartsOf(h.parts), [], "the pending part is not flushed behind the error");
	});

	test("response.failed throws the classified stream error, and the ignored-event count logs once", async () => {
		const h = harness();

		await assert.rejects(
			() =>
				play(h, [
					{ type: "response.created", response: { id: "resp_1" } },
					text("partial"),
					{
						type: "response.failed",
						response: { id: "resp_1", status: "failed", error: { code: "server_error", message: "upstream died" } },
					},
				]),
			(e: unknown) => {
				assert.ok(e instanceof RequestError, `expected a RequestError, got ${String(e)}`);
				assert.strictEqual(e.kind, "http");
				assert.ok(
					e.message.endsWith("\n\nDetails: LiteLLM stream error response.failed (server_error): upstream died"),
					`the event class and the envelope fields ride the detail line: ${e.message}`
				);
				return true;
			}
		);

		assert.strictEqual(visibleTextOf(h.parts), "partial", "text emitted before the failure stands");
		assert.deepStrictEqual(
			logsNamed(h, "Ignoring unhandled Responses events").map((line) => line.data),
			[{ count: 1 }],
			"the close runs exactly once on the error path"
		);
	});

	// Two frames end a stream as an error: OpenAI's own error event, and the chat endpoint's `{"error": {...}}` envelope,
	// which LiteLLM's proxy streams on this endpoint too when the upstream fails after the 200 went out. The envelope
	// row plays the proxy's sequence (text, then the frame). The event row keeps a completed response before the error,
	// so the usage it retained is seen in the log; the envelope row retains none. Each row's name claims only what it
	// observes: a close count is not observable here, since close() clears the usage it logs.
	const errorFrames: { shape: string; events: Event[]; detail: string; usageLogs: number; proves: string }[] = [
		{
			shape: "OpenAI's error event",
			events: [
				text("partial"),
				completed(),
				{ type: "error", code: "server_error", message: "boom", param: null, sequence_number: 7 },
			],
			detail: "error (server_error): boom",
			usageLogs: 1,
			proves: "the usage retained before the error still reaches the log",
		},
		{
			shape: "LiteLLM's in-band error envelope",
			events: [text("partial"), { error: { code: "500", message: "upstream failed", type: "internal_server_error" } }],
			detail: "internal_server_error (500): upstream failed",
			usageLogs: 0,
			proves: "the text already out stands with no trailer behind it",
		},
	];
	for (const frame of errorFrames) {
		test(`${frame.shape} after text throws the classified stream error, and ${frame.proves}`, async () => {
			const h = harness();

			await assert.rejects(
				() => play(h, frame.events),
				(e: unknown) => {
					assert.ok(e instanceof RequestError, `expected a RequestError, got ${String(e)}`);
					assert.strictEqual(e.kind, "http");
					assert.ok(
						e.message.endsWith(`\n\nDetails: LiteLLM stream error ${frame.detail}`),
						`the frame's class and envelope fields ride the detail line: ${e.message}`
					);
					return true;
				}
			);

			assert.strictEqual(visibleTextOf(h.parts), "partial", "text emitted before the failure stands");
			assert.strictEqual(logsNamed(h, "Token usage").length, frame.usageLogs, "the retained usage reaches the log");
			assert.strictEqual(dataPartsOf(h.parts, "usage").length, 0, "a failed request has no trailers");
		});
	}

	test("an error event behind a [DONE] frame does not fail the reply, and decoding goes on past the frame", async () => {
		const h = harness();
		const frames = [
			...sseOf([text("done")]),
			"data: [DONE]\n\n",
			...sseOf([{ type: "error", code: "server_error", message: "late", param: null }, completed()]),
		];

		await h.stream.processStreamingResponse(sseStream(frames), new vscode.CancellationTokenSource().token);

		assert.strictEqual(visibleTextOf(h.parts), "done");
		assert.strictEqual(dataPartsOf(h.parts, "usage").length, 1, "the usage behind the frame still reached the trailer");
	});

	test("response.incomplete by the output limit turns an unparsable pending call into the output-limit error", async () => {
		const h = harness();

		await assert.rejects(
			() => play(h, [callAdded("fc_1", "lookup", 0), callArgs("fc_1", 0, '{"q":"unfin'), cutByOutputLimit()]),
			(e: unknown) => {
				assert.ok(e instanceof Error, `expected an Error, got ${String(e)}`);
				assert.ok(
					e.message.startsWith("The response hit the model's output limit in the middle of a tool call"),
					`the advice points at the output limit: ${e.message}`
				);
				return true;
			}
		);

		assert.strictEqual(toolCallsOf(h.parts).length, 0);
		assert.strictEqual(logsNamed(h, "Token usage").length, 1, "the emitter closed exactly once");
	});

	// Empty argument text stands in for no arguments only on a response that was not cut; under any cut, an unfinished
	// call with empty text is a cut call. Arguments the model actually sent stand under every end.
	const pendingCallEnds: [end: string, event: () => Event, args: string, outcome: RegExp | "runs"][] = [
		[
			"response.incomplete under content_filter",
			cutByContentFilter,
			"",
			/The server stopped this response in the middle of a tool call/,
		],
		["response.incomplete under max_output_tokens", cutByOutputLimit, "", /output limit in the middle of a tool call/],
		["response.completed", completed, "", "runs"],
		["response.incomplete under content_filter", cutByContentFilter, '{"q":"x"}', "runs"],
		["response.incomplete under max_output_tokens", cutByOutputLimit, '{"q":"x"}', "runs"],
	];
	for (const [end, event, args, outcome] of pendingCallEnds) {
		test(`a pending call with arguments ${JSON.stringify(args)} at EOF after ${end} ${outcome === "runs" ? "runs" : "is a cut call, never dispatched"}`, async () => {
			const h = harness();
			const deltas = args === "" ? [] : [callArgs("fc_1", 0, args)];
			const run = play(h, [callAdded("fc_1", "lookup", 0), ...deltas, event()]);

			if (outcome !== "runs") {
				await assert.rejects(run, outcome);
				assert.strictEqual(toolCallsOf(h.parts).length, 0, "nothing runs with arguments the model never sent");
				return;
			}
			await run;
			const expected: unknown = args === "" ? {} : JSON.parse(args);
			assert.deepStrictEqual(expectDefined(toolCallsOf(h.parts)[0]).input, expected, "the model's arguments stand");
		});
	}

	// A done item carries the server's verdict on its own call. "incomplete" is one the server cut short: the arguments
	// it carries are not what the model meant to send, so it never runs and counts toward the end-of-stream error like a
	// call the chat endpoint cuts under finish_reason "length".
	const doneStatuses: { status: string; args: string }[] = [
		{ status: "completed", args: '{"q":"x"}' },
		{ status: "incomplete", args: "" },
	];
	for (const { status, args } of doneStatuses) {
		test(`a function call whose done item says ${status} ${status === "incomplete" ? "is cut under the output limit, never emitted" : "runs"}`, async () => {
			const h = harness();
			const done: Event = {
				type: "response.output_item.done",
				output_index: 0,
				item: { ...callItem("fc_1", "lookup", args), status },
			};
			const run = play(h, [
				callAdded("fc_1", "lookup", 0),
				done,
				status === "incomplete" ? cutByOutputLimit() : completed(),
			]);

			if (status === "incomplete") {
				await assert.rejects(run, /output limit/);
				assert.strictEqual(toolCallsOf(h.parts).length, 0, "the cut call never reaches the host");
				assert.strictEqual(logsNamed(h, "Dropping incomplete tool call").length, 1);
				return;
			}
			await run;
			assert.deepStrictEqual(expectDefined(toolCallsOf(h.parts)[0]).input, { q: "x" });
		});
	}

	// An incomplete item under any end but the output limit is the server's cut: the message says so instead of calling
	// the arguments invalid JSON, which they are not.
	const serverCutEnds: [string, Event][] = [
		["response.incomplete under content_filter", cutByContentFilter()],
		["response.completed", completed()],
	];
	for (const [end, event] of serverCutEnds) {
		test(`a function call whose done item says incomplete, ended by ${end}, reports the server's cut, not invalid JSON`, async () => {
			const h = harness();
			const done: Event = {
				type: "response.output_item.done",
				output_index: 0,
				item: { ...callItem("fc_1", "lookup", ""), status: "incomplete" },
			};

			await assert.rejects(
				() => play(h, [callAdded("fc_1", "lookup", 0), done, event]),
				(e: unknown) => {
					assert.ok(e instanceof Error, `expected an Error, got ${String(e)}`);
					assert.match(e.message, /^The server stopped this response in the middle of a tool call/);
					assert.strictEqual(
						(e as { englishMessage?: string }).englishMessage,
						"Tool call flush failed at end of stream: the server cut 1 tool call(s) mid-arguments (output limit 0, server cut 1, invalid JSON 0)"
					);
					return true;
				}
			);
			assert.strictEqual(toolCallsOf(h.parts).length, 0, "the cut call never reaches the host");
			assert.strictEqual(logsNamed(h, "Dropping incomplete tool call").length, 1);
		});
	}

	test("response.incomplete under content_filter turns an unparsable pending call into the server-cut error, not the output-limit one", async () => {
		const h = harness();

		await assert.rejects(
			() => play(h, [callAdded("fc_1", "lookup", 0), callArgs("fc_1", 0, '{"q":"unfin'), cutByContentFilter()]),
			/The server stopped this response in the middle of a tool call/
		);

		assert.strictEqual(toolCallsOf(h.parts).length, 0);
		assert.strictEqual(logsNamed(h, "Dropping incomplete tool call").length, 1, "the drop logs under its cause");
		assert.strictEqual(logsNamed(h, "Invalid JSON for tool call").length, 0);
	});

	test("a reasonless response.incomplete still cuts a status-less terminal call: the event type says incomplete", async () => {
		const h = harness();
		const item = callItem("fc_1", "lookup", '{"q":"x"}');
		const end: Event = {
			type: "response.incomplete",
			response: { id: "resp_1", status: "incomplete", incomplete_details: null, output: [item], usage: USAGE },
		};

		await assert.rejects(
			() => play(h, [callAdded("fc_1", "lookup", 0), end]),
			/The server stopped this response in the middle of a tool call/
		);

		assert.strictEqual(toolCallsOf(h.parts).length, 0);
	});

	/** The terminal event with the Response's output array: the SDK defines the payload as a full Response. */
	function terminal(type: "response.completed" | "response.incomplete", output: Event[], reason?: string): Event {
		return {
			type,
			response: {
				id: "resp_1",
				status: type === "response.completed" ? "completed" : "incomplete",
				output,
				...(reason === undefined ? {} : { incomplete_details: { reason } }),
				usage: USAGE,
			},
		};
	}

	/** A message item ahead of the call, so the call's output_index is 1: the position in the terminal output array. */
	const MESSAGE_ITEM: Event = { type: "message", id: "msg_1", status: "completed", role: "assistant", content: [] };

	// A proxy can skip the per-item done event; the terminal payload still carries every item with its status, so a
	// call it marks incomplete never runs, and one it marks completed runs exactly once.
	const terminalCuts: [reason: string, message: RegExp][] = [
		["content_filter", /The server stopped this response in the middle of a tool call/],
		["max_output_tokens", /output limit in the middle of a tool call/],
	];
	for (const [reason, message] of terminalCuts) {
		test(`a call the terminal response.incomplete output marks incomplete under ${reason} is cut, never emitted, with no item-done event`, async () => {
			const h = harness();
			const item = { ...callItem("fc_1", "lookup", '{"q":"x"}'), status: "incomplete" };

			await assert.rejects(
				() =>
					play(h, [
						callAdded("fc_1", "lookup", 1),
						callArgs("fc_1", 1, '{"q":"x"}'),
						terminal("response.incomplete", [MESSAGE_ITEM, item], reason),
					]),
				message
			);

			assert.strictEqual(toolCallsOf(h.parts).length, 0, "the cut call never reaches the host");
			assert.strictEqual(logsNamed(h, "Dropping incomplete tool call").length, 1);
		});
	}

	// The arguments ride the done event or the terminal item alone, never a delta: without the terminal payload the
	// no-done case would run the call with {}.
	for (const itemDoneEventCame of [false, true]) {
		test(`a call the terminal response.completed output marks completed emits once, ${itemDoneEventCame ? "beside" : "without"} its item-done event`, async () => {
			const h = harness();
			const item = { ...callItem("fc_1", "lookup", '{"q":"x"}'), status: "completed" };
			const done: Event = { type: "response.output_item.done", output_index: 1, item };

			await play(h, [
				callAdded("fc_1", "lookup", 1),
				...(itemDoneEventCame ? [done] : []),
				terminal("response.completed", [MESSAGE_ITEM, item]),
			]);

			assert.strictEqual(toolCallsOf(h.parts).length, 1);
			assert.deepStrictEqual(expectDefined(toolCallsOf(h.parts)[0]).input, { q: "x" });
		});
	}

	test("a terminal output ordered unlike the stream still emits every completed call: items reconcile by identity, never by a retired index", async () => {
		const h = harness();
		const a = { ...callItem("fc_a", "alpha", '{"n":1}'), status: "completed" };
		const b = { ...callItem("fc_b", "beta", '{"n":2}'), status: "completed" };

		await play(h, [
			callAdded("fc_a", "alpha", 0),
			callDone("fc_a", "alpha", 0, '{"n":1}'),
			callAdded("fc_b", "beta", 1),
			callArgs("fc_b", 1, '{"n":2}'),
			terminal("response.completed", [b, a]),
		]);

		assert.deepStrictEqual(
			toolCallsOf(h.parts).map((call) => [call.name, call.input]),
			[
				["alpha", { n: 1 }],
				["beta", { n: 2 }],
			]
		);
	});

	test("a terminal-only call beside another call's open index gets its own record: identity decides, the position reaches only an orphan", async () => {
		const h = harness();
		const a = { ...callItem("fc_a", "alpha", '{"n":1}'), status: "completed" };
		const b = { ...callItem("fc_b", "beta", '{"n":2}'), status: "completed" };

		await play(h, [callAdded("fc_a", "alpha", 0), terminal("response.completed", [b, a])]);

		assert.deepStrictEqual(
			toolCallsOf(h.parts).map((call) => [call.name, call.input]),
			[
				["beta", { n: 2 }],
				["alpha", { n: 1 }],
			]
		);
	});

	test("a terminal item retires the index-only leftovers of a call its done event settled without an index", async () => {
		const h = harness();
		const item = { ...callItem("fc_1", "lookup", '{"q":"x"}'), status: "completed" };
		const doneWithoutIndex: Event = { type: "response.output_item.done", item };

		await play(h, [callArgsByIndex(0, '{"q":"x"}'), doneWithoutIndex, terminal("response.completed", [item])]);

		assert.deepStrictEqual(
			toolCallsOf(h.parts).map((call) => [call.name, call.input]),
			[["lookup", { q: "x" }]],
			"one call, not a second unknown_tool twin from the index-only record"
		);
	});

	test("a terminal item still in_progress is a cut: nothing runs, and the output limit names the error", async () => {
		const h = harness();
		const item = { ...callItem("fc_1", "lookup", ""), status: "in_progress" };

		await assert.rejects(
			() =>
				play(h, [
					callAdded("fc_1", "lookup", 1),
					terminal("response.incomplete", [MESSAGE_ITEM, item], "max_output_tokens"),
				]),
			/output limit in the middle of a tool call/
		);

		assert.strictEqual(toolCallsOf(h.parts).length, 0, "no call runs with arguments the model never sent");
	});

	test("a terminal item settles deltas known by output_index alone: its position in the output array is that index", async () => {
		const h = harness();
		const item = { ...callItem("fc_1", "lookup", '{"q":"x"}'), status: "completed" };

		await play(h, [callArgsByIndex(1, '{"q":"x"}'), terminal("response.completed", [MESSAGE_ITEM, item])]);

		assert.strictEqual(toolCallsOf(h.parts).length, 1, "one call, not the terminal item plus the index-only leftovers");
		assert.deepStrictEqual(expectDefined(toolCallsOf(h.parts)[0]).input, { q: "x" });
	});

	// The SDK makes a function call's status optional, and a proxy may put in_progress on the done event. Over empty
	// arguments neither is the server's verdict: the call waits, and the terminal payload's mark on the same item
	// decides. completed is the verdict, so the call runs on the done event and the terminal mark finds it settled.
	const doneItemVerdicts: { status: string | undefined; runs: Record<string, unknown> | undefined }[] = [
		{ status: undefined, runs: undefined },
		{ status: "in_progress", runs: undefined },
		{ status: "completed", runs: {} },
	];
	for (const { status, runs } of doneItemVerdicts) {
		const outcome = runs === undefined ? "waits for the verdict and is cut" : "ran on the done event and stays run";
		test(`a done item with ${status ?? "no status"} over empty arguments, then the terminal item marked incomplete: the call ${outcome}`, async () => {
			const h = harness();
			const done: Event = {
				type: "response.output_item.done",
				output_index: 0,
				item: { ...callItem("fc_1", "lookup", ""), ...(status === undefined ? {} : { status }) },
			};
			const cut = { ...callItem("fc_1", "lookup", ""), status: "incomplete" };
			const run = play(h, [
				callAdded("fc_1", "lookup", 0),
				done,
				terminal("response.incomplete", [cut], "max_output_tokens"),
			]);

			if (runs === undefined) {
				await assert.rejects(run, /output limit in the middle of a tool call/);
				assert.strictEqual(
					toolCallsOf(h.parts).length,
					0,
					"the done event settled nothing, so the verdict reached the call"
				);
				assert.strictEqual(logsNamed(h, "Dropping incomplete tool call").length, 1);
				return;
			}
			await run;
			assert.deepStrictEqual(
				toolCallsOf(h.parts).map((call) => call.input),
				[runs],
				"the completed done event ran it; the terminal mark finds the item settled"
			);
		});
	}

	test("a done item still in_progress over parseable arguments, with no terminal verdict on it, runs at EOF, behind the text after it", async () => {
		const h = harness();
		const done: Event = {
			type: "response.output_item.done",
			output_index: 0,
			item: { ...callItem("fc_1", "lookup", '{"q":"x"}'), status: "in_progress" },
		};

		await play(h, [callAdded("fc_1", "lookup", 0), done, text("later"), completed()]);

		assert.deepStrictEqual(
			eventSequenceOf(h.parts),
			["text:later ", "tool:lookup"],
			"the flush ran it after the text, not the done event before it"
		);
		assert.deepStrictEqual(expectDefined(toolCallsOf(h.parts)[0]).input, { q: "x" });
	});

	test("a status-less done item with no key at all, over empty arguments, runs at once: no later event can reach it", async () => {
		const h = harness();
		const keylessDone: Event = {
			type: "response.output_item.done",
			item: { type: "function_call", name: "lookup", arguments: "" },
		};

		await play(h, [keylessDone, text("later"), completed()]);

		assert.deepStrictEqual(
			eventSequenceOf(h.parts),
			["tool:lookup", "text:later"],
			"the done item ran it, not the flush"
		);
		assert.deepStrictEqual(expectDefined(toolCallsOf(h.parts)[0]).input, {});
	});

	test("a late repeat of a retired item binds the keys it adds, so a terminal item naming the item by that call_id alone is the same item", async () => {
		const h = harness();
		const doneById: Event = {
			type: "response.output_item.done",
			item: { type: "function_call", id: "fc_a", name: "alpha", arguments: '{"n":1}' },
		};
		const repeatWithCallId: Event = {
			type: "response.output_item.done",
			output_index: 1,
			item: { type: "function_call", id: "fc_a", call_id: "call_a", name: "alpha", arguments: '{"n":1}' },
		};
		const terminalByCallId = {
			type: "function_call",
			call_id: "call_a",
			name: "alpha",
			arguments: '{"n":1}',
			status: "completed",
		};

		await play(h, [doneById, repeatWithCallId, terminal("response.completed", [terminalByCallId])]);

		assert.deepStrictEqual(
			toolCallsOf(h.parts).map((call) => [call.name, call.input]),
			[["alpha", { n: 1 }]],
			"one call: the repeat's call_id reaches the retired record, not a fresh one"
		);
	});

	// beta's bytes stream under index 0 alone, alpha's identity under index 1, and the terminal array puts alpha at 0.
	// The position reaches an orphan only for an item the stream never placed: alpha was placed at 1, so the orphan at
	// 0 is not its and flushes under no name at EOF, since beta's terminal item sits at 1. With beta at 0, it is beta's.
	const ALPHA_ITEM = { ...callItem("fc_a", "alpha", '{"n":1}'), status: "completed" };
	const BETA_ITEM = { ...callItem("fc_b", "beta", ""), status: "completed" };
	const BETA_BYTES_AT_0 = callArgsByIndex(0, '{"n":2}');
	const orphanBesideIdentity: { shape: string; events: Event[]; calls: [string, Record<string, unknown>][] }[] = [
		{
			shape: "alpha still open, terminal [alpha, beta]",
			events: [BETA_BYTES_AT_0, callAdded("fc_a", "alpha", 1), terminal("response.completed", [ALPHA_ITEM, BETA_ITEM])],
			calls: [
				["alpha", { n: 1 }],
				["beta", {}],
				["unknown_tool", { n: 2 }],
			],
		},
		{
			shape: "alpha settled by its done event, terminal [alpha, beta]",
			events: [
				BETA_BYTES_AT_0,
				callAdded("fc_a", "alpha", 1),
				callDone("fc_a", "alpha", 1, '{"n":1}'),
				terminal("response.completed", [ALPHA_ITEM, BETA_ITEM]),
			],
			calls: [
				["alpha", { n: 1 }],
				["beta", {}],
				["unknown_tool", { n: 2 }],
			],
		},
		{
			shape: "alpha settled by a done event without an index, placed at 1 by a repeat, terminal [alpha, beta]",
			events: [
				BETA_BYTES_AT_0,
				{ type: "response.output_item.done", item: callItem("fc_a", "alpha", '{"n":1}') },
				callDone("fc_a", "alpha", 1, '{"n":1}'),
				terminal("response.completed", [ALPHA_ITEM, BETA_ITEM]),
			],
			calls: [
				["alpha", { n: 1 }],
				["beta", {}],
				["unknown_tool", { n: 2 }],
			],
		},
		{
			shape: "alpha still open, terminal [beta, alpha]",
			events: [BETA_BYTES_AT_0, callAdded("fc_a", "alpha", 1), terminal("response.completed", [BETA_ITEM, ALPHA_ITEM])],
			calls: [
				["beta", { n: 2 }],
				["alpha", { n: 1 }],
			],
		},
	];
	for (const row of orphanBesideIdentity) {
		test(`the orphan at index 0 goes to the terminal item there only when the stream never placed that item: ${row.shape}`, async () => {
			const h = harness();

			await play(h, row.events);

			assert.deepStrictEqual(
				toolCallsOf(h.parts).map((call) => [call.name, call.input]),
				row.calls
			);
		});
	}

	test("each dropped call keeps its cause: the message names the server's cut, the mirror carries every count", async () => {
		const h = harness();
		const broken: Event = {
			type: "response.output_item.done",
			output_index: 0,
			item: { ...callItem("fc_1", "lookup", "{not json"), status: "completed" },
		};
		const cut: Event = {
			type: "response.output_item.done",
			output_index: 1,
			item: { ...callItem("fc_2", "lookup", ""), status: "incomplete" },
		};

		await assert.rejects(
			() =>
				play(h, [callAdded("fc_1", "lookup", 0), broken, callAdded("fc_2", "lookup", 1), cut, cutByContentFilter()]),
			(e: unknown) => {
				assert.ok(e instanceof Error, `expected an Error, got ${String(e)}`);
				assert.match(e.message, /the server cut 1 tool call off mid-arguments/);
				assert.strictEqual(
					(e as { englishMessage?: string }).englishMessage,
					"Tool call flush failed at end of stream: the server cut 1 tool call(s) mid-arguments (output limit 0, server cut 1, invalid JSON 1)"
				);
				return true;
			}
		);
		assert.strictEqual(toolCallsOf(h.parts).length, 0);
	});

	test("usage from response.completed reaches the usage trailer under the chat keys", async () => {
		const h = harness();

		await play(h, [text("ok"), completed()]);

		const usages = dataPartsOf(h.parts, "usage").map(
			(part) => JSON.parse(new TextDecoder().decode(part.data)) as Record<string, unknown>
		);
		assert.deepStrictEqual(usages, [
			{
				prompt_tokens: 120,
				completion_tokens: 80,
				total_tokens: 200,
				prompt_tokens_details: { cached_tokens: 30 },
				completion_tokens_details: { reasoning_tokens: 10 },
			},
		]);
		assert.deepStrictEqual(
			logsNamed(h, "Token usage").map((line) => line.data),
			[
				{
					prompt_tokens: 120,
					completion_tokens: 80,
					total_tokens: 200,
					"prompt_tokens_details.cached_tokens": 30,
					"completion_tokens_details.reasoning_tokens": 10,
				},
			]
		);
	});

	test("a url_citation annotation becomes the Sources trailer", async () => {
		const h = harness();

		await play(h, [
			text("See"),
			{
				type: "response.output_text.annotation.added",
				item_id: "msg_1",
				output_index: 0,
				content_index: 0,
				annotation_index: 0,
				annotation: {
					type: "url_citation",
					url: "https://example.com/doc",
					title: "Doc",
					start_index: 0,
					end_index: 3,
				},
			},
			completed(),
		]);

		assert.strictEqual(visibleTextOf(h.parts), "See\n\nSources:\n- [Doc](https://example.com/doc)");
	});

	test("cancellation mid-stream emits nothing further and throws nothing", async () => {
		const h = harness();
		const source = new vscode.CancellationTokenSource();
		const encoder = new TextEncoder();
		const chunks = [
			sseOf([text("partial"), callAdded("fc_1", "lookup", 1), callArgs("fc_1", 1, '{"q":')]).join(""),
			sseOf([callArgsDone("fc_1", 1, '{"q":"x"}'), callDone("fc_1", "lookup", 1, '{"q":"x"}'), completed()]).join(""),
		];
		let pulled = 0;
		const body = new ReadableStream<Uint8Array>({
			pull(controller) {
				const chunk = chunks[pulled];
				pulled += 1;
				if (chunk === undefined) {
					controller.close();
					return;
				}
				controller.enqueue(encoder.encode(chunk));
				if (pulled === 1) {
					source.cancel();
				}
			},
		});

		await h.stream.processStreamingResponse(body, source.token);

		assert.strictEqual(
			visibleTextOf(h.parts),
			"",
			"the frames a read buffered behind the cancel stay undispatched: the token is checked before each one"
		);
		assert.strictEqual(toolCallsOf(h.parts).length, 0, "the pending call is dropped, not flushed");
		assert.strictEqual(logsNamed(h, "Invalid JSON for tool call").length, 0, "dropped silently");
		assert.strictEqual(dataPartsOf(h.parts, "usage").length, 0);
	});

	/** The terminal payload alone carries the call, so one read can buffer it behind the text delta. */
	const TERMINAL_LOOKUP = terminal("response.completed", [{ ...callItem("fc_1", "lookup", ""), status: "completed" }]);
	const isTextPart = (part: vscode.LanguageModelResponsePart): boolean => part instanceof vscode.LanguageModelTextPart;
	const isToolCallPart = (part: vscode.LanguageModelResponsePart): boolean =>
		part instanceof vscode.LanguageModelToolCallPart;
	// A user's stop lands as a cancel inside the progress callback: between two parts one read, one terminal payload,
	// or one EOF flush produces, and inside the spacer before the first call. The emitter drops every part from then
	// on, whichever site asked for it; the decoder checks nothing per site.
	const cancelsFromCallback: {
		shape: string;
		reads: Event[][];
		cancelOn: (part: vscode.LanguageModelResponsePart) => boolean;
		text: string;
		calls: string[];
	}[] = [
		{
			shape: "the text delta, a second delta and the terminal call in the same read",
			reads: [[text("partial"), text(" more"), TERMINAL_LOOKUP]],
			cancelOn: isTextPart,
			text: "partial",
			calls: [],
		},
		{
			shape: "the text delta, the terminal call in the next read",
			reads: [[text("partial")], [TERMINAL_LOOKUP]],
			cancelOn: isTextPart,
			text: "partial",
			calls: [],
		},
		{
			shape: "the spacer before the first call, which the terminal payload alone carries",
			reads: [[text("partial"), TERMINAL_LOOKUP]],
			cancelOn: (part) => part instanceof vscode.LanguageModelTextPart && part.value === " ",
			text: "partial ",
			calls: [],
		},
		{
			shape: "the first of two calls one terminal payload settles, the second unparsable",
			reads: [
				[terminal("response.completed", [ALPHA_ITEM, { ...callItem("fc_b", "beta", '{"q":'), status: "completed" }])],
			],
			cancelOn: isToolCallPart,
			text: "",
			calls: ["alpha"],
		},
		{
			shape: "the first of two pending calls the EOF flush runs",
			reads: [
				[
					callAdded("fc_a", "alpha", 0),
					callArgs("fc_a", 0, '{"n":1}'),
					callAdded("fc_b", "beta", 1),
					callArgs("fc_b", 1, '{"n":2}'),
					completed(),
				],
			],
			cancelOn: isToolCallPart,
			text: "",
			calls: ["alpha"],
		},
	];
	for (const row of cancelsFromCallback) {
		test(`a cancel from the progress callback on ${row.shape} lets nothing more reach the host`, async () => {
			const source = new vscode.CancellationTokenSource();
			const h = harness({
				onPart: (part) => {
					if (row.cancelOn(part)) {
						source.cancel();
					}
				},
			});
			const chunks = row.reads.map((events) => sseOf(events).join(""));

			await h.stream.processStreamingResponse(sseStream(chunks), source.token);

			assert.strictEqual(visibleTextOf(h.parts), row.text, "nothing past the part the host cancelled on");
			assert.deepStrictEqual(
				toolCallsOf(h.parts).map((call) => call.name),
				row.calls
			);
			assert.strictEqual(dataPartsOf(h.parts, "usage").length, 0, "a cancelled request has no trailers");
			assert.strictEqual(
				logsNamed(h, "Invalid JSON for tool call").length,
				0,
				"the calls behind the cancel are not logged as drops"
			);
		});
	}

	test("a cancel from the text's progress callback leaves the pending call unflushed at EOF: no part, no drop log, no flush error", async () => {
		// The flush would log the unparsable leftovers as a drop, as the chat decoder does; here a cancelled request's
		// end is silence.
		const source = new vscode.CancellationTokenSource();
		const h = harness({
			onPart: (part) => {
				if (isTextPart(part)) {
					source.cancel();
				}
			},
		});
		const frames = sseOf([callAdded("fc_1", "lookup", 0), callArgs("fc_1", 0, '{"q":'), text("partial")]);

		await h.stream.processStreamingResponse(sseStream(frames), source.token);

		assert.strictEqual(visibleTextOf(h.parts), "partial");
		assert.strictEqual(toolCallsOf(h.parts).length, 0);
		assert.strictEqual(logsNamed(h, "Invalid JSON for tool call").length, 0, "the pending call is dropped unlogged");
		assert.strictEqual(dataPartsOf(h.parts, "usage").length, 0);
	});

	// The format names the bytes, in the SDK's vocabulary (png, webp, jpeg, gif, svg); an absent one is the tool's
	// documented default, png. svg rides as image/svg+xml, the mime the chat decoder's image gate admits too. Each row's
	// bytes are its own format's opening; the decoder never sniffs them.
	const PNG_SIGNATURE = Uint8Array.from([137, 80, 78, 71, 13, 10]);
	const imageFormats: { format: string | undefined; mime: string; bytes: Uint8Array }[] = [
		{ format: "png", mime: "image/png", bytes: PNG_SIGNATURE },
		{ format: undefined, mime: "image/png", bytes: PNG_SIGNATURE },
		{ format: "gif", mime: "image/gif", bytes: new TextEncoder().encode("GIF89a") },
		{
			format: "svg",
			mime: "image/svg+xml",
			bytes: new TextEncoder().encode("<svg xmlns='http://www.w3.org/2000/svg'/>"),
		},
	];
	for (const { format, mime, bytes } of imageFormats) {
		test(`an image_generation_call item ${format === undefined ? "without a format" : `in ${format}`} becomes one ${mime} DataPart`, async () => {
			const h = harness();

			await play(h, [imageDone("ig_1", Buffer.from(bytes).toString("base64"), format), completed()]);

			const images = dataPartsOf(h.parts, mime);
			assert.strictEqual(images.length, 1);
			assert.deepStrictEqual(Array.from(expectDefined(images[0]).data), Array.from(bytes));
		});
	}

	test("a megabyte-scale image result decodes into one DataPart instead of overflowing V8's regex stack", async () => {
		// Guards V8, the extension host's engine: bun's JavaScriptCore decoded this payload with the old regex too, so this
		// suite is the one that can fail. The quartet regex decodeBase64Strict once used overflowed V8's backtrack stack on
		// a 4.7 MB image (6.3 million base64 characters, a size the image tool's larger outputs reach) and aborted the reply.
		const h = harness();
		const bytes = new Uint8Array(4_721_124);
		for (let i = 0; i < bytes.length; i += 1) {
			bytes[i] = i % 251;
		}

		await play(h, [imageDone("ig_1", Buffer.from(bytes).toString("base64"), "png"), completed()]);

		const images = dataPartsOf(h.parts, "image/png");
		assert.strictEqual(images.length, 1);
		assert.strictEqual(expectDefined(images[0]).data.length, bytes.length);
	});

	test("undecodable, unmapped, or non-string image formats are skipped with one log per request", async () => {
		const h = harness();

		await play(h, [
			imageDone("ig_1", "%%%", "png"),
			imageDone("ig_2", "AAAA", "bmp"),
			imageDone("ig_4", "AAAA", "constructor"),
			{
				type: "response.output_item.done",
				output_index: 1,
				item: { type: "image_generation_call", id: "ig_3", result: "AAAA", output_format: 1 },
			},
			completed(),
		]);

		assert.strictEqual(h.parts.filter((p) => p instanceof FakeDataPart && p.mimeType !== "usage").length, 0);
		assert.strictEqual(logsNamed(h, "Skipping generated image: undecodable result or unsupported format").length, 1);
	});

	test("lifecycle events are ignored and counted once, never named", async () => {
		const h = harness();

		await play(h, [
			{ type: "response.created", response: { id: "resp_1" } },
			{ type: "response.in_progress", response: { id: "resp_1" } },
			{
				type: "response.output_item.added",
				output_index: 0,
				item: { type: "message", id: "msg_1", role: "assistant" },
			},
			{ type: "response.content_part.added", item_id: "msg_1", output_index: 0, content_index: 0 },
			text("hi"),
			{ type: "response.output_text.done", item_id: "msg_1", output_index: 0, content_index: 0, text: "hi" },
			{ type: "response.content_part.done", item_id: "msg_1", output_index: 0, content_index: 0 },
			{ type: "response.output_item.done", output_index: 0, item: { type: "message", id: "msg_1", role: "assistant" } },
			completed(),
		]);

		assert.strictEqual(visibleTextOf(h.parts), "hi");
		assert.deepStrictEqual(
			logsNamed(h, "Ignoring unhandled Responses events").map((line) => line.data),
			[{ count: 7 }]
		);
		assert.ok(!JSON.stringify(h.logs).includes("response.created"), "event type strings never reach the logs");
	});
});
