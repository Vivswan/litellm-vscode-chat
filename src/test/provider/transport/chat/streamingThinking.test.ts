import * as assert from "node:assert";
import type * as vscode from "vscode";
import { StreamProcessor } from "../../../../provider/transport/chat/processor";
import type { ChatCompletionChunk } from "../../../../provider/transport/chat/wire";
import type { ThinkingPartCtor } from "../../../../shared/conversion/thinkingPart";
import { resetThinkingPartLogOnce } from "../../../../shared/conversion/thinkingPart";
import { expectDefined, NEVER_TIMER } from "../../../pureHelpers";
import { collector, idSource, playChunks, visibleTextOf } from "./streamingHelpers";

/** The deltas, then the end of the stream: reasoning waits in the emitter for the flush the transport loop's EOF runs. */
function play(stream: StreamProcessor, chunks: ChatCompletionChunk[]): void {
	for (const chunk of chunks) {
		stream.processDelta(chunk);
	}
	stream.endOfStream();
}

suite("provider/streaming thinking parts", () => {
	class FakeThinkingPart {
		constructor(
			public text: string,
			public id?: string,
			public metadata?: unknown
		) {}
	}
	const fakeCtor = FakeThinkingPart as unknown as ThinkingPartCtor;

	test("structured thinking object emits a thinking part", async () => {
		const { parts, progress } = collector();
		const stream = new StreamProcessor(idSource(), () => {}, progress, { partCtor: fakeCtor });

		play(stream, [{ choices: [{ delta: { thinking: { text: "deep", id: "t1" } } }] }]);

		assert.equal(parts.length, 1);
		const part = parts[0] as unknown as FakeThinkingPart;
		assert.ok(part instanceof FakeThinkingPart);
		assert.equal(part.text, "deep");
		assert.equal(part.id, "t1");
	});

	test("reasoning_content string emits a thinking part", async () => {
		const { parts, progress } = collector();
		const stream = new StreamProcessor(idSource(), () => {}, progress, { partCtor: fakeCtor });

		play(stream, [{ choices: [{ delta: { reasoning_content: "steps" } }] }]);

		assert.equal(parts.length, 1);
		assert.equal((parts[0] as unknown as FakeThinkingPart).text, "steps");
	});

	test("reasoning string emits a thinking part", async () => {
		const { parts, progress } = collector();
		const stream = new StreamProcessor(idSource(), () => {}, progress, { partCtor: fakeCtor });

		play(stream, [{ choices: [{ delta: { reasoning: "why" } }] }]);

		assert.equal(parts.length, 1);
		assert.equal((parts[0] as unknown as FakeThinkingPart).text, "why");
	});

	for (const { shape, beside } of [
		{ shape: "bare", beside: {} },
		{ shape: "beside an empty content string", beside: { content: "" } },
	]) {
		test(`a turn of 11k small reasoning deltas, ${shape}, reaches the host in fewer thinking parts than the Agent Host's backlog holds, the text whole`, async () => {
			// #752: about 11k five-character reasoning_content deltas in one turn, one thinking part each, overflowed the
			// Agent Host's 1024-message channel backlog (VS Code 1.151.1, agentHostChannelDelivery.ts
			// maximumQueueLength). The whole turn must fit that backlog even undrained, and the empty content string
			// some backends send beside every reasoning delta must not count as content. The timer never fires, so
			// the count is the size bound's.
			const { parts, progress } = collector();
			const stream = new StreamProcessor(idSource(), () => {}, progress, { partCtor: fakeCtor, timer: NEVER_TIMER });
			const delta = "abcde";
			const deltas = 11_000;
			const chunks: unknown[] = Array.from({ length: deltas }, () => ({
				choices: [{ delta: { reasoning_content: delta, ...beside } }],
			}));
			chunks.push({ choices: [{ delta: {}, finish_reason: "stop" }] });

			await playChunks(stream, chunks);

			const thinking = parts.filter((p) => p instanceof FakeThinkingPart) as unknown as FakeThinkingPart[];
			assert.strictEqual(thinking.length, parts.length, "nothing but thinking parts went out");
			assert.ok(
				thinking.length < 1024,
				`${thinking.length} thinking parts for ${deltas} deltas still overflow the backlog`
			);
			assert.strictEqual(thinking.map((p) => p.text).join(""), delta.repeat(deltas));
			assert.deepStrictEqual(
				thinking.map((p) => [p.id, p.metadata]),
				thinking.map(() => [undefined, undefined]),
				"no id or metadata is minted for deltas that carried none"
			);
		});
	}

	for (const { shape, opening, closing } of [
		{
			shape: "structured",
			opening: { tool_calls: [{ index: 0, id: "call_1", function: { name: "write_file", arguments: '{"path":' } }] },
			closing: { tool_calls: [{ index: 0, function: { arguments: '"a.txt"}' } }] },
		},
		{
			shape: "text",
			opening: { content: '<|tool_call_begin|>write_file<|tool_call_argument_begin|>{"path":' },
			closing: { content: '"a.txt"}<|tool_call_end|>' },
		},
	]) {
		test(`a ${shape} tool call opening after reasoning flushes the pending part before its arguments finish`, async () => {
			// In agent mode the model reasons, then streams a long tool call; the reasoning must show as the call opens,
			// not when its arguments close.
			const { parts, progress } = collector();
			const stream = new StreamProcessor(idSource(), () => {}, progress, { partCtor: fakeCtor, timer: NEVER_TIMER });

			stream.processDelta({ choices: [{ delta: { reasoning_content: "plan" } }] });
			stream.processDelta({ choices: [{ delta: opening }] });
			assert.deepStrictEqual(
				parts.map((p) => (p instanceof FakeThinkingPart ? `thinking:${p.text}` : "other")),
				["thinking:plan"],
				"the reasoning went out as the call opened, its arguments still streaming"
			);

			stream.processDelta({ choices: [{ delta: closing }] });
			stream.endOfStream();

			assert.deepStrictEqual(
				parts.map((p) =>
					p instanceof FakeThinkingPart ? `thinking:${p.text}` : `tool:${(p as vscode.LanguageModelToolCallPart).name}`
				),
				["thinking:plan", "tool:write_file"]
			);
		});
	}

	test("a throwing thinking constructor is logged and text in the same delta still emits", async () => {
		const logs: string[] = [];
		const throwingCtor = class {
			constructor() {
				throw new Error("boom");
			}
		} as unknown as ThinkingPartCtor;
		const { parts, progress } = collector();
		const stream = new StreamProcessor(idSource(), (msg) => logs.push(msg), progress, {
			partCtor: throwingCtor,
			timer: NEVER_TIMER,
		});

		stream.processDelta({ choices: [{ delta: { thinking: "x", content: "visible" } }] });

		assert.ok(
			logs.some((l) => l.includes("Failed to construct thinking part")),
			"Constructor failure must be logged"
		);
		assert.equal(visibleTextOf(parts), "visible");
	});

	test("no thinking part is emitted when the constructor is unavailable", async () => {
		const { parts, progress } = collector();
		const stream = new StreamProcessor(idSource(), () => {}, progress, { partCtor: null });

		stream.processDelta({ choices: [{ delta: { reasoning_content: "hidden" } }] });

		assert.equal(parts.length, 0);
	});

	test("a thinking block wins over its duplicate reasoning_content, its signature intact", async () => {
		const { parts, progress } = collector();
		const stream = new StreamProcessor(idSource(), () => {}, progress, { partCtor: fakeCtor });

		play(stream, [
			{
				choices: [
					{
						delta: {
							reasoning_content: "step one",
							thinking_blocks: [{ type: "thinking", thinking: "step one", signature: "sig-1" }],
						},
					},
				],
			},
		]);

		assert.equal(parts.length, 1, "The block and reasoning_content carry the same text; only the block may emit");
		const part = parts[0] as unknown as FakeThinkingPart;
		assert.equal(part.text, "step one");
		assert.deepEqual(part.metadata, { type: "thinking", signature: "sig-1" });
	});

	test("a redacted thinking block emits an empty-text part carrying the opaque data", async () => {
		const { parts, progress } = collector();
		const stream = new StreamProcessor(idSource(), () => {}, progress, { partCtor: fakeCtor });

		play(stream, [{ choices: [{ delta: { thinking_blocks: [{ type: "redacted_thinking", data: "opaque" }] } }] }]);

		assert.equal(parts.length, 1);
		const part = parts[0] as unknown as FakeThinkingPart;
		assert.equal(part.text, "");
		assert.deepEqual(part.metadata, { type: "redacted_thinking", data: "opaque" });
	});

	test("an empty choice-level thinking string does not suppress populated delta thinking", async () => {
		const { parts, progress } = collector();
		const stream = new StreamProcessor(idSource(), () => {}, progress, { partCtor: fakeCtor });

		play(stream, [{ choices: [{ thinking: "", delta: { thinking: "deep" } }] }]);

		assert.equal(parts.length, 1);
		assert.equal((parts[0] as unknown as FakeThinkingPart).text, "deep");
	});

	test("an empty reasoning_content does not suppress populated reasoning", async () => {
		const { parts, progress } = collector();
		const stream = new StreamProcessor(idSource(), () => {}, progress, { partCtor: fakeCtor });

		play(stream, [{ choices: [{ delta: { reasoning_content: "", reasoning: "why" } }] }]);

		assert.equal(parts.length, 1);
		assert.equal((parts[0] as unknown as FakeThinkingPart).text, "why");
	});

	test("contentless thinking_blocks do not suppress populated reasoning_content", async () => {
		const { parts, progress } = collector();
		const stream = new StreamProcessor(idSource(), () => {}, progress, { partCtor: fakeCtor });

		play(stream, [{ choices: [{ delta: { thinking_blocks: [{}], reasoning_content: "steps" } }] }]);

		assert.equal(parts.length, 1);
		assert.equal((parts[0] as unknown as FakeThinkingPart).text, "steps");
	});
});

suite("provider/streaming thinking part pass-through", () => {
	class FakeThinkingPart {
		constructor(
			public text: string,
			public id?: string,
			public metadata?: unknown
		) {}
	}
	const fakeCtor = FakeThinkingPart as unknown as ThinkingPartCtor;

	setup(() => resetThinkingPartLogOnce());
	teardown(() => resetThinkingPartLogOnce());

	function thinkingPartsOf(parts: vscode.LanguageModelResponsePart[]): FakeThinkingPart[] {
		return parts.filter((p) => p instanceof FakeThinkingPart) as unknown as FakeThinkingPart[];
	}

	test("wire-provided ids pass through untouched, and a new id starts a new part", async () => {
		const { parts, progress } = collector();
		const stream = new StreamProcessor(idSource(), () => {}, progress, { partCtor: fakeCtor, timer: NEVER_TIMER });

		play(stream, [
			{ choices: [{ delta: { thinking: { text: "a1", id: "wire-a" } } }] },
			{ choices: [{ delta: { thinking: { text: "a2", id: "wire-a" } } }] },
			{ choices: [{ delta: { thinking: { text: "b1", id: "wire-b" } } }] },
		]);

		assert.deepEqual(
			thinkingPartsOf(parts).map((p) => [p.text, p.id]),
			[
				["a1a2", "wire-a"],
				["b1", "wire-b"],
			]
		);
	});

	test("id-less thinking deltas emit with no id, merged whichever key carried them", async () => {
		const { parts, progress } = collector();
		const stream = new StreamProcessor(idSource(), () => {}, progress, { partCtor: fakeCtor, timer: NEVER_TIMER });

		play(stream, [
			{ choices: [{ delta: { reasoning_content: "step one " } }] },
			{ choices: [{ delta: { reasoning: "step two " } }] },
			{ choices: [{ delta: { thinking_blocks: [{ type: "thinking", thinking: "three" }] } }] },
		]);

		assert.deepEqual(
			thinkingPartsOf(parts).map((p) => [p.text, p.id]),
			[["step one step two three", undefined]]
		);
	});

	test("an empty-text signature part is emitted, not dropped: the host treats empty chunks as thinking separators", async () => {
		const { parts, progress } = collector();
		const stream = new StreamProcessor(idSource(), () => {}, progress, { partCtor: fakeCtor });

		play(stream, [{ choices: [{ delta: { thinking_blocks: [{ type: "thinking", signature: "sig-2" }] } }] }]);

		const emitted = thinkingPartsOf(parts);
		assert.equal(emitted.length, 1);
		assert.equal(expectDefined(emitted[0]).text, "");
		assert.equal(expectDefined(emitted[0]).id, undefined);
		assert.deepEqual(expectDefined(emitted[0]).metadata, { type: "thinking", signature: "sig-2" });
	});

	test("signature and redacted metadata pass through emission byte-identical, with no minted id", async () => {
		const { parts, progress } = collector();
		const stream = new StreamProcessor(idSource(), () => {}, progress, { partCtor: fakeCtor });

		play(stream, [
			{ choices: [{ delta: { thinking_blocks: [{ type: "thinking", thinking: "final", signature: "sig-1" }] } }] },
			{ choices: [{ delta: { thinking_blocks: [{ type: "redacted_thinking", data: "opaque" }] } }] },
		]);

		const emitted = thinkingPartsOf(parts);
		assert.equal(emitted.length, 2);
		assert.deepEqual(
			emitted.map((p) => ({ id: p.id, metadata: p.metadata })),
			[
				{ id: undefined, metadata: { type: "thinking", signature: "sig-1" } },
				{ id: undefined, metadata: { type: "redacted_thinking", data: "opaque" } },
			]
		);
	});

	test("a missing thinking class is logged once across processors and reasoning is dropped", async () => {
		const logs: string[] = [];
		const { parts, progress } = collector();
		const first = new StreamProcessor(idSource(), (msg) => logs.push(msg), progress, { partCtor: null });
		const second = new StreamProcessor(idSource(), (msg) => logs.push(msg), progress, { partCtor: null });

		first.processDelta({ choices: [{ delta: { reasoning_content: "hidden" } }] });
		first.processDelta({ choices: [{ delta: { reasoning_content: "still hidden" } }] });
		second.processDelta({ choices: [{ delta: { reasoning: "also hidden" } }] });

		assert.equal(parts.length, 0, "Reasoning must be dropped, not emitted as text");
		assert.deepEqual(logs, ["Host does not support thinking parts; reasoning output will not be displayed"]);
	});
});
