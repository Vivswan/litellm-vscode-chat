import * as l10n from "@vscode/l10n";
import type { LanguageModelConfigurationSchema } from "vscode";
import type { EffectiveCapabilityFields } from "../../shared/config/capabilityResolution";
import { capabilityField } from "../../shared/config/capabilityResolution";
import type { Endpoint } from "../../shared/config/endpoints";
import type { ResolvedPickerMenu } from "../../shared/config/parameterResolution";
import { pickerChoiceWire } from "../../shared/config/parameterResolution";
import type { PickerMenuOptions } from "../../shared/config/recordResolution";
import { PICKER_DEFAULT_OPTION, REASONING_EFFORT_MENU_KEY } from "../../shared/config/recordResolution";
import { isRecord } from "../../shared/util/json";
import type { LiteLLMProvider } from "./schemas";

/**
 * A model that returns a `configurationSchema` gets the picker's Thinking Effort menu rendered from the schema's enum
 * property; the host persists the user's choice in the provider group's settings and resolves it back into
 * `options.modelConfiguration` on every chat request. Whether the menu exists and which levels it lists are capability
 * questions; what a level sends is a parameter question, answered by a record's `_picker` directive when it maps the
 * level. Both sides live in this one module.
 */

/**
 * The built-in reasoning effort levels, in menu order: the walk's backstop when neither a `reasoning_effort_levels`
 * capability record nor the server's `supports_<level>_reasoning_effort` flags name a per-model list. "none" is a real
 * wire value (thinking off, where supported), distinct from the sentinel below, which sends nothing.
 *   A floor, not a ceiling: the level vocabulary is open -> a record can list levels this extension has never heard of
 *                                                            and the menu offers them verbatim
 *   A level a given model rejects                        -> surfaces the server's own invalid-parameter error through
 *                                                            the chat error path
 */
export const DEFAULT_REASONING_EFFORT_LEVELS = ["none", "minimal", "low", "medium", "high", "xhigh", "max"] as const;

/**
 * The localized label of a known picker value; an unknown level shows its raw wire string, a protocol term that stays
 * unlocalized. Resolved at call time, never at module level: modules load before the l10n bundle is configured.
 */
function pickerLabel(value: string): string {
	switch (value) {
		case PICKER_DEFAULT_OPTION:
			return l10n.t("Provider default");
		case "none":
			return l10n.t({ message: "Off", comment: ["Reasoning effort level label in the model picker"] });
		case "minimal":
			return l10n.t({ message: "Minimal", comment: ["Reasoning effort level label in the model picker"] });
		case "low":
			return l10n.t({ message: "Low", comment: ["Reasoning effort level label in the model picker"] });
		case "medium":
			return l10n.t({ message: "Medium", comment: ["Reasoning effort level label in the model picker"] });
		case "high":
			return l10n.t({ message: "High", comment: ["Reasoning effort level label in the model picker"] });
		case "xhigh":
			return l10n.t({ message: "Extra High", comment: ["Reasoning effort level label in the model picker"] });
		case "max":
			return l10n.t({ message: "Max", comment: ["Reasoning effort level label in the model picker"] });
		default:
			return value;
	}
}

function pickerDescription(value: string): string {
	switch (value) {
		case PICKER_DEFAULT_OPTION:
			return l10n.t("Send no reasoning effort; the provider's own default applies");
		case "none":
			return l10n.t("Ask the model to skip reasoning entirely, on models that can turn thinking off");
		case "minimal":
			return l10n.t("The fastest reasoning tier, on models that offer one below Low");
		case "low":
			return l10n.t("Favor speed and cost over reasoning depth");
		case "medium":
			return l10n.t("Balance reasoning depth against latency");
		case "high":
			return l10n.t("Spend more reasoning on harder problems");
		case "xhigh":
			return l10n.t("A deeper reasoning tier above High, on models that offer one");
		case "max":
			return l10n.t("The deepest reasoning tier, on models that offer one");
		default:
			return l10n.t('Sent as reasoning_effort "{0}"', value);
	}
}

/**
 * Sanitized rather than trusted: an option equal to the sentinel would make "send this" and "send nothing" one menu
 * entry, and an empty string cannot be a wire value.
 */
export function pickerEnumValues(options: readonly string[]): readonly string[] {
	const seen = new Set<string>([PICKER_DEFAULT_OPTION, ""]);
	const values: string[] = [PICKER_DEFAULT_OPTION];
	for (const option of options) {
		if (!seen.has(option)) {
			seen.add(option);
			values.push(option);
		}
	}
	return values;
}

type PickerProperty = NonNullable<LanguageModelConfigurationSchema["properties"]>[string];

/**
 * What a mapped level sends, as the menu's own description: the user's JSON, since it is the user's own text, cut to
 * what the endpoint lets through and no forced field overrides (pickerChoiceWire), so the menu never promises a value
 * the request drops.
 */
function mappedDescription(
	params: Readonly<Record<string, unknown>>,
	endpoint: Endpoint,
	forcedParams: Readonly<Record<string, unknown>>
): string {
	const { sent } = pickerChoiceWire(params, endpoint, forcedParams);
	return Object.keys(sent).length === 0 ? l10n.t("Sends no parameters") : l10n.t("Sends {0}", JSON.stringify(sent));
}

/**
 * Labels and descriptions are built from the values so the host's requirement that `enumItemLabels`/`enumDescriptions`
 * match the enum's length and order holds by construction. The default is the PICKER_DEFAULT_OPTION sentinel, not a
 * real effort level: an unset picker resolves to it and the request path sends nothing. A level the `_picker` directive
 * maps describes what it sends instead of the built-in prose.
 */
function reasoningEffortProperty(
	levels: readonly string[],
	mapped: PickerMenuOptions | undefined,
	endpoint: Endpoint,
	forcedParams: Readonly<Record<string, unknown>>
): PickerProperty {
	const values = pickerEnumValues(levels);
	const describe = (value: string): string => {
		const params = mapped !== undefined && Object.hasOwn(mapped, value) ? mapped[value] : undefined;
		return params === undefined ? pickerDescription(value) : mappedDescription(params, endpoint, forcedParams);
	};
	return {
		type: "string",
		title: l10n.t("Reasoning Effort"),
		description: l10n.t("How much reasoning the model puts in before it answers."),
		enum: [...values],
		enumItemLabels: values.map(pickerLabel),
		enumDescriptions: values.map(describe),
		default: PICKER_DEFAULT_OPTION,
		// Promotes the control to a primary action in the picker.
		group: "navigation",
	};
}

/** The reasoning-only schema registration advertises before any record is applied; nothing is mapped yet, so the endpoint is moot. */
export function reasoningEffortSchema(levels: readonly string[]): LanguageModelConfigurationSchema {
	return { properties: { [REASONING_EFFORT_MENU_KEY]: reasoningEffortProperty(levels, undefined, "chat", {}) } };
}

/**
 * The schema a served model carries: the Thinking Effort menu when the capability walk grants the control
 * (`reasoningLevels` present), its levels the capability's, each level describing its `_picker` mapping when the record
 * names it. `menus` holds the host-shown menus only (SERVED_PICKER_MENUS), today that one; a model without the control
 * carries no schema, however much a record maps. `endpoint` and `forcedParams` are the model's, for the descriptions
 * of what a mapped level sends.
 */
export function pickerSchema(
	reasoningLevels: readonly string[] | undefined,
	menus: ReadonlyMap<string, ResolvedPickerMenu>,
	endpoint: Endpoint,
	forcedParams: Readonly<Record<string, unknown>>
): LanguageModelConfigurationSchema | undefined {
	if (reasoningLevels === undefined) {
		return undefined;
	}
	const mapping = menus.get(REASONING_EFFORT_MENU_KEY)?.options;
	return {
		properties: {
			[REASONING_EFFORT_MENU_KEY]: reasoningEffortProperty(reasoningLevels, mapping, endpoint, forcedParams),
		},
	};
}

/**
 * The one menu order: known levels in the built-in order, unknown ones after them as they arrived. The flag-derived
 * list and modelCatalog's cross-deployment merge both sort through here, so a known level's place never depends on
 * which deployment the server listed first.
 */
export function orderedReasoningLevels(levels: Iterable<string>): string[] {
	const present = new Set(levels);
	const known = DEFAULT_REASONING_EFFORT_LEVELS.filter((level) => present.has(level));
	const unknown = [...present].filter(
		(level) => !(DEFAULT_REASONING_EFFORT_LEVELS as readonly string[]).includes(level)
	);
	return [...known, ...unknown];
}

/** The flags LiteLLM reads, by polarity; medium and high have no flag and are always on for a reasoning model. */
const OPT_OUT_EFFORT_FLAGS = {
	minimal: "supports_minimal_reasoning_effort",
	low: "supports_low_reasoning_effort",
} as const;
const OPT_IN_EFFORT_FLAGS = { xhigh: "supports_xhigh_reasoning_effort", max: "supports_max_reasoning_effort" } as const;
const NONE_EFFORT_FLAG = "supports_none_reasoning_effort";
const EFFORT_FLAGS: readonly string[] = [
	NONE_EFFORT_FLAG,
	...Object.values(OPT_OUT_EFFORT_FLAGS),
	...Object.values(OPT_IN_EFFORT_FLAGS),
];

/** LiteLLM's `is None`: JSON null and an absent key read alike. */
function isUnset(value: unknown): boolean {
	return value === undefined || value === null;
}

/**
 * LiteLLM's litellm/router_utils/reasoning_effort_capability.py, mirrored for a proxy that predates
 * /model_group/info's supported_reasoning_efforts; the vectors in litellmReasoningEffortCases.ts are LiteLLM's own.
 * undefined is "unknown" and never narrows a group; [] is a model that takes no level. Two inputs LiteLLM has and the
 * wire does not: the cost-map twin merge (a prefixed entry's flags inherited from its unprefixed twin) stays
 * server-side, and discovery passes deploymentIsMapped false, so a flagless entry is unknown, never an empty menu.
 */
export function resolveSupportedReasoningEfforts(
	modelInfo: unknown,
	options: { readonly deploymentIsMapped: boolean }
): string[] | undefined {
	if (!isRecord(modelInfo)) {
		return undefined;
	}
	if (modelInfo.supports_reasoning === false) {
		return [];
	}
	const hasFlag = EFFORT_FLAGS.some((flag) => !isUnset(modelInfo[flag]));
	if (modelInfo.supports_reasoning !== true && !hasFlag) {
		return options.deploymentIsMapped ? [] : undefined;
	}
	const declared = modelInfo.reasoning_effort_levels;
	if (Array.isArray(declared)) {
		return DEFAULT_REASONING_EFFORT_LEVELS.filter((level) => declared.includes(level));
	}
	if (!hasFlag) {
		return undefined;
	}
	const allowed = new Set<string>(["medium", "high"]);
	for (const [level, flag] of Object.entries(OPT_OUT_EFFORT_FLAGS)) {
		if (modelInfo[flag] !== false) {
			allowed.add(level);
		}
	}
	for (const [level, flag] of Object.entries(OPT_IN_EFFORT_FLAGS)) {
		if (modelInfo[flag] === true) {
			allowed.add(level);
		}
	}
	if (supportsNoneReasoningEffort(modelInfo)) {
		allowed.add("none");
	}
	return DEFAULT_REASONING_EFFORT_LEVELS.filter((level) => allowed.has(level));
}

/**
 * Opt-in only where LiteLLM's request path refuses the level: its azure gpt-5 config raises on reasoning_effort "none"
 * without an explicit true, and that config is selected for the gpt-5 and gpt-6 names (minus gpt-5-chat) plus any
 * deployment spelled gpt5_series.
 */
function supportsNoneReasoningEffort(modelInfo: Record<string, unknown>): boolean {
	const flag = modelInfo[NONE_EFFORT_FLAG];
	const key = modelInfo.key;
	if (modelInfo.litellm_provider !== "azure" || typeof key !== "string" || !isAzureGpt5Family(key)) {
		return flag !== false;
	}
	return flag === true;
}

function isAzureGpt5Family(model: string): boolean {
	const bare = model.split("/").at(-1) ?? model;
	const reasoningSeries = (model.includes("gpt-5") || model.includes("gpt-6")) && !bare.includes("gpt-5-chat");
	return reasoningSeries || model.includes("gpt5_series");
}

/**
 * LiteLLM's group merge: a deployment resolved to unknown never narrows, and a level survives only when every
 * deployment with an answer accepts it, so the group offers nothing routing could reject. One departure from the
 * Python: a level outside the built-in vocabulary survives when both sides carry it, because the user's own levels are
 * open here and LiteLLM's are an enum.
 */
export function intersectSupportedReasoningEfforts(
	current: readonly string[] | undefined,
	resolved: readonly string[] | undefined
): string[] | undefined {
	if (resolved === undefined) {
		return current === undefined ? undefined : [...current];
	}
	if (current === undefined) {
		return [...resolved];
	}
	const keep = new Set(resolved);
	return orderedReasoningLevels(current.filter((level) => keep.has(level)));
}

/**
 * The extra validation is a backstop: every source of the field is kind-validated already, so a non-string-array
 * cannot arise; falling back keeps the menu total anyway.
 */
export function effectiveReasoningLevels(fields: EffectiveCapabilityFields): readonly string[] {
	const value = capabilityField(fields, "reasoning_effort_levels")?.value;
	return Array.isArray(value) && value.every((level) => typeof level === "string")
		? (value as readonly string[])
		: DEFAULT_REASONING_EFFORT_LEVELS;
}

/**
 * An explicit supports_reasoning: false is a veto: a deployment merge ANDs the flag across deployments but only
 * intersects the supported-params lists, so without the veto a params list could resurrect a capability one deployment
 * explicitly disclaimed.
 *   The per-level flags -> decide the menu's contents, never the control's existence
 */
export function supportsReasoningEffort(provider: LiteLLMProvider): boolean {
	if (provider.supports_reasoning === false) {
		return false;
	}
	if (provider.supports_reasoning === true) {
		return true;
	}
	const params: unknown = provider.supported_openai_params;
	return Array.isArray(params) && params.includes("reasoning_effort");
}

/**
 * One menu's pick, or undefined for no pick: non-strings drop because the host merges the group's stored settings in
 * verbatim, unchecked against the schema. The sentinel drops too, which is how an unset menu sends nothing: the host
 * can only unset a stored choice by selecting the schema default, so every menu opens with it, and it never reaches the
 * wire.
 */
function pickedOption(modelConfiguration: Readonly<Record<string, unknown>>, menu: string): string | undefined {
	const value = Object.hasOwn(modelConfiguration, menu) ? modelConfiguration[menu] : undefined;
	return typeof value === "string" && value !== "" && value !== PICKER_DEFAULT_OPTION ? value : undefined;
}

/**
 * The unmapped Thinking Effort level in each endpoint's spelling; the Responses one asks for a summary so the host
 * can show the thinking. Only this built-in pick is respelled: user records, runtime options, and mapped choices reach
 * LiteLLM as written.
 */
function reasoningEffortParams(level: string, endpoint: Endpoint): Readonly<Record<string, unknown>> {
	return endpoint === "responses" ? { reasoning: { effort: level, summary: "auto" } } : { reasoning_effort: level };
}

/**
 * The picker configuration's contribution to a request: the Thinking Effort level's `_picker` mapping when the record
 * names the level, else the verbatim level in the endpoint's spelling; undefined when nothing is picked. The pick counts
 * only when the served schema offers the menu (`offered`, ParsedModelMetadata.pickerMenus): the host merges saved picks
 * without checking them against the current schema, so a level picked while the model still advertised reasoning keeps
 * arriving after the control is gone, and a host-added property is never a menu.
 */
export function pickerParameters(
	modelConfiguration: unknown,
	offered: readonly string[],
	menus: ReadonlyMap<string, ResolvedPickerMenu>,
	endpoint: Endpoint
): Readonly<Record<string, unknown>> | undefined {
	if (!isRecord(modelConfiguration) || !offered.includes(REASONING_EFFORT_MENU_KEY)) {
		return undefined;
	}
	const level = pickedOption(modelConfiguration, REASONING_EFFORT_MENU_KEY);
	if (level === undefined) {
		return undefined;
	}
	const mapping = menus.get(REASONING_EFFORT_MENU_KEY)?.options;
	return mapping !== undefined && Object.hasOwn(mapping, level)
		? mapping[level]
		: reasoningEffortParams(level, endpoint);
}
