/**
 * The Responses twin of chat/request.property.test.ts. The owned set differs per endpoint, so the chat suite cannot
 * stand in: a key leaking through here (store, include, max_output_tokens) would silently override the fields the
 * stateless reasoning replay relies on, and a respelling applied to a record would break the unchanged pass-through.
 */
import { describe, test } from "bun:test";
import * as assert from "node:assert";
import * as fc from "fast-check";
import type { ResponseInputItem } from "openai/resources/responses/responses";
import { buildResponsesRequestBody } from "../../../../../provider/transport/responses/request";
import type { ResponsesToolConfig } from "../../../../../shared/conversion/tools";
import { resolveFuzzSeed } from "../../../../fuzzStream";

const NUM_RUNS = Number(process.env.FUZZ_RUNS) || 200;
const SEED = resolveFuzzSeed();

const safeKeyChar = fc.constantFrom(..."abcdefghijklmnopqrstuvwxyz0123456789.-/");
const safeKey = fc.string({ unit: safeKeyChar, minLength: 1, maxLength: 12 });

const OWNED_KEYS = [
	"model",
	"input",
	"stream",
	"max_tokens",
	"max_output_tokens",
	"tools",
	"tool_choice",
	"store",
	"include",
] as const;
const OWNED_KEY_SET: ReadonlySet<string> = new Set(OWNED_KEYS);

// A small shared pool makes cross-source key collisions common: without it, three records drawing from the wide
// alphabet essentially never share a key and the precedence branch would go untested. The chat-only names (messages,
// stream_options) sit in it because they pass through here: the user is right about their server.
const SHARED_POOL_KEYS = [
	"temperature",
	"top_p",
	"reasoning",
	"reasoning_effort",
	"messages",
	"stream_options",
] as const;

const bodyKey = fc.oneof(
	{ arbitrary: fc.constantFrom(...SHARED_POOL_KEYS), weight: 2 },
	{ arbitrary: safeKey, weight: 1 },
	{ arbitrary: fc.constantFrom(...OWNED_KEYS), weight: 1 },
	{ arbitrary: safeKey.map((key) => `_${key}`), weight: 1 }
);
const sourceRecord = fc.dictionary(bodyKey, fc.jsonValue({ maxDepth: 2 }), { maxKeys: 6 });
/** pickerParameters already spelled the pick for the endpoint; an unset picker contributes no record. */
const pickerRecord = fc.option(sourceRecord, { nil: undefined });

const INPUT: ResponseInputItem[] = [{ role: "user", content: "hi" }];
const TOOL_CONFIG: ResponsesToolConfig = {
	tools: [{ type: "function", name: "lookup", description: null, parameters: null, strict: false }],
	tool_choice: "auto",
};
const BASE_KEYS: ReadonlySet<string> = new Set(["model", "input", "stream", "max_output_tokens", "store", "include"]);

describe("provider/transport/responses buildResponsesRequestBody ownership properties", () => {
	test("owned and underscore keys never pass through; everything else does, forced over options over picker over records", async () => {
		await fc.assert(
			fc.property(
				sourceRecord,
				pickerRecord,
				sourceRecord,
				sourceRecord,
				fc.boolean(),
				fc.integer({ min: 1, max: 100000 }),
				(modelParams, pickerParams, modelOptions, forcedParams, withTools, maxOutputTokens) => {
					const body = buildResponsesRequestBody({
						rawModelId: "test-model",
						input: INPUT,
						maxOutputTokens,
						modelParams,
						forcedParams,
						toolConfig: withTools ? TOOL_CONFIG : undefined,
						pickerParams,
						modelOptions,
					});

					assert.strictEqual(body.model, "test-model");
					assert.deepStrictEqual(
						body.input,
						INPUT,
						"the input is the provider's, whatever a record names under that key"
					);
					assert.strictEqual(body.stream, true);
					assert.strictEqual(body.store, false);
					assert.deepStrictEqual(body.include, ["reasoning.encrypted_content"]);
					assert.strictEqual(body.max_output_tokens, maxOutputTokens);
					assert.ok(!("max_tokens" in body), "the chat name never reaches the Responses wire");
					if (withTools) {
						assert.deepStrictEqual(body.tools, TOOL_CONFIG.tools, "tools come from the tool config alone");
						assert.strictEqual(body.tool_choice, TOOL_CONFIG.tool_choice);
					} else {
						assert.ok(!("tools" in body), "tools may come only from toolConfig");
						assert.ok(!("tool_choice" in body), "tool_choice may come only from toolConfig");
					}

					// The chain restated by hand: records, then the picker's record, then runtime options, then the
					// forced fields; owned and underscore keys drop from every source.
					const expected: Record<string, unknown> = {};
					const passThrough = (source: Record<string, unknown>) => {
						for (const [key, value] of Object.entries(source)) {
							if (OWNED_KEY_SET.has(key) || key.startsWith("_")) {
								continue;
							}
							expected[key] = value;
						}
					};
					passThrough(modelParams);
					passThrough(pickerParams ?? {});
					passThrough(modelOptions);
					passThrough(forcedParams);

					const passed = Object.fromEntries(
						Object.entries(body).filter(([key]) => !BASE_KEYS.has(key) && key !== "tools" && key !== "tool_choice")
					);
					assert.deepStrictEqual(passed, expected);
					for (const [key, value] of Object.entries(expected)) {
						assert.ok(Object.is(body[key], value), `body.${key} must be the winning source's value unchanged`);
					}
				}
			),
			{ numRuns: NUM_RUNS, seed: SEED }
		);
	});
});
