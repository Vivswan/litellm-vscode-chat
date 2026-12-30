import { describe, test } from "bun:test";
import * as assert from "node:assert";
import * as fc from "fast-check";
import type { ResponsesEvent } from "../../../../../provider/transport/responses/wire";
import { parseResponsesEvent } from "../../../../../provider/transport/responses/wire";
import { resolveFuzzSeed } from "../../../../fuzzStream";

/**
 * The twin of chat/wire.property.test.ts for the Responses narrowing: a payload of any shape never throws, a payload
 * the decoder does not act on narrows to nothing, and every handled payload narrows to the per-type contract the
 * processor switches on under any field values: each field the decoder reads is the wire's string or finite number
 * when it is one and absent otherwise, a numeric-string output_index reads as its number, and the terminal output
 * keeps every position. wire.test.ts pins each leniency on one example; this holds them over the field space.
 */

const NUM_RUNS = Number(process.env.FUZZ_RUNS) || 200;
const SEED = resolveFuzzSeed();

/** The wire type strings the decoder acts on; any other, or none, narrows to nothing. */
const HANDLED_TYPES = [
	"response.output_item.added",
	"response.output_item.done",
	"response.function_call_arguments.delta",
	"response.function_call_arguments.done",
	"response.output_text.delta",
	"response.refusal.delta",
	"response.output_text.annotation.added",
	"response.reasoning_summary_text.delta",
	"response.reasoning_text.delta",
	"response.completed",
	"response.incomplete",
	"response.failed",
	"error",
] as const;

const ITEM_TYPES = ["function_call", "reasoning", "image_generation_call", "message"] as const;

/** The output item kinds a done event narrows; an added event narrows the first alone. */
const DONE_ITEM_TYPES: ReadonlySet<string> = new Set(["function_call", "reasoning", "image_generation_call"]);

const DELTA_TYPES: ReadonlySet<string> = new Set([
	"response.function_call_arguments.delta",
	"response.output_text.delta",
	"response.refusal.delta",
	"response.reasoning_summary_text.delta",
	"response.reasoning_text.delta",
]);

const FUNCTION_CALL_FIELDS = ["id", "call_id", "name", "arguments", "status"] as const;

type Narrowed = NonNullable<ReturnType<typeof parseResponsesEvent>>;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The lenient string read: the wire's string, else absent. */
function lenientString(raw: unknown): string | undefined {
	return typeof raw === "string" ? raw : undefined;
}

/** The lenient count read: the wire's finite number, else absent. */
function lenientNumber(raw: unknown): number | undefined {
	return typeof raw === "number" && Number.isFinite(raw) ? raw : undefined;
}

function recordOr(raw: unknown): Record<string, unknown> {
	return isPlainRecord(raw) ? raw : {};
}

/** A digit string reads as its number and a finite number as itself; anything else reads as absent. */
function assertLenientIndex(narrowed: unknown, raw: unknown, label: string): void {
	if (typeof raw === "string" && /^\d+$/.test(raw)) {
		assert.strictEqual(narrowed, Number(raw), `${label} must read the numeric string ${JSON.stringify(raw)}`);
		return;
	}
	assert.strictEqual(narrowed, lenientNumber(raw), `${label} must read ${JSON.stringify(raw)} leniently`);
}

function assertFunctionCallItem(item: unknown, rawItem: unknown, label: string): void {
	assert.ok(isPlainRecord(item), `${label} must be a record`);
	assert.strictEqual(item.type, "function_call", `${label}.type`);
	const raw = recordOr(rawItem);
	for (const key of FUNCTION_CALL_FIELDS) {
		assert.strictEqual(item[key], lenientString(raw[key]), `${label}.${key} is the wire's string or absent`);
	}
}

function assertOutputItem(item: unknown, rawItem: unknown, label: string): void {
	assert.ok(isPlainRecord(item), `${label} must be a record`);
	const raw = recordOr(rawItem);
	assert.strictEqual(item.type, raw.type, `${label}.type is the wire's discriminator`);
	if (item.type === "function_call") {
		assertFunctionCallItem(item, raw, label);
		return;
	}
	if (item.type === "reasoning") {
		assert.strictEqual(item.id, lenientString(raw.id), `${label}.id`);
		assert.strictEqual(item.encrypted_content, lenientString(raw.encrypted_content), `${label}.encrypted_content`);
		// Only the record entries survive, each reduced to its text; wire.test.ts shows the junk entry dropping.
		const rawEntries = Array.isArray(raw.summary) ? raw.summary.filter(isPlainRecord) : [];
		assert.ok(Array.isArray(item.summary), `${label}.summary must be an array`);
		assert.deepStrictEqual(
			item.summary,
			rawEntries.map((entry) => ({ text: lenientString(entry.text) })),
			`${label}.summary keeps each record entry's text`
		);
		return;
	}
	assert.strictEqual(item.type, "image_generation_call", `${label}.type is one of the three handled kinds`);
	assert.strictEqual(item.result, lenientString(raw.result), `${label}.result`);
	// The image tool's documented default when the format is absent; a present value of another type stays unusable.
	const absent = raw.output_format === undefined || raw.output_format === null;
	const expectedFormat = absent ? "png" : (lenientString(raw.output_format) ?? "");
	assert.strictEqual(item.output_format, expectedFormat, `${label}.output_format`);
}

function assertUsage(usage: unknown, rawUsage: unknown, label: string): void {
	if (!isPlainRecord(rawUsage)) {
		assert.strictEqual(usage, undefined, `${label} is absent for a usage that is no record`);
		return;
	}
	assert.ok(isPlainRecord(usage), `${label} must be a record`);
	for (const key of ["input_tokens", "output_tokens", "total_tokens"]) {
		assert.strictEqual(usage[key], lenientNumber(rawUsage[key]), `${label}.${key} is the wire's count or absent`);
	}
	const rawInput = rawUsage.input_tokens_details;
	assert.deepStrictEqual(
		usage.input_tokens_details,
		isPlainRecord(rawInput) ? { cached_tokens: lenientNumber(rawInput.cached_tokens) } : undefined,
		`${label}.input_tokens_details`
	);
	const rawOutput = rawUsage.output_tokens_details;
	assert.deepStrictEqual(
		usage.output_tokens_details,
		isPlainRecord(rawOutput) ? { reasoning_tokens: lenientNumber(rawOutput.reasoning_tokens) } : undefined,
		`${label}.output_tokens_details`
	);
}

/**
 * The terminal payload keeps every output position, a function_call item there with its own fields and a hole for
 * anything else: the processor settles a call by its index in the array.
 */
function assertResponseFacts(response: unknown, rawResponse: unknown, label: string): void {
	assert.ok(isPlainRecord(response), `${label} must be a record`);
	const raw = recordOr(rawResponse);
	assertUsage(response.usage, raw.usage, `${label}.usage`);
	assert.deepStrictEqual(
		response.incomplete_details,
		isPlainRecord(raw.incomplete_details) ? { reason: lenientString(raw.incomplete_details.reason) } : undefined,
		`${label}.incomplete_details`
	);
	const rawOutput: unknown[] = Array.isArray(raw.output) ? raw.output : [];
	assert.ok(Array.isArray(response.output), `${label}.output must be an array`);
	assert.strictEqual(response.output.length, rawOutput.length, `${label}.output keeps every position`);
	for (const [i, rawItem] of rawOutput.entries()) {
		if (isPlainRecord(rawItem) && rawItem.type === "function_call") {
			assertFunctionCallItem(response.output[i], rawItem, `${label}.output[${i}]`);
		} else {
			assert.strictEqual(response.output[i], undefined, `${label}.output[${i}] is a hole for any other item`);
		}
	}
}

function assertEventInvariants(event: Narrowed, raw: Record<string, unknown>): void {
	const narrowed: Record<string, unknown> = event;
	switch (event.type) {
		case "response.output_item.added":
			assertFunctionCallItem(narrowed.item, raw.item, "added.item");
			assertLenientIndex(narrowed.output_index, raw.output_index, "added.output_index");
			return;
		case "response.output_item.done":
			assertOutputItem(narrowed.item, raw.item, "done.item");
			assertLenientIndex(narrowed.output_index, raw.output_index, "done.output_index");
			return;
		case "response.function_call_arguments.delta":
			assert.strictEqual(narrowed.delta, raw.delta, "arguments delta is the wire's string");
			assert.strictEqual(narrowed.item_id, lenientString(raw.item_id), "arguments.item_id");
			assertLenientIndex(narrowed.output_index, raw.output_index, "arguments.output_index");
			return;
		case "response.function_call_arguments.done":
			assert.strictEqual(narrowed.arguments, raw.arguments, "arguments.done is the wire's string");
			assert.strictEqual(narrowed.item_id, lenientString(raw.item_id), "arguments.done.item_id");
			assertLenientIndex(narrowed.output_index, raw.output_index, "arguments.done.output_index");
			return;
		case "response.output_text.delta":
		case "response.refusal.delta":
			assert.strictEqual(narrowed.delta, raw.delta, "text delta is the wire's string");
			return;
		case "response.output_text.annotation.added": {
			const rawAnnotation = recordOr(raw.annotation);
			assert.deepStrictEqual(
				narrowed.annotation,
				{ type: "url_citation", url: lenientString(rawAnnotation.url), title: lenientString(rawAnnotation.title) },
				"annotation keeps the wire's url and title"
			);
			return;
		}
		case "response.reasoning_summary_text.delta":
		case "response.reasoning_text.delta":
			assert.strictEqual(narrowed.delta, raw.delta, "reasoning delta is the wire's string");
			assert.strictEqual(narrowed.item_id, lenientString(raw.item_id), "reasoning.item_id");
			return;
		case "response.completed":
		case "response.incomplete":
			assertResponseFacts(narrowed.response, raw.response, `${event.type}.response`);
			return;
		case "response.failed": {
			const rawError = recordOr(raw.response).error;
			assert.deepStrictEqual(
				narrowed.response,
				{
					error: isPlainRecord(rawError)
						? { code: lenientString(rawError.code), message: lenientString(rawError.message) }
						: undefined,
				},
				"failed.response keeps the error's code and message"
			);
			return;
		}
		case "error":
			for (const key of ["code", "message", "param"]) {
				assert.strictEqual(narrowed[key], lenientString(raw[key]), `error.${key} is the wire's string or absent`);
			}
			return;
		case "error_envelope":
			assert.strictEqual(raw.type, undefined, "the envelope tag is minted only for a typeless payload");
			assert.strictEqual(narrowed.error, raw.error, "the envelope carries the wire's error record");
			return;
	}
}

/** Whether the handled type's required field is present, the one reason a handled payload narrows to nothing. */
function handledPayloadNarrows(raw: Record<string, unknown>): boolean {
	const type = String(raw.type);
	if (DELTA_TYPES.has(type)) {
		return typeof raw.delta === "string";
	}
	const item = recordOr(raw.item);
	switch (type) {
		case "response.function_call_arguments.done":
			return typeof raw.arguments === "string";
		case "response.output_item.added":
			return item.type === "function_call";
		case "response.output_item.done":
			return typeof item.type === "string" && DONE_ITEM_TYPES.has(item.type);
		case "response.output_text.annotation.added":
			return recordOr(raw.annotation).type === "url_citation";
		default:
			return true;
	}
}

/** What a record payload must narrow to: a handled type's event, the envelope, or nothing. */
function assertNarrowing(raw: Record<string, unknown>, result: ResponsesEvent | undefined): void {
	if (raw.type === undefined && isPlainRecord(raw.error)) {
		assert.ok(result !== undefined && result.type === "error_envelope", "a typeless error record is the envelope");
		assertEventInvariants(result, raw);
		return;
	}
	const handled = typeof raw.type === "string" && (HANDLED_TYPES as readonly string[]).includes(raw.type);
	if (!handled || !handledPayloadNarrows(raw)) {
		assert.strictEqual(result, undefined, `payload of type ${JSON.stringify(raw.type)} must narrow to nothing`);
		return;
	}
	assert.ok(result !== undefined, `handled payload of type ${String(raw.type)} must narrow`);
	assert.strictEqual(result.type, raw.type, "the narrowed type is the wire's");
	assertEventInvariants(result, raw);
}

/**
 * JSON-representable values plus fast-check's wider default value pool (still prototype-ordinary, like JSON.parse
 * output).
 */
const fuzzValue = fc.oneof(fc.jsonValue({ maxDepth: 2 }), fc.anything({ maxDepth: 2, maxKeys: 5 }));

/** A string often enough that the delta and arguments events narrow in most draws. */
const textish = fc.oneof(fuzzValue, fc.string());

const indexShaped = fc.oneof(fuzzValue, fc.nat({ max: 9 }), fc.nat({ max: 9 }).map(String));

/** Mostly the shape under test, sometimes anything: the open pool keeps the narrowing total, the shape reaches each branch. */
function mostly<T>(shaped: fc.Arbitrary<T>): fc.Arbitrary<unknown> {
	return fc.oneof({ arbitrary: shaped, weight: 3 }, { arbitrary: fuzzValue, weight: 1 });
}

const itemShaped = fc.record(
	{
		type: mostly(fc.constantFrom(...ITEM_TYPES)),
		id: textish,
		call_id: textish,
		name: textish,
		arguments: textish,
		status: fc.oneof(fuzzValue, fc.constantFrom("in_progress", "completed", "incomplete")),
		summary: fc.oneof(
			fuzzValue,
			fc.array(fc.oneof(fuzzValue, fc.record({ type: fuzzValue, text: textish }, { requiredKeys: [] })), {
				maxLength: 3,
			})
		),
		encrypted_content: textish,
		result: textish,
		output_format: fc.oneof(fuzzValue, fc.constantFrom("png", "jpeg", "webp", "gif", "svg"), fc.constant(null)),
	},
	{ requiredKeys: [] }
);

const usageShaped = fc.record(
	{
		input_tokens: fuzzValue,
		output_tokens: fuzzValue,
		total_tokens: fuzzValue,
		input_tokens_details: fc.oneof(fuzzValue, fc.record({ cached_tokens: fuzzValue }, { requiredKeys: [] })),
		output_tokens_details: fc.oneof(fuzzValue, fc.record({ reasoning_tokens: fuzzValue }, { requiredKeys: [] })),
	},
	{ requiredKeys: [] }
);

const responseShaped = fc.record(
	{
		usage: fc.oneof(fuzzValue, usageShaped),
		incomplete_details: fc.oneof(fuzzValue, fc.record({ reason: fuzzValue }, { requiredKeys: [] })),
		output: fc.oneof(fuzzValue, fc.array(mostly(itemShaped), { maxLength: 3 })),
		error: fc.oneof(fuzzValue, fc.record({ code: fuzzValue, message: fuzzValue }, { requiredKeys: [] })),
	},
	{ requiredKeys: [] }
);

/** The fields every event may carry, each shaped or anything; the type comes from the property. */
const eventFields = {
	sequence_number: fuzzValue,
	output_index: indexShaped,
	item_id: textish,
	item: mostly(itemShaped),
	delta: textish,
	arguments: textish,
	annotation: fc.oneof(
		fuzzValue,
		fc.record(
			{ type: fc.oneof(fuzzValue, fc.constant("url_citation")), url: textish, title: textish },
			{
				requiredKeys: [],
			}
		)
	),
	response: mostly(responseShaped),
	code: textish,
	message: textish,
	param: textish,
	error: fuzzValue,
};

const eventShaped = fc.record(
	{
		type: fc.oneof({ arbitrary: fc.constantFrom(...HANDLED_TYPES), weight: 4 }, { arbitrary: fuzzValue, weight: 1 }),
		...eventFields,
	},
	{ requiredKeys: [] }
);

/** The two output item events with a shaped item every time: each item kind's fields in every draw. */
const itemEventShaped = fc.record(
	{
		...eventFields,
		type: fc.constantFrom("response.output_item.added", "response.output_item.done"),
		item: itemShaped,
	},
	{ requiredKeys: ["type", "item"] }
);

/** The two terminal events with a shaped response every time: the positional output in every draw. */
const terminalEventShaped = fc.record(
	{
		...eventFields,
		type: fc.constantFrom("response.completed", "response.incomplete"),
		response: responseShaped,
	},
	{ requiredKeys: ["type", "response"] }
);

describe("provider/transport/responses parseResponsesEvent totality properties", () => {
	test("never throws, and narrows nothing from any payload that is no record", async () => {
		await fc.assert(
			fc.property(fc.oneof(fc.anything({}), fc.jsonValue()), (raw) => {
				const result = parseResponsesEvent(raw);
				if (!isPlainRecord(raw)) {
					assert.strictEqual(result, undefined, "a payload that is no record narrows to nothing");
					return;
				}
				assertNarrowing(raw, result);
			}),
			{ numRuns: NUM_RUNS, seed: SEED }
		);
	});

	test("event-shaped records with fuzzed field values narrow to the handled contract or to nothing, never throw", async () => {
		await fc.assert(
			fc.property(eventShaped, (raw) => {
				assertNarrowing(raw, parseResponsesEvent(raw));
			}),
			{ numRuns: NUM_RUNS, seed: SEED }
		);
	});

	test("output item events keep each item kind's own fields and the wire's discriminator", async () => {
		await fc.assert(
			fc.property(itemEventShaped, (raw) => {
				assertNarrowing(raw, parseResponsesEvent(raw));
			}),
			{ numRuns: NUM_RUNS, seed: SEED }
		);
	});

	test("terminal events keep the usage counts, the incomplete reason, and every output position", async () => {
		await fc.assert(
			fc.property(terminalEventShaped, (raw) => {
				assertNarrowing(raw, parseResponsesEvent(raw));
			}),
			{ numRuns: NUM_RUNS, seed: SEED }
		);
	});
});
