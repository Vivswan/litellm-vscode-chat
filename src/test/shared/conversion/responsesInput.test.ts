import * as assert from "node:assert";
import type { ResponseInputItem } from "openai/resources/responses/responses";
import * as vscode from "vscode";
import { convertMessages } from "../../../shared/conversion/messages";
import { convertResponsesInput } from "../../../shared/conversion/responsesInput";
import { type EncryptedReasoningStamp, thinkingPartCtor } from "../../../shared/conversion/thinkingPart";
import { expectDefined } from "../../pureHelpers";

/**
 * The synthesized image message's fixed, model-facing lead-in (messages.ts). The literal is restated so a reworded
 * lead-in shows up here as well as on the chat path.
 */
const LEAD_IN = "Images returned by the tool calls above:";

const PNG_BYTES = new Uint8Array([1, 2, 3]);
const PNG_URL = `data:image/png;base64,${Buffer.from(PNG_BYTES).toString("base64")}`;
const OTHER_PNG_BYTES = new Uint8Array([4, 5, 6]);
const OTHER_PNG_URL = `data:image/png;base64,${Buffer.from(OTHER_PNG_BYTES).toString("base64")}`;

function message(role: vscode.LanguageModelChatMessageRole, content: unknown[]): vscode.LanguageModelChatMessage {
	return { role, content, name: undefined } as vscode.LanguageModelChatMessage;
}

const userMessage = (...content: unknown[]) => message(vscode.LanguageModelChatMessageRole.User, content);
const assistantMessage = (...content: unknown[]) => message(vscode.LanguageModelChatMessageRole.Assistant, content);
// VS Code sends role 3 for system messages via a proposed API; the stable enum only declares User and Assistant.
const systemMessage = (...content: unknown[]) => message(3 as vscode.LanguageModelChatMessageRole, content);

const text = (value: string): vscode.LanguageModelTextPart => new vscode.LanguageModelTextPart(value);
const png = (bytes = PNG_BYTES): vscode.LanguageModelDataPart => new vscode.LanguageModelDataPart(bytes, "image/png");
const toolCall = (callId: string, name: string, input: object): vscode.LanguageModelToolCallPart =>
	new vscode.LanguageModelToolCallPart(callId, name, input);
const toolResult = (callId: string, parts: unknown[]): vscode.LanguageModelToolResultPart =>
	new vscode.LanguageModelToolResultPart(callId, parts as vscode.LanguageModelTextPart[]);

/** A history thinking part as the host hands it back: the readable text as value, our metadata beside it. */
function thinkingPart(value: string, metadata: unknown): unknown {
	return { value, id: "think_1", metadata };
}

function stamp(id: string, encryptedContent: string): EncryptedReasoningStamp {
	return { type: "reasoning", id, encrypted_content: encryptedContent };
}

const image = (url: string) => ({ type: "input_image", image_url: url, detail: "auto" }) as const;
const call = (callId: string, name: string, args = "{}") =>
	({ type: "function_call", call_id: callId, name, arguments: args }) as const;
const output = (callId: string, text: string) =>
	({ type: "function_call_output", call_id: callId, output: text }) as const;

suite("shared/conversion/responsesInput", () => {
	test("a text-only user turn is a string message; text plus an image is the content list with a data URL and detail auto", () => {
		// The SDK's ResponseInputImage takes image_url as a plain string and requires detail, unlike the chat block's
		// nested { url } object.
		assert.deepStrictEqual(convertResponsesInput([userMessage(text("hi"))]), [{ role: "user", content: "hi" }]);
		assert.deepStrictEqual(convertResponsesInput([userMessage(text("look"), png())], { imageInput: true }), [
			{ role: "user", content: [{ type: "input_text", text: "look" }, image(PNG_URL)] },
		]);
	});

	test("system and assistant text map to their roles; an empty assistant turn emits nothing", () => {
		const logged: string[] = [];
		const out = convertResponsesInput(
			[systemMessage(text("be brief")), userMessage(text("hi")), assistantMessage(text("hello")), assistantMessage()],
			{ log: (m) => logged.push(m) }
		);
		assert.deepStrictEqual(out, [
			{ role: "system", content: "be brief" },
			{ role: "user", content: "hi" },
			{ role: "assistant", content: "hello" },
		]);
		assert.deepStrictEqual(logged, [], "role 3 is the known system role, not an unknown one");
	});

	test("a call and its result share one wire id from pairToolCallIds, the synth id for an empty callId included, under the wire tool name", () => {
		// The pairing and the #690 name mapping are the chat path's; a Responses request that minted its own ids or
		// shipped the host's raw name would answer a call the server never saw.
		const out = convertResponsesInput([
			assistantMessage(toolCall("", "1c_mcp_server-execute_query", { q: "x" })),
			userMessage(toolResult("", [text("found")])),
		]);
		assert.deepStrictEqual(out, [
			call("call_synth_0", "tool_1c_mcp_server-execute_query", '{"q":"x"}'),
			output("call_synth_0", "found"),
		]);
	});

	test("an assistant turn emits its reasoning item before its text and function calls, whatever the host's part order", () => {
		// The API's reasoning guide replays a turn's items in the order it returned them, the reasoning item ahead of
		// the message and calls it produced; the host may hand the parts back in any order.
		const out = convertResponsesInput([
			assistantMessage(
				text("Calling."),
				toolCall("call_1", "search", {}),
				thinkingPart("summary", stamp("rs_1", "cipher"))
			),
			userMessage(toolResult("call_1", [text("ok")])),
		]);
		assert.deepStrictEqual(out, [
			{ type: "reasoning", id: "rs_1", summary: [], encrypted_content: "cipher" },
			{ role: "assistant", content: "Calling." },
			call("call_1", "search"),
			output("call_1", "ok"),
		]);
	});

	test("an encrypted stamp replays as a reasoning item with the stamp's id and an empty summary; every other thinking shape emits nothing here, under one log line", () => {
		const logged: string[] = [];
		const out = convertResponsesInput(
			[
				assistantMessage(
					thinkingPart("visible summary", stamp("rs_abc", "cipher")),
					thinkingPart("signed", { type: "thinking", signature: "sig" }),
					thinkingPart("", { type: "redacted_thinking", data: "opaque" }),
					thinkingPart("plain", undefined),
					...(thinkingPartCtor ? [new thinkingPartCtor("host unsigned")] : []),
					// Stamps missing a field are not ours: they classify as the chat path always did and emit nothing.
					thinkingPart("half", { type: "reasoning", encrypted_content: "cipher-no-id" }),
					thinkingPart("half", { type: "reasoning", id: "rs_no_content" }),
					text("Answer.")
				),
				// Thinking is read out of assistant history only.
				userMessage(thinkingPart("spoofed", stamp("rs_spoof", "cipher")), text("hi")),
			],
			{ log: (m) => logged.push(m) }
		);
		assert.deepStrictEqual(out, [
			{ type: "reasoning", id: "rs_abc", summary: [], encrypted_content: "cipher" },
			{ role: "assistant", content: "Answer." },
			{ role: "user", content: "hi" },
		]);
		assert.strictEqual(logged.length, 1, "one drop line per conversion for the thinking nothing here carries");
		assert.ok(expectDefined(logged[0]).includes("cannot replay"), expectDefined(logged[0]));
	});

	test("the stamp alone carries the item id: the part's own id is never read", () => {
		// The host merges thinking parts and mints ids of its own; an item replayed under a host id is one the API
		// never issued.
		const part = { value: "", id: "host_minted", metadata: stamp("rs_api", "cipher") };
		assert.deepStrictEqual(convertResponsesInput([assistantMessage(part)]), [
			{ type: "reasoning", id: "rs_api", summary: [], encrypted_content: "cipher" },
		]);
	});

	suite("tool-result images", () => {
		test("images ride one trailing user message with the lead-in after the turn's last output, before the user's next turn", () => {
			const history = [
				assistantMessage(toolCall("call_a", "shot", {}), toolCall("call_b", "shot", {})),
				userMessage(toolResult("call_a", [text("a"), png()]), toolResult("call_b", [png(OTHER_PNG_BYTES), text("b")])),
				userMessage(text("what do you see?")),
			];
			assert.deepStrictEqual(convertResponsesInput(history, { imageInput: true }), [
				call("call_a", "shot"),
				call("call_b", "shot"),
				output("call_a", "a"),
				output("call_b", "b"),
				{ role: "user", content: [{ type: "input_text", text: LEAD_IN }, image(PNG_URL), image(OTHER_PNG_URL)] },
				{ role: "user", content: "what do you see?" },
			]);
		});

		test("results split across host messages still share one lead-in, as on the chat path, with every image kept", () => {
			const history = [
				assistantMessage(toolCall("call_a", "shot", {}), toolCall("call_b", "shot", {})),
				userMessage(toolResult("call_a", [png()])),
				userMessage(toolResult("call_b", [png(OTHER_PNG_BYTES)])),
			];
			assert.deepStrictEqual(convertResponsesInput(history, { imageInput: true }), [
				call("call_a", "shot"),
				call("call_b", "shot"),
				output("call_a", ""),
				output("call_b", ""),
				{ role: "user", content: [{ type: "input_text", text: LEAD_IN }, image(PNG_URL), image(OTHER_PNG_URL)] },
			]);
		});

		test("without imageInput the images drop with one log line per conversion and no message is synthesized", () => {
			const logged: string[] = [];
			const out = convertResponsesInput(
				[
					assistantMessage(toolCall("call_a", "shot", {})),
					userMessage(toolResult("call_a", [png(), png()])),
					userMessage(text("next")),
				],
				{ imageInput: false, log: (m) => logged.push(m) }
			);
			assert.deepStrictEqual(out, [call("call_a", "shot"), output("call_a", ""), { role: "user", content: "next" }]);
			assert.strictEqual(logged.length, 1, "one drop line for two images");
			assert.ok(expectDefined(logged[0]).includes("image data"), expectDefined(logged[0]));
		});
	});

	suite("tool calls sourced outside assistant messages", () => {
		// Pairing is role-agnostic and validation's positional walk covers only assistant messages, so these shapes
		// reach conversion; a bridged backend still wants every answer directly after its call (the chat path's
		// rule, 169a1dca).
		test("a text message between a user-sourced call and its answer defers past the answer", () => {
			const out = convertResponsesInput([
				userMessage(toolCall("call_1", "fn", {})),
				userMessage(text("between")),
				userMessage(toolResult("call_1", [text("ok")])),
			]);
			assert.deepStrictEqual(out, [call("call_1", "fn"), output("call_1", "ok"), { role: "user", content: "between" }]);
		});

		test("user text alongside a user-sourced call ships once, after the answer, and its images stay behind the answer", () => {
			const out = convertResponsesInput(
				[userMessage(toolCall("call_1", "fn", {}), text("note")), userMessage(toolResult("call_1", [png()]))],
				{ imageInput: true }
			);
			assert.deepStrictEqual(out, [
				call("call_1", "fn"),
				output("call_1", ""),
				{ role: "user", content: [{ type: "input_text", text: LEAD_IN }, image(PNG_URL)] },
				{ role: "user", content: "note" },
			]);
		});

		test("a call that never gets its answer still converts, the deferred text landing last", () => {
			const out = convertResponsesInput([userMessage(toolCall("call_1", "fn", {})), userMessage(text("later"))]);
			assert.deepStrictEqual(out, [call("call_1", "fn"), { role: "user", content: "later" }]);
		});
	});

	test("audio drops with the drop log whatever the gate says: the SDK's input content list names text, image, and file only", () => {
		const wav = new vscode.LanguageModelDataPart(new Uint8Array([0x52, 0x49, 0x46, 0x46]), "audio/wav");
		for (const audioInput of [true, false]) {
			const logged: { message: string; data?: unknown }[] = [];
			const out = convertResponsesInput([userMessage(text("listen"), wav)], {
				audioInput,
				log: (message, data) => logged.push({ message, data }),
			});
			assert.deepStrictEqual(out, [{ role: "user", content: "listen" }], `audioInput ${audioInput}`);
			assert.deepStrictEqual(logged, [
				{
					message: "Skipping LanguageModelDataPart with no wire mapping",
					data: { role: "user", mimeFamily: "audio" },
				},
			]);
		}
	});

	test("an assistant image part the endpoint cannot carry logs its MIME family, never the server-chosen subtype", () => {
		// The subtype is the server's own text, read back from the data URL it generated; the log feeds the issue report.
		const logged: { message: string; data?: unknown }[] = [];
		const generated = new vscode.LanguageModelDataPart(PNG_BYTES, "image/private-user-marker");
		const out = convertResponsesInput([assistantMessage(text("Here it is."), generated)], {
			imageInput: true,
			log: (message, data) => logged.push({ message, data }),
		});
		assert.deepStrictEqual(out, [{ role: "assistant", content: "Here it is." }]);
		assert.deepStrictEqual(logged, [
			{
				message: "Skipping LanguageModelDataPart with no wire mapping",
				data: { role: "assistant", mimeFamily: "image" },
			},
		]);
		assert.ok(!JSON.stringify(logged).includes("private-user-marker"), "no subtype reaches the log");
	});

	test("a PDF on a user turn becomes input_file with a data URL and no filename, whatever the gates say", () => {
		const bytes = new Uint8Array([0x25, 0x50, 0x44, 0x46]);
		const pdf = new vscode.LanguageModelDataPart(bytes, "application/pdf");
		assert.deepStrictEqual(convertResponsesInput([userMessage(text("Analyze:"), pdf)]), [
			{
				role: "user",
				content: [
					{ type: "input_text", text: "Analyze:" },
					{ type: "input_file", file_data: `data:application/pdf;base64,${Buffer.from(bytes).toString("base64")}` },
				],
			},
		]);
	});

	test("PromptTsx parts on a user turn flatten to the text convertMessages transmits", () => {
		// The two converters dispatch the part in separate branches; this holds them to one rendering.
		const parts = [
			new vscode.LanguageModelPromptTsxPart("rendered "),
			new vscode.LanguageModelPromptTsxPart({ node: "root", flags: [1, 2] }),
			new vscode.LanguageModelPromptTsxPart(null),
			text("tail"),
		];
		const chat = convertMessages([userMessage(...parts)]);
		assert.deepStrictEqual(convertResponsesInput([userMessage(...parts)]), [
			{ role: "user", content: expectDefined(chat[0]).content },
		]);
	});

	test("a mixed history converts to exactly the SDK-typed items: the expected literal is checked against ResponseInputItem", () => {
		// The literal below compiles only while every emitted shape is one the SDK declares, so a field the SDK
		// renames or retypes fails here before it fails on the wire.
		const history = [
			systemMessage(text("be brief")),
			userMessage(text("what is this?"), png()),
			assistantMessage(
				thinkingPart("looking", stamp("rs_1", "cipher")),
				text("Checking."),
				toolCall("call_1", "lookup", { q: 1 })
			),
			userMessage(toolResult("call_1", [text("a thing"), png(OTHER_PNG_BYTES)])),
			assistantMessage(text("A thing.")),
		];
		const expected: ResponseInputItem[] = [
			{ role: "system", content: "be brief" },
			{ role: "user", content: [{ type: "input_text", text: "what is this?" }, image(PNG_URL)] },
			{ type: "reasoning", id: "rs_1", summary: [], encrypted_content: "cipher" },
			{ role: "assistant", content: "Checking." },
			call("call_1", "lookup", '{"q":1}'),
			output("call_1", "a thing"),
			{ role: "user", content: [{ type: "input_text", text: LEAD_IN }, image(OTHER_PNG_URL)] },
			{ role: "assistant", content: "A thing." },
		];
		assert.deepStrictEqual(convertResponsesInput(history, { imageInput: true }), expected);
	});
});
