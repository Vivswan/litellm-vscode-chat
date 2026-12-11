import * as assert from "node:assert";
import * as vscode from "vscode";
import { PartEmitter } from "../../../provider/transport/streaming/partEmitter";
import type { DataPartCtor } from "../../../shared/conversion/dataPart";
import type { ThinkingPartCtor } from "../../../shared/conversion/thinkingPart";
import { collector, idSource } from "./chat/streamingHelpers";

suite("provider/transport/streaming part emitter", () => {
	class FakeThinkingPart {
		constructor(
			public text: string,
			public id?: string,
			public metadata?: unknown
		) {}
	}
	class FakeDataPart {
		constructor(
			public data: Uint8Array,
			public mimeType: string
		) {}
	}
	const thinkingCtor = FakeThinkingPart as unknown as ThinkingPartCtor;
	const dataCtor = FakeDataPart as unknown as DataPartCtor;

	function kindOf(part: vscode.LanguageModelResponsePart): string {
		if (part instanceof vscode.LanguageModelTextPart) {
			return `text:${part.value}`;
		}
		if (part instanceof FakeDataPart) {
			return `data:${part.mimeType}`;
		}
		return part instanceof FakeThinkingPart ? "thinking" : "tool";
	}

	test("after the request's token cancels, no part reaches the host and nothing is logged, whichever emitter asked", () => {
		// A user's stop lands as a cancel inside the host's progress callback, between two parts one event produces. The
		// gate at the sink is the fix: the decoders' loop exits, unchanged, cannot stop a part asked for inside one event,
		// and let the tool call behind the spacer through.
		const logs: { message: string; data: unknown }[] = [];
		const { parts, progress } = collector();
		const source = new vscode.CancellationTokenSource();
		const emitter = new PartEmitter(
			idSource(),
			(message, data) => logs.push({ message, data }),
			progress,
			thinkingCtor,
			dataCtor
		);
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
