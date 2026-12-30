import { describe, test } from "bun:test";
import * as assert from "node:assert";
import {
	DEFAULT_REASONING_EFFORT_LEVELS,
	effectiveReasoningLevels,
	intersectSupportedReasoningEfforts,
	pickerEnumValues,
	pickerParameters,
	pickerSchema,
	reasoningEffortSchema,
	resolveSupportedReasoningEfforts,
	supportsReasoningEffort,
} from "../../../../provider/catalog/modelConfiguration";
import type { LiteLLMProvider } from "../../../../provider/catalog/schemas";
import type { EffectiveCapabilityFields } from "../../../../shared/config/capabilityResolution";
import type { ResolvedPickerMenu } from "../../../../shared/config/parameterResolution";
import type { PickerMenus } from "../../../../shared/config/recordResolution";
import { REASONING_EFFORT_MENU_KEY } from "../../../../shared/config/recordResolution";
import { expectDefined } from "../../../pureHelpers";
import { INTERSECT_CASES, RESOLVE_CASES } from "./litellmReasoningEffortCases";

const NO_MENUS: ReadonlyMap<string, ResolvedPickerMenu> = new Map();

/** Menus as the resolver hands them to the request path and the schema builder, all from one global record. */
function menus(declared: PickerMenus): ReadonlyMap<string, ResolvedPickerMenu> {
	return new Map(
		Object.entries(declared).map(([menu, options]) => [menu, { options, source: { layer: "global", key: "m" } }])
	);
}

describe("provider/catalog/modelConfiguration", () => {
	describe("reasoning-effort schema", () => {
		const property = (levels: readonly string[] = DEFAULT_REASONING_EFFORT_LEVELS) =>
			expectDefined(reasoningEffortSchema(levels).properties?.reasoningEffort);

		test("a resolved level list replaces the menu wholesale, in its own order", () => {
			assert.deepStrictEqual(property(["high", "low"]).enum, ["default", "high", "low"]);
		});

		test("unknown levels are offered verbatim with an aligned label and description", () => {
			const p = property(["low", "ultra"]);
			assert.deepStrictEqual(p.enum, ["default", "low", "ultra"]);
			assert.deepStrictEqual(p.enumItemLabels, ["Provider default", "Low", "ultra"]);
			assert.strictEqual((p.enumDescriptions as string[]).length, 3);
		});

		test("duplicate, empty, and sentinel-colliding levels sanitize away", () => {
			assert.deepStrictEqual(
				pickerEnumValues(["low", "low", "", "default", "high"]),
				["default", "low", "high"],
				'a level named "default" would alias the send-nothing sentinel, and "" cannot be a wire value'
			);
		});

		test("an empty level list leaves only the sentinel", () => {
			assert.deepStrictEqual(property([]).enum, ["default"]);
		});

		test("defaults to the sentinel, which the request path drops", () => {
			assert.strictEqual(
				property().default,
				"default",
				"the host can only unset a stored choice by re-selecting the schema default"
			);
			assert.strictEqual(
				pickerParameters({ reasoningEffort: "default" }, [REASONING_EFFORT_MENU_KEY], NO_MENUS, "chat"),
				undefined,
				"the sentinel must never reach the wire (pass-through invariant)"
			);
		});

		test("is promoted to a primary picker action", () => {
			assert.strictEqual(property().group, "navigation");
		});
	});

	describe("resolveSupportedReasoningEfforts", () => {
		// LiteLLM's resolver is the source of truth for what a deployment's flags mean (#514); the vectors are its own
		// unit tests, so a divergence here is a bug in the mirror.
		for (const { name, modelInfo, deploymentIsMapped, expected } of RESOLVE_CASES) {
			test(`LiteLLM conformance: ${name}`, () => {
				assert.deepStrictEqual(resolveSupportedReasoningEfforts(modelInfo, { deploymentIsMapped }), expected);
			});
		}

		// The reporter's four models as upstream's price map describes them today, with LiteLLM's answers.
		const reported: ReadonlyArray<{ name: string; info: Record<string, unknown>; menu: string[] | undefined }> = [
			{
				name: "claude-opus-4-8",
				info: { supports_reasoning: true, supports_xhigh_reasoning_effort: true, supports_max_reasoning_effort: true },
				menu: ["none", "minimal", "low", "medium", "high", "xhigh", "max"],
			},
			{
				name: "claude-opus-4-6",
				info: { supports_reasoning: true, supports_max_reasoning_effort: true },
				menu: ["none", "minimal", "low", "medium", "high", "max"],
			},
			{
				name: "gpt-5.4",
				info: {
					supports_reasoning: true,
					supports_none_reasoning_effort: true,
					supports_xhigh_reasoning_effort: true,
					supports_minimal_reasoning_effort: false,
				},
				menu: ["none", "low", "medium", "high", "xhigh"],
			},
			{
				name: "gpt-5.5-pro",
				info: {
					supports_reasoning: true,
					supports_none_reasoning_effort: false,
					supports_xhigh_reasoning_effort: true,
					supports_minimal_reasoning_effort: false,
					supports_low_reasoning_effort: false,
				},
				menu: ["medium", "high", "xhigh"],
			},
			{
				name: "an azure deployment spelled gpt5_series is the gpt-5 family too, so none needs an explicit true",
				info: {
					supports_reasoning: true,
					litellm_provider: "azure",
					key: "azure/my-gpt5_series-deploy",
					supports_minimal_reasoning_effort: true,
				},
				menu: ["minimal", "low", "medium", "high"],
			},
			{
				name: "an azure gpt-5-chat deployment is outside the gpt-5 family, so none stays opt-out",
				info: {
					supports_reasoning: true,
					litellm_provider: "azure",
					key: "azure/gpt-5-chat-latest",
					supports_max_reasoning_effort: true,
				},
				menu: ["none", "minimal", "low", "medium", "high", "max"],
			},
		];
		for (const { name, info, menu } of reported) {
			test(`the wire shape of ${name}`, () => {
				assert.deepStrictEqual(resolveSupportedReasoningEfforts(info, { deploymentIsMapped: false }), menu);
			});
		}

		test("non-record sources resolve to unknown", () => {
			assert.strictEqual(resolveSupportedReasoningEfforts(undefined, { deploymentIsMapped: false }), undefined);
			assert.strictEqual(
				resolveSupportedReasoningEfforts("supports_reasoning", { deploymentIsMapped: true }),
				undefined
			);
		});
	});

	describe("intersectSupportedReasoningEfforts", () => {
		for (const { name, current, resolved, expected } of INTERSECT_CASES) {
			test(`LiteLLM conformance: ${name}`, () => {
				assert.deepStrictEqual(intersectSupportedReasoningEfforts(current, resolved), expected);
			});
		}

		test("a level outside the built-in vocabulary survives the intersection when both sides carry it", () => {
			assert.deepStrictEqual(intersectSupportedReasoningEfforts(["ultra", "low"], ["low", "ultra"]), ["low", "ultra"]);
		});
	});

	describe("effectiveReasoningLevels", () => {
		const fieldsWith = (value: unknown): EffectiveCapabilityFields =>
			({ reasoning_effort_levels: { value, level: "server", shadowed: [] } }) as unknown as EffectiveCapabilityFields;

		test("reads the resolved list when one is carried", () => {
			assert.deepStrictEqual(effectiveReasoningLevels(fieldsWith(["low", "max"])), ["low", "max"]);
		});

		test("falls back to the built-in list when no level carries one", () => {
			assert.deepStrictEqual(
				effectiveReasoningLevels({} as unknown as EffectiveCapabilityFields),
				DEFAULT_REASONING_EFFORT_LEVELS
			);
		});
	});

	describe("supportsReasoningEffort", () => {
		const provider = (fields: Partial<LiteLLMProvider>): LiteLLMProvider => ({
			provider: "test",
			status: "ok",
			...fields,
		});

		test("an explicit supports_reasoning: true counts", () => {
			assert.strictEqual(supportsReasoningEffort(provider({ supports_reasoning: true })), true);
		});

		test("reasoning_effort among supported_openai_params counts when the flag is unknown", () => {
			assert.strictEqual(
				supportsReasoningEffort(provider({ supported_openai_params: ["temperature", "reasoning_effort"] })),
				true
			);
			assert.strictEqual(
				supportsReasoningEffort(provider({ supports_reasoning: null, supported_openai_params: ["reasoning_effort"] })),
				true
			);
		});

		test("an explicit supports_reasoning: false vetoes the supported-params fallback", () => {
			assert.strictEqual(
				supportsReasoningEffort(provider({ supports_reasoning: false, supported_openai_params: ["reasoning_effort"] })),
				false,
				"a disclaimed capability must not be resurrected by the params list"
			);
		});

		test("no reasoning data means no support", () => {
			assert.strictEqual(supportsReasoningEffort(provider({})), false);
			assert.strictEqual(supportsReasoningEffort(provider({ supported_openai_params: ["temperature"] })), false);
		});

		test("a flag-derived level list decides the menu, never the control's existence", () => {
			assert.strictEqual(
				supportsReasoningEffort(provider({ reasoning_effort_levels: ["low", "high"] })),
				false,
				"the gate stays the supports_reasoning/params-list judgment"
			);
		});

		test("a malformed pass-through params list is ignored", () => {
			assert.strictEqual(
				supportsReasoningEffort(provider({ supported_openai_params: "reasoning_effort" as unknown as string[] })),
				false
			);
		});
	});

	describe("pickerParameters", () => {
		const OFFERED = [REASONING_EFFORT_MENU_KEY];
		const chatPick = (modelConfiguration: unknown, menus: ReadonlyMap<string, ResolvedPickerMenu> = NO_MENUS) =>
			pickerParameters(modelConfiguration, OFFERED, menus, "chat");

		test("maps reasoningEffort onto the reasoning_effort wire key", () => {
			for (const level of DEFAULT_REASONING_EFFORT_LEVELS) {
				assert.deepStrictEqual(chatPick({ reasoningEffort: level }), { reasoning_effort: level });
			}
		});

		test("Off is a real wire value, distinct from the sentinel that sends nothing", () => {
			assert.deepStrictEqual(
				chatPick({ reasoningEffort: "none" }),
				{ reasoning_effort: "none" },
				"none must reach the wire so LiteLLM can translate it into thinking-off"
			);
		});

		test("the Responses endpoint respells the unmapped level, and only that", () => {
			assert.deepStrictEqual(pickerParameters({ reasoningEffort: "high" }, OFFERED, NO_MENUS, "responses"), {
				reasoning: { effort: "high", summary: "auto" },
			});
			const mapped = menus({ reasoningEffort: { high: { reasoning: { effort: "high", summary: "detailed" } } } });
			assert.deepStrictEqual(
				pickerParameters({ reasoningEffort: "high" }, OFFERED, mapped, "responses"),
				{ reasoning: { effort: "high", summary: "detailed" } },
				"a mapped level goes out as written, whatever the endpoint"
			);
		});

		test("an absent or empty configuration contributes nothing", () => {
			assert.strictEqual(chatPick(undefined), undefined);
			assert.strictEqual(chatPick({}), undefined);
		});

		test("the vocabulary is open: any stored string except the sentinel is user-set and goes out as-is", () => {
			assert.deepStrictEqual(chatPick({ reasoningEffort: "ultra" }), { reasoning_effort: "ultra" });
		});

		test("non-string values and the empty string drop silently", () => {
			assert.strictEqual(chatPick({ reasoningEffort: 42 }), undefined);
			assert.strictEqual(chatPick({ reasoningEffort: null }), undefined);
			assert.strictEqual(chatPick({ reasoningEffort: ["high"] }), undefined);
			assert.strictEqual(chatPick({ reasoningEffort: "" }), undefined);
		});

		test("non-object configurations contribute nothing", () => {
			assert.strictEqual(chatPick("high"), undefined);
			assert.strictEqual(chatPick(3), undefined);
		});

		test("a property no offered menu declares is never forwarded", () => {
			assert.deepStrictEqual(
				chatPick({ verbosity: "high", reasoningEffort: "low" }),
				{ reasoning_effort: "low" },
				"only menu-declared properties may reach the request body"
			);
		});

		// The reporter's case (#753): a backend that reads a numeric effort from the chat template, not reasoning_effort.
		const reporter = menus({
			reasoningEffort: {
				none: { chat_template_kwargs: { enable_thinking: false } },
				high: { chat_template_kwargs: { reasoning_effort: 75 } },
			},
		});

		test("a mapped level sends exactly the record's object; an unmapped level goes out verbatim", () => {
			assert.deepStrictEqual(chatPick({ reasoningEffort: "none" }, reporter), {
				chat_template_kwargs: { enable_thinking: false },
			});
			assert.deepStrictEqual(chatPick({ reasoningEffort: "medium" }, reporter), { reasoning_effort: "medium" });
		});

		test("a pick for a menu the served schema does not offer is stale and contributes nothing", () => {
			// The host merges saved picks without checking them against the current schema: a level picked while the
			// model still advertised reasoning keeps arriving after the control is demoted.
			assert.strictEqual(pickerParameters({ reasoningEffort: "high" }, [], reporter, "chat"), undefined);
			assert.strictEqual(pickerParameters({ reasoningEffort: "high" }, ["Thinking"], reporter, "chat"), undefined);
		});

		test("a level named like a prototype member never reads a mapping off the prototype", () => {
			assert.deepStrictEqual(chatPick({ reasoningEffort: "toString" }, reporter), { reasoning_effort: "toString" });
		});
	});

	describe("pickerSchema", () => {
		test("no reasoning control: no schema, however much a record maps", () => {
			assert.strictEqual(pickerSchema(undefined, NO_MENUS, "chat", {}), undefined);
			assert.strictEqual(
				pickerSchema(undefined, menus({ reasoningEffort: { high: { x: 1 } } }), "chat", {}),
				undefined
			);
		});

		test("a reasoningEffort mapping describes what a level sends but adds no level to the menu", () => {
			const schema = pickerSchema(
				["low", "high"],
				menus({ reasoningEffort: { high: { chat_template_kwargs: { reasoning_effort: 75 } }, ultra: { x: 1 } } }),
				"chat",
				{}
			);
			const property = expectDefined(schema?.properties?.reasoningEffort);
			assert.deepStrictEqual(property.enum, ["default", "low", "high"], "ultra is not a level the capability grants");
			assert.deepStrictEqual(property.enumDescriptions, [
				"Send no reasoning effort; the provider's own default applies",
				"Favor speed and cost over reasoning depth",
				'Sends {"chat_template_kwargs":{"reasoning_effort":75}}',
			]);
		});

		test("a description omits a value a forced field overrides and spells the cap under the endpoint's name", () => {
			const forcedOver = pickerSchema(
				["high"],
				menus({ reasoningEffort: { high: { temperature: 0.9, top_p: 1 } } }),
				"chat",
				{ temperature: 0.2 }
			);
			assert.strictEqual(forcedOver?.properties?.reasoningEffort?.enumDescriptions?.[1], 'Sends {"top_p":1}');
			const cap = pickerSchema(["high"], menus({ reasoningEffort: { high: { max_tokens: 777 } } }), "responses", {});
			assert.strictEqual(cap?.properties?.reasoningEffort?.enumDescriptions?.[1], 'Sends {"max_output_tokens":777}');
		});

		test("a description promises only what the endpoint lets through", () => {
			// The request drops owned and underscore keys from every source, so a menu that advertised them would lie.
			const chat = pickerSchema(
				["low", "high"],
				menus({
					reasoningEffort: { high: { model: "x", _note: 1, temperature: 0.2, max_tokens: 50 }, low: { model: "x" } },
				}),
				"chat",
				{}
			);
			assert.deepStrictEqual(chat?.properties?.reasoningEffort?.enumDescriptions?.slice(1), [
				"Sends no parameters",
				'Sends {"temperature":0.2,"max_tokens":50}',
			]);
			const responses = pickerSchema(
				["high"],
				menus({ reasoningEffort: { high: { messages: [], store: true, top_p: 1 } } }),
				"responses",
				{}
			);
			assert.strictEqual(
				responses?.properties?.reasoningEffort?.enumDescriptions?.[1],
				'Sends {"messages":[],"top_p":1}'
			);
		});
	});
});
