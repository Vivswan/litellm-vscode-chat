import type { LanguageModelChatInformation } from "vscode";
import type { ServerDeclaredCapabilities } from "../../shared/config/capabilityResolution";
import { DEFAULT_ENDPOINT, type Endpoint } from "../../shared/config/endpoints";
import { getCurrencySymbol } from "../../shared/config/settings";
import type { ServerWithKey } from "../../shared/servers";
import { normalizeCostPerToken } from "../../shared/util/numbers";
import type { DiscoveryLog } from "./discoveryLog";
import type { PreAttachModelInfo } from "./groupModels";
import {
	buildExposedModelId,
	collapseTokenLimits,
	deriveTokenConstraints,
	discoveredCapabilityBaseline,
	replaysReasoningContent,
	reportedReasoningLevels,
} from "./modelCatalog";
import { DEFAULT_REASONING_EFFORT_LEVELS, reasoningEffortSchema, supportsReasoningEffort } from "./modelConfiguration";
import type { LiteLLMModelItem, LiteLLMProvider, PerTokenCosts, TokenConstraints } from "./schemas";
import { supportsTools } from "./schemas";

export interface RegistrationResult {
	/** Pre-attach on purpose: registration output must never carry a group's credentials. */
	infos: PreAttachModelInfo[];
}

/**
 * Real provider names (LiteLLM's litellm_provider, or a providers-array entry's name) make
 * `vscode.lm.selectChatModels({ family })` useful to other extensions.
 */
function familyFromProvider(provider: LiteLLMProvider): string {
	return provider.provider.length > 0 ? provider.provider : "litellm";
}

/** The pre-override stamp: the endpoint the server level holds, else the default an absent value reads as on the request path. */
function serverEndpoint(baseline: ServerDeclaredCapabilities): Endpoint {
	return baseline.kind === "discovered" ? (baseline.values.endpoint ?? DEFAULT_ENDPOINT) : DEFAULT_ENDPOINT;
}

/** VS Code's pricing unit is cost per million tokens; LiteLLM reports cost per token. */
const TOKENS_PER_MILLION = 1_000_000;
/** Per-token costs are tiny binary fractions, so the bare multiplication yields noise. */
const COST_DECIMALS = 1_000_000;

type BasePricingKey = "inputCost" | "outputCost" | "cacheCost" | "cacheWriteCost";
type LongContextPricingKey =
	| "longContextInputCost"
	| "longContextOutputCost"
	| "longContextCacheCost"
	| "longContextCacheWriteCost";
export type ModelPricing = Pick<
	LanguageModelChatInformation,
	BasePricingKey | LongContextPricingKey | "priceCategory" | "pricing"
>;

/**
 * The blend weights input over output 3:1, a typical input-heavy chat workload. Only these four literals ever go out:
 * the host renders any other string through a capitalized "<Foo> cost" fallback.
 */
function priceCategoryFor(inputCost: number, outputCost: number): "low" | "medium" | "high" | "very_high" {
	const blended = (3 * inputCost + outputCost) / 4;
	if (blended < 1) {
		return "low";
	}
	if (blended < 8) {
		return "medium";
	}
	return blended < 40 ? "high" : "very_high";
}

/**
 * Capability data decides whether the control exists: entries whose every backing provider advertises reasoning
 * support get the schema.
 *   a merged deployment group whose intersection already demoted the flag -> stays without it
 *   Bare /v1/models entries                                                -> have no provider data and never
 *                                                                             advertise it
 */
function configurationSchemaFor(
	providers: readonly LiteLLMProvider[],
	reasoningEfforts: LiteLLMModelItem["reasoningEfforts"]
): Pick<LanguageModelChatInformation, "configurationSchema"> {
	if (providers.length === 0 || !providers.every(supportsReasoningEffort)) {
		return {};
	}
	// The proxy's own menu outranks what the providers' flags resolved to; its null is "unknown", the built-in list.
	const levels = reasoningEfforts === undefined ? reportedReasoningLevels(providers) : (reasoningEfforts ?? undefined);
	return { configurationSchema: reasoningEffortSchema(levels ?? DEFAULT_REASONING_EFFORT_LEVELS) };
}

/**
 * Registration prices only entries whose route pins the serving deployment's COST; for the cheapest/fastest
 * aggregates and the untooled base entry the proxy's routing decides what a request costs, so only a user
 * cost record can put a number on them.
 *
 *   long-context tier -> rides only beside its base field (alone it would face an empty Default cell) and
 *                        is omitted when equal to it, since the host shows tiers only when they differ
 *   `pricing` label   -> the hover's numeric cost table is entitlement-gated, so for a typical LiteLLM user
 *                        this label is the only cost line the hover can show
 */
export function pricingFromCosts(costs: Readonly<PerTokenCosts>, currencySymbol: string): ModelPricing {
	// The raw zero pair, before the per-million rounding: pairs that merely ROUND to 0/0 must not borrow its
	// genuinely-free display (see the badge gate below).
	const zeroPair =
		normalizeCostPerToken(costs.input_cost_per_token) === 0 && normalizeCostPerToken(costs.output_cost_per_token) === 0;
	const fields: { -readonly [K in keyof ModelPricing]?: ModelPricing[K] } = {};
	const toPerMillion = (perToken: unknown): number | undefined => {
		const cost = normalizeCostPerToken(perToken);
		if (cost === undefined) {
			return undefined;
		}
		const perMillion = Math.round(cost * TOKENS_PER_MILLION * COST_DECIMALS) / COST_DECIMALS;
		// The multiply can overflow a finite-but-absurd declared cost to Infinity.
		return Number.isFinite(perMillion) ? perMillion : undefined;
	};
	const set = (baseKey: BasePricingKey, longKey: LongContextPricingKey, perToken: unknown, longPerToken: unknown) => {
		const base = toPerMillion(perToken);
		if (base === undefined) {
			return;
		}
		fields[baseKey] = base;
		const long = toPerMillion(longPerToken);
		if (long !== undefined && long !== base) {
			fields[longKey] = long;
		}
	};
	set("inputCost", "longContextInputCost", costs.input_cost_per_token, costs.long_context_input_cost_per_token);
	set("outputCost", "longContextOutputCost", costs.output_cost_per_token, costs.long_context_output_cost_per_token);
	set(
		"cacheCost",
		"longContextCacheCost",
		costs.cache_read_input_token_cost,
		costs.long_context_cache_read_input_token_cost
	);
	set(
		"cacheWriteCost",
		"longContextCacheWriteCost",
		costs.cache_creation_input_token_cost,
		costs.long_context_cache_creation_input_token_cost
	);
	// The relative-cost badge and the display label need both sides of the price (one-sided pricing is an
	// incomplete signal) and derive from the base tier only: the longContext* costs describe an opt-in regime, not the
	// headline cost.
	//   on sub-unit dust, "$0 in / $0 out" plus a "low" badge would present it as free -> A pair that BOTH rounded to 0
	//                                                                                      gets neither label nor badge
	// The `zeroPair` disjunct is what keeps a RAW zero pair - which can only be user-written "this model is genuinely
	// free" (the server's stamp died at ingest) - carrying both on purpose; deleting it would strip the free label
	// exactly from the models priced free deliberately.
	if (
		fields.inputCost !== undefined &&
		fields.outputCost !== undefined &&
		(fields.inputCost > 0 || fields.outputCost > 0 || zeroPair)
	) {
		fields.priceCategory = priceCategoryFor(fields.inputCost, fields.outputCost);
		// The label takes the configured usage.currencySymbol verbatim (display only, never a conversion), like every
		// other cost surface.
		fields.pricing = `${currencySymbol}${fields.inputCost} in / ${currencySymbol}${fields.outputCost} out per 1M tokens`;
	}
	return fields;
}

/**
 * isBYOK marks the model as served with user-supplied credentials; the explicit flag pins the value against a future
 * host default change. Shared with capabilityOverrides.ts, whose synthesized declared models must carry the same
 * registration-wide fields.
 *   isUserSelectable -> must be an explicit true
 */
export const COMMON_MODEL_FIELDS = {
	version: "1.0.0",
	isBYOK: true,
	isUserSelectable: true,
} as const;

export interface ServerDisplayContext {
	readonly detail: string;
	readonly namePrefix: string;
	/** The base tooltip (deployment and bare entries); group-shape entries compose their own. */
	readonly tooltip: string;
}

/** Shared with capabilityOverrides.ts, so synthesized declared models render like their discovered neighbors. */
export function serverDisplayContext(server: Pick<ServerWithKey, "label">, serverCount: number): ServerDisplayContext {
	return {
		detail: serverCount > 1 ? server.label : "LiteLLM",
		namePrefix: serverCount > 1 ? `[${server.label}] ` : "",
		tooltip: serverCount > 1 ? `LiteLLM via ${server.label}` : "LiteLLM",
	};
}

export function buildModelInfos(
	models: LiteLLMModelItem[],
	server: ServerWithKey,
	serverCount: number,
	log: DiscoveryLog
): RegistrationResult {
	const { detail, namePrefix, tooltip } = serverDisplayContext(server, serverCount);
	// Read once per build, not per model: every pricing label in one pass carries the same symbol. A change between
	// passes heals at attach time.
	const currencySymbol = getCurrencySymbol();
	const common = {
		detail,
		...COMMON_MODEL_FIELDS,
	} as const;

	function entriesForModel(m: LiteLLMModelItem): PreAttachModelInfo[] {
		const shape = m.shape;
		const rawModalities = m.architecture?.input_modalities;
		// The server reported modalities only when the array is present, which is what the baseline keys its
		// vision/audio presence on; the gates below read the empty stand-in, so an unreported modality is exactly a
		// missing one and both flags stay strictly boolean.
		const modalities = Array.isArray(rawModalities) ? rawModalities : undefined;
		const reportedModalities = modalities ?? [];
		const vision = reportedModalities.includes("image");
		// LiteLLM capability data only; VS Code has no audio capability flag, so this rides the litellm metadata and
		// gates message conversion.
		const audioInput = reportedModalities.includes("audio");
		// Costs join the baseline only at the shapes this registration prices: the walk's server level must never offer
		// a price the picker refused to advertise.
		const baselineFor = (
			providers: readonly LiteLLMProvider[],
			limits: TokenConstraints,
			toolCalling: boolean,
			reasoning: boolean,
			costs?: Readonly<PerTokenCosts>
		) =>
			discoveredCapabilityBaseline({
				providers,
				limits,
				modalities,
				toolCalling,
				reasoning,
				costs,
				reasoningEfforts: m.reasoningEfforts,
				endpoint: m.endpoint,
			});

		switch (shape.kind) {
			case "deployment": {
				const provider = shape.provider;
				const constraints = shape.limits;
				const exposedId = buildExposedModelId(m.id, server.id, serverCount);
				const serverDeclared = baselineFor(
					[provider],
					constraints,
					supportsTools(provider),
					supportsReasoningEffort(provider),
					provider
				);
				return [
					{
						...common,
						id: exposedId,
						name: `${namePrefix}${m.id}`,
						tooltip,
						family: familyFromProvider(provider),
						maxInputTokens: constraints.maxInputTokens,
						maxOutputTokens: constraints.maxOutputTokens,
						capabilities: {
							toolCalling: supportsTools(provider),
							imageInput: vision,
						},
						...pricingFromCosts(provider, currencySymbol),
						...configurationSchemaFor([provider], m.reasoningEfforts),
						litellm: {
							rawModelId: m.id,
							supportsPromptCaching: provider.supports_prompt_caching === true,
							defaultMaxTokens: constraints.defaultMaxTokens,
							supportsAudioInput: audioInput,
							replayReasoningContent: replaysReasoningContent([provider]),
							endpoint: serverEndpoint(serverDeclared),
							serverDeclared,
						},
					} satisfies PreAttachModelInfo,
				];
			}

			case "bare": {
				const constraints = deriveTokenConstraints(undefined);
				const exposedId = buildExposedModelId(m.id, server.id, serverCount);
				const serverDeclared = baselineFor([], constraints, true, false);
				return [
					{
						...common,
						id: exposedId,
						name: `${namePrefix}${m.id}`,
						tooltip,
						family: "litellm",
						maxInputTokens: constraints.maxInputTokens,
						maxOutputTokens: constraints.maxOutputTokens,
						capabilities: {
							toolCalling: true,
							imageInput: vision,
						},
						litellm: {
							rawModelId: m.id,
							supportsPromptCaching: false,
							defaultMaxTokens: constraints.defaultMaxTokens,
							supportsAudioInput: audioInput,
							replayReasoningContent: false,
							endpoint: serverEndpoint(serverDeclared),
							serverDeclared,
						},
					} satisfies PreAttachModelInfo,
				];
			}

			case "group": {
				const providers = shape.providers;
				const [firstTool, ...restTools] = providers.filter(supportsTools);
				const toolProviders = firstTool === undefined ? [] : [firstTool, ...restTools];
				const entries: PreAttachModelInfo[] = [];

				if (firstTool !== undefined) {
					// The aggregates stand for whichever tool-capable provider the proxy routes to, so they advertise
					// the conservative collapse (the same rule deployment merging applies): never more than the
					// strictest provider's standalone constraints.
					const constraints = collapseTokenLimits([
						deriveTokenConstraints(firstTool),
						...restTools.map(deriveTokenConstraints),
					]);
					const aggregatePromptCaching = toolProviders.every((p) => p.supports_prompt_caching === true);
					const aggregateDeclared = baselineFor(
						toolProviders,
						constraints,
						true,
						toolProviders.every(supportsReasoningEffort)
					);
					const aggregateMetadata = {
						supportsPromptCaching: aggregatePromptCaching,
						defaultMaxTokens: constraints.defaultMaxTokens,
						supportsAudioInput: audioInput,
						replayReasoningContent: replaysReasoningContent(toolProviders),
						endpoint: serverEndpoint(aggregateDeclared),
						serverDeclared: aggregateDeclared,
					};
					const aggregateConfigurationSchema = configurationSchemaFor(toolProviders, m.reasoningEfforts);
					const aggregateCapabilities = {
						toolCalling: true,
						imageInput: vision,
					};

					const cheapestRaw = `${m.id}:cheapest`;
					const fastestRaw = `${m.id}:fastest`;
					const cheapestId = buildExposedModelId(cheapestRaw, server.id, serverCount);
					const fastestId = buildExposedModelId(fastestRaw, server.id, serverCount);

					entries.push({
						...common,
						id: cheapestId,
						name: `${namePrefix}${m.id} (cheapest)`,
						tooltip: `LiteLLM via the cheapest provider${serverCount > 1 ? ` on ${server.label}` : ""}`,
						family: "litellm",
						maxInputTokens: constraints.maxInputTokens,
						maxOutputTokens: constraints.maxOutputTokens,
						capabilities: aggregateCapabilities,
						...aggregateConfigurationSchema,
						litellm: { rawModelId: cheapestRaw, ...aggregateMetadata },
					} satisfies PreAttachModelInfo);

					entries.push({
						...common,
						id: fastestId,
						name: `${namePrefix}${m.id} (fastest)`,
						tooltip: `LiteLLM via the fastest provider${serverCount > 1 ? ` on ${server.label}` : ""}`,
						family: "litellm",
						maxInputTokens: constraints.maxInputTokens,
						maxOutputTokens: constraints.maxOutputTokens,
						capabilities: aggregateCapabilities,
						...aggregateConfigurationSchema,
						litellm: { rawModelId: fastestRaw, ...aggregateMetadata },
					} satisfies PreAttachModelInfo);
				}

				for (const p of toolProviders) {
					const constraints = deriveTokenConstraints(p);
					const rawId = `${m.id}:${p.provider}`;
					const exposedId = buildExposedModelId(rawId, server.id, serverCount);
					const serverDeclared = baselineFor([p], constraints, true, supportsReasoningEffort(p), p);
					entries.push({
						...common,
						id: exposedId,
						name: `${namePrefix}${m.id} via ${p.provider}`,
						tooltip: `LiteLLM via ${p.provider}${serverCount > 1 ? ` on ${server.label}` : ""}`,
						family: familyFromProvider(p),
						maxInputTokens: constraints.maxInputTokens,
						maxOutputTokens: constraints.maxOutputTokens,
						capabilities: {
							toolCalling: true,
							imageInput: vision,
						},
						...pricingFromCosts(p, currencySymbol),
						...configurationSchemaFor([p], m.reasoningEfforts),
						litellm: {
							rawModelId: rawId,
							supportsPromptCaching: p.supports_prompt_caching === true,
							defaultMaxTokens: constraints.defaultMaxTokens,
							supportsAudioInput: audioInput,
							replayReasoningContent: replaysReasoningContent([p]),
							endpoint: serverEndpoint(serverDeclared),
							serverDeclared,
						},
					} satisfies PreAttachModelInfo);
				}

				if (firstTool === undefined) {
					const base = providers[0];
					// The untooled base entry stands for the whole provider group (the proxy routes it to any of them),
					// so its constraints collapse across every provider, prompt caching and reasoning support need
					// every provider.
					const [firstProvider, ...restProviders] = providers;
					const constraints = collapseTokenLimits([
						deriveTokenConstraints(firstProvider),
						...restProviders.map(deriveTokenConstraints),
					]);
					const exposedId = buildExposedModelId(m.id, server.id, serverCount);
					const serverDeclared = baselineFor(providers, constraints, false, providers.every(supportsReasoningEffort));
					entries.push({
						...common,
						id: exposedId,
						name: `${namePrefix}${m.id}`,
						tooltip,
						family: familyFromProvider(base),
						maxInputTokens: constraints.maxInputTokens,
						maxOutputTokens: constraints.maxOutputTokens,
						capabilities: {
							toolCalling: false,
							imageInput: vision,
						},
						...configurationSchemaFor(providers, m.reasoningEfforts),
						litellm: {
							rawModelId: m.id,
							supportsPromptCaching: providers.every((p) => p.supports_prompt_caching === true),
							defaultMaxTokens: constraints.defaultMaxTokens,
							supportsAudioInput: audioInput,
							replayReasoningContent: replaysReasoningContent(providers),
							endpoint: serverEndpoint(serverDeclared),
							serverDeclared,
						},
					} satisfies PreAttachModelInfo);
				}

				return entries;
			}
		}
	}

	// One line per build, with the shape split: a group model with tool-capable providers fans out into cheapest,
	// fastest, and per-provider entries, which is what a user counting picker entries against the listing needs explained.
	const shapeCounts: Record<LiteLLMModelItem["shape"]["kind"], number> = { deployment: 0, bare: 0, group: 0 };
	const infos: PreAttachModelInfo[] = models.flatMap((m) => {
		shapeCounts[m.shape.kind] += 1;
		return entriesForModel(m);
	});
	log("Registered models", {
		modelCount: models.length,
		entryCount: infos.length,
		deploymentModels: shapeCounts.deployment,
		bareModels: shapeCounts.bare,
		groupModels: shapeCounts.group,
	});

	return { infos };
}
