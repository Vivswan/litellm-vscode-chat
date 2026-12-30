/**
 * The attach-side application of modelCapabilities: registration and the discovery cache stay config-free, and these
 * functions decorate the models a refresh actually serves. Both rebuild dependent artifacts coherently from the
 * effective fields (token limits, capability flags, the reasoning control) instead of hand-patching, and both are
 * idempotent: the resolver reads the untouched serverDeclared baseline riding each model, never previously patched
 * values.
 */

import type {
	CapabilityCatalogLookup,
	CapabilityDiagnostic,
	CapabilityLevel,
	EffectiveCapabilityFields,
	ModelCapabilitiesRecord,
} from "../../shared/config/capabilityResolution";
import {
	CAPABILITY_LEVEL_ORDER,
	capabilityField,
	consumedFieldsOfKind,
} from "../../shared/config/capabilityResolution";
import { type Endpoint, endpointOrDefault } from "../../shared/config/endpoints";
import type { ModelParametersRecord } from "../../shared/config/parameterResolution";
import type { ModelResolutionTable } from "../../shared/config/resolutionTable";
import { getCurrencySymbol } from "../../shared/config/settings";
import type { ServerConfig } from "../../shared/servers";
import type { PreAttachModelInfo } from "./groupModels";
import { buildExposedModelId } from "./modelCatalog";
import { effectiveReasoningLevels, pickerSchema } from "./modelConfiguration";
import type { ModelPricing } from "./registration";
import { COMMON_MODEL_FIELDS, pricingFromCosts, serverDisplayContext } from "./registration";
import type { DeclaredPerTokenCosts } from "./schemas";

export interface CapabilityOverrideOptions {
	/** The modelCapabilities setting as normalizeModelCapabilities returns it. */
	readonly globalCapabilities: ModelCapabilitiesRecord;
	/** The matched declared entry's own capability records, when the served server has one. */
	readonly entryCapabilities?: ModelCapabilitiesRecord | undefined;
	/** The models.parameters setting as the request path reads it: the `_picker` menus ride the schema from here. */
	readonly globalParameters: ModelParametersRecord;
	/** The matched declared entry's own parameters records, matched like entryCapabilities. */
	readonly entryParameters?: ModelParametersRecord | undefined;
	/**
	 * The matched declared entry's discovery.declared model IDs: exact IDs to register when discovery does not list
	 * them, inert when it does.
	 */
	readonly entryDeclaredModels?: readonly string[] | undefined;
	readonly catalog: CapabilityCatalogLookup;
	/** The provider-shared flat resolution table; every resolve here goes through it. */
	readonly resolution: ModelResolutionTable;
	/** Classification-only logging (record keys and field names are user configuration, never response text). */
	readonly log: (message: string, data?: unknown) => void;
	/**
	 * The advisory sink for informational notes (output channel only, never the issue-report buffer). Applying an open
	 * field as-is is a feature and recurs on every serve pass, so it must not consume the issue reporter's small
	 * ring-buffer budget; real record problems go through `log`.
	 */
	readonly logAdvisory: (message: string, data?: unknown) => void;
}

const COST_FIELDS = consumedFieldsOfKind("cost");

/**
 * Rebuild the picker's pricing block from the effective cost fields, through the SAME converter registration used. A
 * raw zero pair here is user-written on at least one side (the server's 0/0 no-pricing stamp died at discovery ingest
 * and never enters the walk), and pricingFromCosts prices it as genuinely free on purpose.
 */
export function pricingFieldsFromEffective(fields: EffectiveCapabilityFields, currencySymbol: string): ModelPricing {
	const costs: DeclaredPerTokenCosts = {};
	for (const name of COST_FIELDS) {
		const value = capabilityField(fields, name)?.value;
		if (typeof value === "number") {
			costs[name] = value;
		}
	}
	return pricingFromCosts(costs, currencySymbol);
}

const LEVEL_RANK: Readonly<Record<CapabilityLevel, number>> = Object.fromEntries(
	CAPABILITY_LEVEL_ORDER.map((level, rank) => [level, rank])
) as Record<CapabilityLevel, number>;

/**
 * A winning params list WITHOUT reasoning_effort demotes, which is how a user turns the control off.
 * The flag's floor level is the walk's backstop `false`, not an explicit demotion, so it counts as no signal.
 */
export function reasoningGate(fields: EffectiveCapabilityFields): boolean {
	const flag = fields.supports_reasoning;
	const params = capabilityField(fields, "supported_openai_params");
	if (params === undefined) {
		return flag.value;
	}
	const paramsListReasoning = Array.isArray(params.value) && params.value.includes("reasoning_effort");
	if (flag.level === "floor") {
		return paramsListReasoning;
	}
	return LEVEL_RANK[flag.level] <= LEVEL_RANK[params.level] ? flag.value : paramsListReasoning;
}

function promptCachingFrom(fields: EffectiveCapabilityFields): boolean {
	return capabilityField(fields, "supports_prompt_caching")?.value === true;
}

function reasoningReplayFrom(fields: EffectiveCapabilityFields): boolean {
	return capabilityField(fields, "replay_reasoning_content")?.value === true;
}

function endpointFrom(fields: EffectiveCapabilityFields): Endpoint {
	return endpointOrDefault(capabilityField(fields, "endpoint")?.value);
}

/**
 * The Configure Model schema from the effective fields and the `_picker` menus: the reasoning gate decides whether the
 * Thinking Effort menu exists, and the parameters resolution (the same cached one requests read) supplies the menus. A
 * model with no control resolves no parameters here: nothing of theirs could reach its schema, and a serve pass walks
 * every model.
 */
function configurationSchemaFrom(
	opts: CapabilityOverrideOptions,
	serverId: string,
	rawModelId: string,
	fields: EffectiveCapabilityFields
): Pick<PreAttachModelInfo, "configurationSchema"> {
	if (!reasoningGate(fields)) {
		return {};
	}
	const { picker, forcedParams } = opts.resolution.resolveParameters(serverId, rawModelId, {
		globalParameters: opts.globalParameters,
		entryParameters: opts.entryParameters,
	});
	const schema = pickerSchema(effectiveReasoningLevels(fields), picker, endpointFrom(fields), forcedParams);
	return schema === undefined ? {} : { configurationSchema: schema };
}

/**
 * One log line per distinct record diagnostic per pass, so a record shared by many models logs once; keys and field
 * names are user configuration, never response-derived text (values never log). An unrecognized key is informational -
 * the open vocabulary applies it as-is - while every other kind names a real problem the resolution ignored.
 */
function diagnosticLogger(
	opts: Pick<CapabilityOverrideOptions, "log" | "logAdvisory">
): (diagnostics: readonly CapabilityDiagnostic[]) => void {
	const seen = new Set<string>();
	return (diagnostics) => {
		for (const diagnostic of diagnostics) {
			const key = JSON.stringify([diagnostic.kind, diagnostic.layer, diagnostic.recordKey, diagnostic.key]);
			if (!seen.has(key)) {
				seen.add(key);
				if (diagnostic.kind === "unrecognized-key") {
					opts.logAdvisory("Applying an unrecognized capability field as-is", diagnostic);
				} else {
					opts.log("Ignoring a modelCapabilities record problem", diagnostic);
				}
			}
		}
	};
}

const MODEL_PRICING_KEYS = Object.keys({
	inputCost: true,
	outputCost: true,
	cacheCost: true,
	cacheWriteCost: true,
	longContextInputCost: true,
	longContextOutputCost: true,
	longContextCacheCost: true,
	longContextCacheWriteCost: true,
	priceCategory: true,
	pricing: true,
} satisfies Record<keyof ModelPricing, true>) as readonly (keyof ModelPricing)[];

function withoutPricing<T extends ModelPricing>(info: T): Omit<T, keyof ModelPricing> {
	const rest: Record<string, unknown> = { ...info };
	for (const key of MODEL_PRICING_KEYS) {
		delete rest[key];
	}
	return rest as unknown as Omit<T, keyof ModelPricing>;
}

/**
 * Every model is rebuilt from the effective fields on every pass, never returned as-is: the status window's
 * stale-served copies were rebuilt under an EARLIER configuration, so a copy that looks settled may still carry a
 * removed override, and an unconditional rebuild heals it with no field-by-field check to miss. Pricing is re-derived
 * from the effective cost fields, which the walk never fills from the catalog.
 */
export function applyCapabilityOverrides(
	infos: readonly PreAttachModelInfo[],
	server: ServerConfig,
	opts: CapabilityOverrideOptions
): readonly PreAttachModelInfo[] {
	const logDiagnostics = diagnosticLogger(opts);
	// Read once per pass, so every rebuilt pricing label carries the same symbol.
	const currencySymbol = getCurrencySymbol();
	return infos.map((info) => {
		const rawModelId = info.litellm.rawModelId;
		const effective = opts.resolution.resolveCapabilities(server.id, rawModelId, {
			globalCapabilities: opts.globalCapabilities,
			entryCapabilities: opts.entryCapabilities,
			catalog: opts.catalog,
			serverDeclared: info.litellm.serverDeclared,
		});
		logDiagnostics(effective.diagnostics);
		const fields = effective.fields;
		// The menus and the price are effective configuration too, so both rebuild from scratch: a price the walk no
		// longer justifies, or a menu a record no longer declares, never survives.
		const { configurationSchema: _replaced, ...rest } = info;
		const base = withoutPricing(rest);
		return {
			...base,
			maxInputTokens: fields.max_input_tokens.value,
			maxOutputTokens: fields.max_output_tokens.value,
			capabilities: {
				...info.capabilities,
				toolCalling: fields.supports_function_calling.value,
				imageInput: fields.supports_vision.value,
			},
			...pricingFieldsFromEffective(fields, currencySymbol),
			...configurationSchemaFrom(opts, server.id, rawModelId, fields),
			litellm: {
				...info.litellm,
				supportsPromptCaching: promptCachingFrom(fields),
				defaultMaxTokens: effective.defaultMaxTokens,
				supportsAudioInput: fields.supports_audio_input.value,
				replayReasoningContent: reasoningReplayFrom(fields),
				endpoint: endpointFrom(fields),
			},
		} satisfies PreAttachModelInfo;
	});
}

/**
 * Declared models are rebuilt every serve and never persisted, so removing a declared ID takes effect on
 * the next serve, even mid-outage. Inertness is judged against the DISCOVERED raw IDs, not the registered
 * ones, since registration.ts may emit only synthetic variants (`foo:cheapest`) of a discovered `foo`.
 */
export function synthesizeDeclaredModels(
	discoveredRawIds: ReadonlySet<string>,
	reservedExposedIds: ReadonlySet<string>,
	server: ServerConfig,
	serverCount: number,
	opts: CapabilityOverrideOptions
): readonly PreAttachModelInfo[] {
	const logDiagnostics = diagnosticLogger(opts);
	// Same one-read-per-pass rule as applyCapabilityOverrides.
	const currencySymbol = getCurrencySymbol();
	const specs = [...new Set(opts.entryDeclaredModels ?? [])].map((rawId) => ({ rawId, layer: "entry" as const }));
	const display = serverDisplayContext(server, serverCount);
	const infos: PreAttachModelInfo[] = [];
	for (const spec of specs) {
		if (discoveredRawIds.has(spec.rawId)) {
			continue;
		}
		const exposedId = buildExposedModelId(spec.rawId, server.id, serverCount);
		if (reservedExposedIds.has(exposedId)) {
			opts.log("Suppressing a declared model: the declared ID collides with a registered model ID", {
				modelId: spec.rawId,
				layer: spec.layer,
			});
			continue;
		}
		const effective = opts.resolution.resolveCapabilities(server.id, spec.rawId, {
			globalCapabilities: opts.globalCapabilities,
			entryCapabilities: opts.entryCapabilities,
			catalog: opts.catalog,
			serverDeclared: { kind: "declared" },
		});
		// Field problems in a declared model's records usually have no discovered model to surface through, so this
		// resolve is their one log seam.
		logDiagnostics(effective.diagnostics);
		const fields = effective.fields;
		infos.push({
			...COMMON_MODEL_FIELDS,
			detail: display.detail,
			id: exposedId,
			name: `${display.namePrefix}${spec.rawId}`,
			tooltip: display.tooltip,
			family: "litellm",
			maxInputTokens: fields.max_input_tokens.value,
			maxOutputTokens: fields.max_output_tokens.value,
			capabilities: {
				toolCalling: fields.supports_function_calling.value,
				imageInput: fields.supports_vision.value,
			},
			// The same effective-field reads as applyCapabilityOverrides, over the declared baseline (no server level
			// at all): a user cost record prices a declared model, and the caching and reasoning gates apply alike.
			...pricingFieldsFromEffective(fields, currencySymbol),
			...configurationSchemaFrom(opts, server.id, spec.rawId, fields),
			litellm: {
				rawModelId: spec.rawId,
				supportsPromptCaching: promptCachingFrom(fields),
				defaultMaxTokens: effective.defaultMaxTokens,
				supportsAudioInput: fields.supports_audio_input.value,
				replayReasoningContent: reasoningReplayFrom(fields),
				endpoint: endpointFrom(fields),
				declared: true,
				serverDeclared: { kind: "declared" },
			},
		} satisfies PreAttachModelInfo);
	}
	return infos;
}
