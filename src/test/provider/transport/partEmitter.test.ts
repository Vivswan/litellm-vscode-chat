import * as assert from "node:assert";
import * as vscode from "vscode";
import {
	PartEmitter,
	THINKING_FLUSH_CHARS,
	THINKING_FLUSH_MS,
} from "../../../provider/transport/streaming/partEmitter";
import type { ThinkingPartCtor } from "../../../shared/conversion/thinkingPart";
import type { Timer } from "../../../shared/util/timer";
import { FakeDataPart, FakeTimer, IMMEDIATE_TIMER, NEVER_TIMER } from "../../pureHelpers";
import { collector, idSource } from "./chat/streamingHelpers";

suite("provider/transport/streaming part emitter", () => {
	class FakeThinkingPart {
		constructor(
			public text: string,
			public id?: string,
			public metadata?: unknown
		) {}
	}
	const thinkingCtor = FakeThinkingPart as unknown as ThinkingPartCtor;
	const throwingCtor = class {
		constructor() {
			throw new Error("boom");
		}
	} as unknown as ThinkingPartCtor;

	function kindOf(part: vscode.LanguageModelResponsePart): string {
		if (part instanceof vscode.LanguageModelTextPart) {
			return `text:${part.value}`;
		}
		if (part instanceof FakeDataPart) {
			return `data:${part.mimeType}`;
		}
		return part instanceof FakeThinkingPart ? "thinking" : "tool";
	}

	function thinkingPartsOf(parts: vscode.LanguageModelResponsePart[]): FakeThinkingPart[] {
		return parts.flatMap((p) => (p instanceof FakeThinkingPart ? [p] : []));
	}

	/** An emitter on the given timer, with the thinking and data classes faked. */
	function emitterOn(timer: Timer, partCtor: ThinkingPartCtor = thinkingCtor) {
		const logs: { message: string; data: unknown }[] = [];
		const { parts, progress } = collector();
		const emitter = new PartEmitter(idSource(), (message, data) => logs.push({ message, data }), progress, {
			partCtor,
			dataCtor: FakeDataPart,
			timer,
		});
		return { emitter, parts, logs };
	}

	test("reasoning deltas merge into one thinking part per size bound: the text whole, the id and metadata untouched", () => {
		// #752: one thinking part per five-character delta overflowed the Agent Host's 1024-message channel backlog. The
		// timer never fires, so the size bound is the only thing that can flush before the end.
		const { emitter, parts } = emitterOn(NEVER_TIMER);
		const delta = "abcde";
		const deltas = 200;

		for (let i = 0; i < deltas; i++) {
			assert.strictEqual(emitter.emitThinking({ text: delta, id: "r1" }), true, "a buffered delta reports accepted");
		}
		emitter.finish();

		const thinking = thinkingPartsOf(parts);
		const deltasPerPart = Math.ceil(THINKING_FLUSH_CHARS / delta.length);
		assert.strictEqual(parts.length, thinking.length, "nothing but thinking parts went out");
		assert.strictEqual(thinking.length, Math.ceil(deltas / deltasPerPart));
		assert.ok(
			thinking[0] !== undefined && thinking[0].text.length >= THINKING_FLUSH_CHARS,
			"a size flush holds at least the bound"
		);
		assert.strictEqual(thinking.map((p) => p.text).join(""), delta.repeat(deltas), "the text is whole and in order");
		assert.deepStrictEqual(
			thinking.map((p) => [p.id, p.metadata]),
			thinking.map(() => ["r1", undefined]),
			"the wire id rides every part and no metadata is invented"
		);
	});

	test("a pending part arms one timer at its first delta, which flushes it; a flush or the close disarms it, so nothing outlives the request", () => {
		// Reasoning followed by a quiet gap must still show within THINKING_FLUSH_MS, and a timer left armed past the
		// request would report into a finished stream.
		const timer = new FakeTimer();
		const { emitter, parts } = emitterOn(timer);

		emitter.emitThinking({ text: "a" });
		emitter.emitThinking({ text: "b" });
		assert.deepStrictEqual(
			timer.scheduled.map((entry) => [entry.ms, entry.cancelled]),
			[[THINKING_FLUSH_MS, false]],
			"one timer per pending part, armed at its first delta"
		);
		assert.strictEqual(parts.length, 0, "the control: nothing goes out before the timer fires");

		timer.firePending();
		assert.deepStrictEqual(
			thinkingPartsOf(parts).map((p) => p.text),
			["ab"],
			"the timer flushes the pending part"
		);

		emitter.emitThinking({ text: "c" });
		emitter.emitText("x");
		assert.strictEqual(timer.scheduled[1]?.cancelled, true, "a flush ahead of another part disarms the timer");

		const filler = "y".repeat(THINKING_FLUSH_CHARS);
		emitter.emitThinking({ text: filler });
		assert.strictEqual(timer.scheduled[2]?.cancelled, true, "a size flush disarms the timer");

		emitter.emitThinking({ text: "d" });
		emitter.close();
		assert.strictEqual(timer.scheduled[3]?.cancelled, true, "the close disarms the timer of the part it drops");
		timer.scheduled[3]?.callback();
		assert.deepStrictEqual(
			thinkingPartsOf(parts).map((p) => p.text),
			["ab", "c", filler],
			"a fire after the close delivers nothing"
		);
	});

	test("a timer that fires inside set() still delivers the part with its text", () => {
		// The Timer contract allows a synchronous fire (the fakes in this repository use it), so the part is published
		// before the timer is armed.
		const { emitter, parts } = emitterOn(IMMEDIATE_TIMER);

		emitter.emitThinking({ text: "a", id: "r1" });
		emitter.emitThinking({ text: "b", id: "r1" });

		assert.deepStrictEqual(
			thinkingPartsOf(parts).map((p) => [p.text, p.id]),
			[
				["a", "r1"],
				["b", "r1"],
			]
		);
	});

	test("a change of id or metadata ends the pending part, and an empty part goes out in place as the host's block separator", () => {
		// The host reads an empty chunk as the end of a thinking block (Anthropic's signature part, the Responses history
		// stamp), and a part's id and metadata are the wire's, so none of them may be merged away.
		const { emitter, parts } = emitterOn(NEVER_TIMER);
		const signature = { type: "thinking", signature: "sig-1" };

		emitter.emitThinking({ text: "a1", id: "wire-a" });
		emitter.emitThinking({ text: "a2", id: "wire-a" });
		emitter.emitThinking({ text: "b1", id: "wire-b" });
		emitter.emitThinking({ text: "", id: "wire-b" });
		emitter.emitThinking({ text: "b2", id: "wire-b" });
		emitter.emitThinking({ text: "b3", id: "wire-b", metadata: signature });
		emitter.emitThinking({ text: "b4", id: "wire-b", metadata: { ...signature } });
		emitter.finish();

		assert.deepStrictEqual(
			thinkingPartsOf(parts).map((p) => [p.text, p.id, p.metadata]),
			[
				["a1a2", "wire-a", undefined],
				["b1", "wire-b", undefined],
				["", "wire-b", undefined],
				["b2", "wire-b", undefined],
				["b3b4", "wire-b", signature],
			],
			"same id and content-equal metadata merge; a new id or metadata, and an empty part under the same, stand alone"
		);
	});

	test("every other part flushes the pending reasoning ahead of itself, so a thinking part never lands behind what followed it", () => {
		const { emitter, parts } = emitterOn(NEVER_TIMER);

		emitter.emitThinking({ text: "t1" });
		emitter.emitText("x");
		emitter.emitThinking({ text: "t2" });
		emitter.emitToolCall({ name: "lookup", parsedArgs: {} });
		emitter.emitThinking({ text: "t3" });
		emitter.emitDataPart(new Uint8Array([1]), "image/png");
		emitter.emitThinking({ text: "t4" });
		emitter.recordSource("https://example.com/doc", "Doc");
		emitter.finish();

		assert.deepStrictEqual(parts.map(kindOf), [
			"thinking",
			"text:x",
			"thinking",
			"tool",
			"thinking",
			"data:image/png",
			"thinking",
			"text:\n\nSources:\n- [Doc](https://example.com/doc)",
		]);
		assert.deepStrictEqual(
			thinkingPartsOf(parts).map((p) => p.text),
			["t1", "t2", "t3", "t4"]
		);
	});

	test("a beginning tool call flushes the pending reasoning before the spacer decision, so streaming arguments cannot hide it", () => {
		// In agent mode the model reasons, then streams a long tool call; without text in between no part would go out
		// until the arguments close, and the reasoning tail would wait that long.
		const { emitter, parts } = emitterOn(NEVER_TIMER);

		emitter.emitThinking({ text: "plan" });
		emitter.beginToolCalls();

		assert.deepStrictEqual(parts.map(kindOf), ["thinking"], "the reasoning went out, and no spacer without text");
	});

	test("a bound flush that fails construction reports undelivered, as the empty-part path does", () => {
		const { emitter, logs } = emitterOn(NEVER_TIMER, throwingCtor);

		assert.strictEqual(emitter.emitThinking({ text: "x".repeat(THINKING_FLUSH_CHARS) }), false);
		assert.deepStrictEqual(
			logs.map((l) => l.message),
			["Failed to construct thinking part"]
		);
	});

	test("a cancel landing inside the flush of the previous part rejects the delta behind it", () => {
		// The host cancels from inside the progress callback the flush ran, so the delta that forced the flush arrives
		// after the cancel for every purpose: not buffered, not accepted.
		const source = new vscode.CancellationTokenSource();
		const parts: vscode.LanguageModelResponsePart[] = [];
		const progress = {
			report: (part: vscode.LanguageModelResponsePart) => {
				parts.push(part);
				source.cancel();
			},
		};
		const emitter = new PartEmitter(idSource(), () => {}, progress, {
			partCtor: thinkingCtor,
			dataCtor: FakeDataPart,
			timer: NEVER_TIMER,
		});
		emitter.bindCancellation(source.token);

		emitter.emitThinking({ text: "a1", id: "wire-a" });
		assert.strictEqual(emitter.emitThinking({ text: "b1", id: "wire-b" }), false);
		emitter.emitText("x");
		emitter.finish();

		assert.deepStrictEqual(
			thinkingPartsOf(parts).map((p) => [p.text, p.id]),
			[["a1", "wire-a"]],
			"the flushed part reached the host and nothing followed it"
		);
		assert.strictEqual(parts.length, 1);
	});

	test("a part pending at the cancel is never built, so a failing thinking class logs nothing behind the cancel", () => {
		const { emitter, parts, logs } = emitterOn(NEVER_TIMER, throwingCtor);
		const source = new vscode.CancellationTokenSource();
		emitter.bindCancellation(source.token);

		emitter.emitThinking({ text: "pending" });
		source.cancel();
		emitter.emitText("after");
		emitter.finish();
		emitter.close();

		assert.deepStrictEqual(parts, []);
		assert.deepStrictEqual(logs, [], "no construction failure and no drop aggregate past the cancel");
	});

	for (const { classDoes, partCtor, outcome } of [
		{ classDoes: "builds", partCtor: thinkingCtor, outcome: "resolves with the one part" },
		{ classDoes: "throws", partCtor: throwingCtor, outcome: "fails loudly as reasoning-only" },
	]) {
		test(`the reasoning-only check counts the coalesced part: when the thinking class ${classDoes}, finish ${outcome}`, () => {
			// The pending part is built at finish, before the check that nothing displayable went out.
			const { emitter, parts, logs } = emitterOn(NEVER_TIMER, partCtor);

			emitter.emitThinking({ text: "step one " });
			emitter.emitThinking({ text: "step two" });

			if (classDoes === "builds") {
				emitter.finish();
				assert.deepStrictEqual(
					thinkingPartsOf(parts).map((p) => p.text),
					["step one step two"]
				);
				return;
			}
			assert.throws(() => emitter.finish(), /only reasoning output/);
			assert.strictEqual(parts.length, 0);
			emitter.close();
			assert.deepStrictEqual(
				logs.map((l) => l.message),
				["Failed to construct thinking part", "Dropped reasoning output; LanguageModelThinkingPart missing or failed"]
			);
			assert.deepStrictEqual(
				logs[1]?.data,
				{ parts: 1, totalLength: "step one step two".length },
				"the drop aggregate counts the one coalesced part and its whole length"
			);
		});
	}

	test("close drops the pending reasoning and the next request starts clean: nothing buffered flushes behind an error", () => {
		// The decoders close the emitter on every failure path with no finish, and their oracle holds a failed stream to
		// exactly the parts the events before the error earned.
		const { emitter, parts } = emitterOn(NEVER_TIMER);

		emitter.emitThinking({ text: "so far", id: "r1" });
		emitter.close();
		assert.deepStrictEqual(parts, [], "the pending part goes nowhere");

		emitter.emitThinking({ text: "next", id: "r1" });
		emitter.finish();
		assert.deepStrictEqual(
			thinkingPartsOf(parts).map((p) => p.text),
			["next"],
			"the next request's reasoning does not inherit the dropped text"
		);
	});

	test("after the request's token cancels, no part reaches the host and nothing is logged, whichever emitter asked", () => {
		// A user's stop lands as a cancel inside the host's progress callback, between two parts one event produces. The
		// gate at the sink is the fix: the decoders' loop exits, unchanged, cannot stop a part asked for inside one event,
		// and let the tool call behind the spacer through.
		const logs: { message: string; data: unknown }[] = [];
		const { parts, progress } = collector();
		const source = new vscode.CancellationTokenSource();
		const emitter = new PartEmitter(idSource(), (message, data) => logs.push({ message, data }), progress, {
			partCtor: thinkingCtor,
			dataCtor: FakeDataPart,
		});
		emitter.bindCancellation(source.token);
		emitter.emitText("before");
		emitter.recordSource("https://example.com/doc", "Doc");
		emitter.retainUsage({ prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 });
		assert.strictEqual(parts.length, 1, "the control: the bound emitter delivers until the cancel");

		source.cancel();

		emitter.emitText("after");
		emitter.emitRefusal("no");
		emitter.beginToolCalls();
		emitter.emitToolCall({ name: "lookup", parsedArgs: {} });
		assert.strictEqual(emitter.emitThinking({ text: "thought" }), false, "a dropped thinking part reports undelivered");
		assert.strictEqual(
			emitter.emitDataPart(new Uint8Array([1]), "image/png"),
			false,
			"a dropped data part reports undelivered"
		);
		emitter.finish();

		assert.deepStrictEqual(
			parts.map(kindOf),
			["text:before"],
			"no text, spacer, tool call, thinking, data, Sources trailer, or usage trailer past the cancel"
		);
		assert.deepStrictEqual(logs, [], "after the cancel the emitter logs nothing, the refusal's own line included");
	});
});
