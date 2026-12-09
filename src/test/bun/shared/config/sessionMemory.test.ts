/**
 * The memory that files Copilot's id-less summarization request under its chat.
 *
 *   What would drift silently: the table growing past its cap, which no caller sees; which questions a request
 *     files, and Copilot's own shapes, are the resolver test's.
 */
import { describe, test } from "bun:test";
import * as assert from "node:assert";
import { SessionMemory } from "../../../../shared/config/sessionMemory";
import { fixedHeaderValue } from "../../../../shared/util/headers";

const PARSER = fixedHeaderValue("vscode-chat-0123456789ab");

describe("shared/config/sessionMemory", () => {
	test("a full table forgets as many of its oldest questions as an opening adds, never fewer", () => {
		const memory = new SessionMemory();
		const session = fixedHeaderValue("vscode-chat-aaaaaaaaaaaa");
		const questions = Array.from({ length: 256 }, (_, i) =>
			fixedHeaderValue(`vscode-chat-${i.toString(16).padStart(12, "0")}`)
		);
		for (const question of questions) {
			memory.learn(session, [question]);
		}

		const summary = fixedHeaderValue("vscode-chat-222222222222");
		const followUp = fixedHeaderValue("vscode-chat-333333333333");
		memory.learn(PARSER, [summary, followUp]);
		assert.strictEqual(memory.recall([summary]), PARSER);
		assert.strictEqual(memory.recall([followUp]), PARSER);
		assert.strictEqual(memory.recall(questions.slice(0, 2)), undefined, "the two oldest are gone");
		assert.strictEqual(memory.recall(questions.slice(2, 3)), session, "the third stays");
	});
});
