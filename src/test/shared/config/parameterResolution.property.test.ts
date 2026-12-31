/**
 * The effective-values inspector's safety argument: the projection the dashboard renders and the request body the
 * transport sends are two reads of one shared resolution, and this property pins that they cannot drift.
 */
import * as assert from "node:assert";
import * as fc from "fast-check";
import type { ResponseInputItem } from "openai/resources/responses/responses";
import { buildRequestBody } from "../../../provider/transport/chat/request";
import { buildResponsesRequestBody } from "../../../provider/transport/responses/request";
import { type Endpoint, PROVIDER_OWNED_KEYS } from "../../../shared/config/endpoints";
import type { ModelParametersRecord, ResolvedModelParameters } from "../../../shared/config/parameterResolution";
import {
	projectEffectiveParameters,
	resolveMaxTokens,
	resolveModelParameters,
} from "../../../shared/config/parameterResolution";
import { FORCE_DIRECTIVE } from "../../../shared/config/recordResolution";
import { getModelParametersConfig, normalizeModelParameters } from "../../../shared/config/settings";
import type { OpenAIChatMessage } from "../../../shared/conversion/wire";
import { resolveFuzzSeed } from "../../fuzzStream";
import { withConfig } from "../../testUtils";

const NUM_RUNS = Number(process.env.FUZZ_RUNS) || 200;
const SEED = resolveFuzzSeed();

// "constructor" and "prototype" are reachable in this alphabet and normalizeModelParameters drops them, which would
// void the wrapper property.
const RESERVED_KEYS = new Set(["constructor", "prototype"]);

const idChar = fc.constantFrom(..."abcdefghijklmnopqrstuvwxyz0123456789.-");
const rawIdArb = fc.string({ unit: idChar, minLength: 1, maxLength: 10 }).filter((key) => !RESERVED_KEYS.has(key));

// A small shared pool makes cross-layer key collisions (the shadowing branch) common;
// owned and underscore keys exercise the not-sent classifications, max_tokens the
// derivation hand-off. Each endpoint's owned names ride the pool, since the other
// endpoint passes them through. "_force" is generated deliberately below, not at random.
const paramKey = fc.oneof(
	{
		arbitrary: fc.constantFrom("temperature", "top_p", "seed", "max_tokens", "reasoning", "reasoning_effort"),
		weight: 3,
	},
	{
		arbitrary: fc.constantFrom(
			"model",
			"messages",
			"stream",
			"stream_options",
			"tools",
			"tool_choice",
			"input",
			"max_output_tokens",
			"store",
			"include"
		),
		weight: 1,
	},
	{ arbitrary: rawIdArb.map((key) => `_${key}`).filter((key) => key !== FORCE_DIRECTIVE), weight: 1 },
	{ arbitrary: rawIdArb, weight: 1 }
);
const paramRecord = fc.dictionary(paramKey, fc.jsonValue({ maxDepth: 2 }), { maxKeys: 5 });

/** A `_force` value: all-fields, a list cut from the record's own keys plus noise, or an invalid shape. */
const forceDirective = (record: Record<string, unknown>) =>
	fc.oneof(
		{ arbitrary: fc.boolean(), weight: 2 },
		{
			arbitrary: fc
				.tuple(
					fc.subarray(Object.keys(record)),
					fc.option(fc.constantFrom<unknown>("absent-key", 42), { nil: undefined })
				)
				.map(([names, noise]) => [...names, ...(noise !== undefined ? [noise] : [])]),
			weight: 2,
		},
		{ arbitrary: fc.constantFrom<unknown>("yes", 1, null), weight: 1 }
	);

const recordWithDirectives = (recordKeys: () => readonly string[]) =>
	paramRecord.chain((record) =>
		fc
			.record({
				force: fc.option(forceDirective(record), { nil: undefined }),
				inheritable: fc.option(fc.oneof(fc.boolean(), fc.subarray(Object.keys(record))), { nil: undefined }),
				inheritFrom: fc.option(
					fc.oneof(
						fc.boolean(),
						fc.array(fc.nat({ max: 6 }), { maxLength: 2 }).map((picks) => {
							const keys = recordKeys();
							return picks.map((i) => keys[i % Math.max(1, keys.length)] ?? "*");
						})
					),
					{ nil: undefined }
				),
			})
			.map(({ force, inheritable, inheritFrom }) => ({
				...record,
				...(force !== undefined ? { [FORCE_DIRECTIVE]: force } : {}),
				...(inheritable !== undefined ? { _inheritable: inheritable } : {}),
				...(inheritFrom !== undefined ? { _inherit_from: inheritFrom } : {}),
			}))
	);

interface Scenario {
	rawModelId: string;
	/** The side under test stamps it, so the projection reads that endpoint's owned set. */
	endpoint: Endpoint;
	globalParameters: ModelParametersRecord;
	entryParameters: ModelParametersRecord | undefined;
	maxOutputTokens: number;
	defaultMaxTokens: number;
}

/**
 * Records may carry the full directive set.
 *
 *   glob keys are cuts of the raw ID plus "*" -> matches are the common case
 *   "*" -> keeps the catch-all alive
 */
const scenarioArb: fc.Arbitrary<Scenario> = fc
	.record({
		rawModelId: rawIdArb,
		otherId: rawIdArb,
		globalSpecs: fc.array(
			fc.record({
				cut: fc.nat(),
				form: fc.constantFrom("glob", "exact", "star", "foreign"),
				params: fc.nat(),
			}),
			{ maxLength: 4 }
		),
		entrySpecs: fc.option(
			fc.array(
				fc.record({ cut: fc.nat(), form: fc.constantFrom("glob", "exact", "star", "foreign"), params: fc.nat() }),
				{
					maxLength: 3,
				}
			),
			{ nil: undefined }
		),
		maxOutputTokens: fc.integer({ min: 1, max: 100000 }),
		defaultMaxTokens: fc.integer({ min: 1, max: 100000 }),
	})
	.chain((spec) => {
		const keyOf = (form: string, cut: number) => {
			const base = form === "foreign" ? spec.otherId : spec.rawModelId;
			const cutStr = base.slice(0, cut % (base.length + 1));
			switch (form) {
				case "glob":
					return `${cutStr}*`;
				case "exact":
					return cutStr || base;
				case "star":
					return "*";
				default:
					return spec.otherId;
			}
		};
		const globalKeys = spec.globalSpecs.map((s) => keyOf(s.form, s.cut));
		const entryKeys = (spec.entrySpecs ?? []).map((s) => keyOf(s.form, s.cut));
		const recordArbFor = (keys: readonly string[]) => recordWithDirectives(() => keys);
		return fc
			.record({
				globalRecords: fc.array(recordArbFor(globalKeys), {
					minLength: globalKeys.length,
					maxLength: globalKeys.length,
				}),
				entryRecords:
					spec.entrySpecs === undefined
						? fc.constant(undefined)
						: fc.array(recordArbFor(entryKeys), { minLength: entryKeys.length, maxLength: entryKeys.length }),
			})
			.map(({ globalRecords, entryRecords }) => {
				const globalParameters: Record<string, Record<string, unknown>> = {};
				globalKeys.forEach((key, i) => {
					const record = globalRecords[i];
					if (record !== undefined) {
						globalParameters[key] = record;
					}
				});
				const entryParameters =
					entryRecords === undefined
						? undefined
						: Object.fromEntries(entryKeys.map((key, i) => [key, entryRecords[i] ?? {}]));
				return {
					rawModelId: spec.rawModelId,
					endpoint: "chat" as const,
					globalParameters,
					entryParameters,
					// The projection takes the entry record paired with its label (entry-layer refs carry it); any
					// fixed label satisfies that.
					entry: entryParameters === undefined ? undefined : { label: "entry", parameters: entryParameters },
					maxOutputTokens: spec.maxOutputTokens,
					defaultMaxTokens: spec.defaultMaxTokens,
				};
			});
	});

const MESSAGES: OpenAIChatMessage[] = [{ role: "user", content: "hi" }];
const BASE_KEYS: ReadonlySet<string> = new Set(["model", "messages", "stream", "stream_options", "max_tokens"]);
const INPUT_ITEMS: ResponseInputItem[] = [{ role: "user", content: "hi" }];
const RESPONSES_BASE_KEYS: ReadonlySet<string> = new Set([
	"model",
	"input",
	"stream",
	"max_output_tokens",
	"store",
	"include",
]);

/** One endpoint's half of the pairing: its body builder, the keys the provider writes itself, and its max tokens name. */
interface EndpointSide {
	endpoint: Endpoint;
	baseKeys: ReadonlySet<string>;
	maxTokensKey: string;
	body: (
		rawModelId: string,
		resolved: ResolvedModelParameters,
		maxTokens: number,
		modelOptions: Record<string, unknown> | undefined
	) => Record<string, unknown>;
}

const SIDES: readonly EndpointSide[] = [
	{
		endpoint: "chat",
		baseKeys: BASE_KEYS,
		maxTokensKey: "max_tokens",
		body: (rawModelId, resolved, maxTokens, modelOptions) =>
			buildRequestBody({
				rawModelId,
				openaiMessages: MESSAGES,
				maxTokens,
				modelParams: resolved.params,
				forcedParams: resolved.forcedParams,
				toolConfig: undefined,
				modelOptions,
			}),
	},
	{
		endpoint: "responses",
		baseKeys: RESPONSES_BASE_KEYS,
		maxTokensKey: "max_output_tokens",
		body: (rawModelId, resolved, maxOutputTokens, modelOptions) =>
			buildResponsesRequestBody({
				rawModelId,
				input: INPUT_ITEMS,
				maxOutputTokens,
				modelParams: resolved.params,
				forcedParams: resolved.forcedParams,
				toolConfig: undefined,
				modelOptions,
			}),
	},
];

suite("shared/config parameterResolution equivalence properties", () => {
	for (const side of SIDES) {
		test(`the inspector projection and the ${side.endpoint} body builder agree under the full chain, runtime options included`, async () => {
			// What would drift silently: the projection and each builder read PROVIDER_OWNED_KEYS for their endpoint, and
			// only this pairing proves that a row the inspector shows as sent is a key the body carries, and a not-sent row
			// one it drops, across the whole chain. The picker is no input of the projection: its spelling per endpoint and
			// its place in the chain are the request builders' own tests' and the HTTP contract suites'.
			const runtimeArb = fc.option(paramRecord, { nil: undefined });
			const scenarios = scenarioArb.map((s) => ({ ...s, endpoint: side.endpoint }));
			await fc.assert(
				fc.property(scenarios, runtimeArb, (s, modelOptions) => {
					// The transport side, exactly as chatClient.send composes it: the shared merge, the shared max_tokens
					// chain, then the pass-through body build over config, runtime, and forced sources.
					const resolved = resolveModelParameters(s);
					const { value: maxTokens } = resolveMaxTokens({
						forcedMaxTokens: resolved.forcedParams.max_tokens,
						runtimeMaxTokens: modelOptions?.max_tokens,
						pickerMaxTokens: undefined,
						configuredMaxTokens: resolved.params.max_tokens,
						maxOutputTokens: s.maxOutputTokens,
						defaultMaxTokens: s.defaultMaxTokens,
					});
					const body = side.body(s.rawModelId, resolved, maxTokens, modelOptions);

					const projection = projectEffectiveParameters(s);

					// The chain, restated independently: configured sent rows, then runtime options under the endpoint's
					// owned set, then the forced rows on top.
					const expected = new Map<string, unknown>();
					for (const row of projection.rows) {
						if (row.sent && row.forced === undefined) {
							expected.set(row.name, row.value);
						}
					}
					for (const [key, value] of Object.entries(modelOptions ?? {})) {
						if (!key.startsWith("_") && !PROVIDER_OWNED_KEYS[side.endpoint].has(key)) {
							expected.set(key, value);
						}
					}
					for (const row of projection.rows) {
						if (row.forced === true) {
							// max_tokens is the one forceable provider-owned key: its value rides the derivation (numeric)
							// or nothing (junk), never the pass-through body, so it is also the one forced row that can
							// render as not sent.
							if (row.name === "max_tokens") {
								assert.ok(!row.sent, "a max_tokens row exists only when non-numeric, and never passes through");
								continue;
							}
							assert.ok(row.sent, "a forced row is always sent");
							expected.set(row.name, row.value);
						}
					}

					for (const [key, value] of expected) {
						assert.ok(Object.hasOwn(body, key), `expected key ${key} missing from the body`);
						assert.deepStrictEqual(body[key], value, `body.${key} differs from the chain's value`);
					}
					for (const key of Object.keys(body)) {
						if (!side.baseKeys.has(key)) {
							assert.ok(expected.has(key), `body key ${key} not accounted for by the chain`);
						}
					}

					// The derivation line states the body's exact max tokens, under the wire's own name, whenever the one
					// thing the projection cannot know (a runtime numeric option) is absent - and always when a forced
					// value tops the chain, since forced beats runtime.
					if (typeof resolved.forcedParams.max_tokens === "number" || typeof modelOptions?.max_tokens !== "number") {
						assert.strictEqual(projection.maxTokens.value, body[side.maxTokensKey]);
					}
				}),
				{ numRuns: NUM_RUNS, seed: SEED }
			);
		});
	}

	test("the live-configuration read feeds the resolver exactly its normalized record", async () => {
		await fc.assert(
			fc.property(scenarioArb, async (s) => {
				const viaConfig = await withConfig({ "models.parameters": s.globalParameters as Record<string, unknown> }, () =>
					resolveModelParameters({
						rawModelId: s.rawModelId,
						globalParameters: getModelParametersConfig(),
						entryParameters: s.entryParameters,
					})
				);
				const viaResolver = resolveModelParameters({
					...s,
					// getModelParametersConfig normalizes what the settings file holds;
					// both sides must see the same normalized record.
					globalParameters: normalizeModelParameters(s.globalParameters),
				});
				assert.deepStrictEqual(viaConfig.params, viaResolver.params);
				assert.deepStrictEqual(viaConfig.forcedParams, viaResolver.forcedParams);
			}),
			{ numRuns: Math.min(NUM_RUNS, 60), seed: SEED }
		);
	});
});
