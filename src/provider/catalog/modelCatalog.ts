import type { ServerCapabilityValues, ServerDeclaredCapabilities } from "../../shared/config/capabilityResolution";
import {
	consumedFieldsOfKind,
	FLOOR_CONTEXT_LENGTH,
	FLOOR_MAX_OUTPUT_TOKENS,
	guessedMaxTokensDefault,
} from "../../shared/config/capabilityResolution";
import type { Endpoint } from "../../shared/config/endpoints";
import { normalizeCostPerToken, normalizePositiveNumber } from "../../shared/util/numbers";
import { intersectSupportedReasoningEfforts } from "./modelConfiguration";
import type {
	DeclaredPerTokenCosts,
	LiteLLMProvider,
	PerTokenCosts,
	TokenConstraints,
	TokenLimitFields,
} from "./schemas";

export function buildExposedModelId(rawModelId: string, serverId: string, serverCount: number): string {
	if (serverCount <= 1) {
		return rawModelId;
	}
	return `${serverId}/${rawModelId}`;
}

/**
 * The output limit a LiteLLM model_info states. get_model_info (utils.py) writes max_tokens as max_output_tokens when
 * that exists, else as a copy of max_input_tokens, and a configured model_info overrides either field (proxy_server.py).
 *   max_output_tokens present            -> it
 *   max_tokens equal to max_input_tokens -> none: the copy
 *   any other max_tokens                 -> it, the output limit the legacy cost maps wrote
 */
export function declaredOutputLimit(
	limits:
		| { readonly max_output_tokens?: unknown; readonly max_tokens?: unknown; readonly max_input_tokens?: unknown }
		| undefined
): number | undefined {
	const declared = normalizePositiveNumber(limits?.max_output_tokens);
	if (declared !== undefined) {
		return declared;
	}
	const maxTokens = normalizePositiveNumber(limits?.max_tokens);
	return maxTokens === normalizePositiveNumber(limits?.max_input_tokens) ? undefined : maxTokens;
}

/**
 * The single home of the fallback rules: an unreported output limit falls back to the built-in floor (the same FLOOR_*
 * literal the capability walk floors to) inside the window the record declares, a missing input limit derives from
 * context minus output, and the request default is decided here, at the floor fill, so no later layer needs to know
 * which number was a guess. The limit fields are read as-is: discovery narrowed them to positive numbers or undefined
 * at the mapping sites. The input and output figures each come in two: the advertised one, and the grounded one the
 * server level carries, which a floor fill never is.
 */
export function deriveTokenConstraints(limits: TokenLimitFields | undefined): TokenConstraints {
	// A record's max_tokens is its output limit: the providers-array shape is not model_info, so no copy of the input
	// limit hides in it, and the deployment mapping resolved model_info's reading before authoring the record.
	const declaredOutputTokens = limits?.max_output_tokens ?? limits?.max_tokens;
	// The window a record declares (its context length, else its input limit) bounds the fill, so a guess never
	// advertises or sends more than the record said it holds.
	const declaredWindow = limits?.context_length ?? limits?.max_input_tokens;
	const guessedOutputTokens = Math.min(FLOOR_MAX_OUTPUT_TOKENS, declaredWindow ?? FLOOR_MAX_OUTPUT_TOKENS);
	const maxOutputTokens = declaredOutputTokens ?? guessedOutputTokens;
	const defaultMaxTokens = declaredOutputTokens ?? guessedMaxTokensDefault(guessedOutputTokens);
	const contextLength = limits?.context_length ?? FLOOR_CONTEXT_LENGTH;
	const inputFromWindow =
		limits?.context_length === undefined ? undefined : Math.max(1, contextLength - maxOutputTokens);
	const groundedMaxInputTokens = limits?.max_input_tokens ?? inputFromWindow;
	return {
		maxOutputTokens,
		defaultMaxTokens,
		contextLength,
		maxInputTokens: groundedMaxInputTokens ?? Math.max(1, contextLength - maxOutputTokens),
		groundedMaxInputTokens,
		groundedMaxOutputTokens: declaredOutputTokens,
		reported: { context: limits?.context_length !== undefined },
	};
}

/**
 * A provider-less /v1/models row's own limits. LiteLLM lists the widest output limit any deployment behind the listed
 * name declares (proxy/utils.py, _group_token_limit), so the figure is advertised whole and the request default stays
 * under the cap, as for any other guessed limit.
 */
export function deriveListingRowConstraints(limits: TokenLimitFields): TokenConstraints {
	const constraints = deriveTokenConstraints(limits);
	return { ...constraints, defaultMaxTokens: guessedMaxTokensDefault(constraints.maxOutputTokens) };
}

function strictestGrounded(figures: readonly (number | undefined)[]): number | undefined {
	const grounded = figures.filter((value): value is number => value !== undefined);
	return grounded.length > 0 ? Math.min(...grounded) : undefined;
}

/**
 * The one home of the min-collapse rule: deployment merging and registration's cheapest/fastest aggregates both
 * advertise through it, so neither can advertise more input than the strictest contributor accepts. The request
 * default collapses the same way, which is how one floor-filled contributor keeps the whole set under the cap. The
 * grounded figures collapse over the contributors that have one, so the server level never carries a floor fill and
 * never exceeds a limit a route stated.
 */
export function collapseTokenLimits(limits: readonly [TokenConstraints, ...TokenConstraints[]]): TokenConstraints {
	return {
		maxOutputTokens: Math.min(...limits.map((c) => c.maxOutputTokens)),
		defaultMaxTokens: Math.min(...limits.map((c) => c.defaultMaxTokens)),
		contextLength: Math.min(...limits.map((c) => c.contextLength)),
		maxInputTokens: Math.min(...limits.map((c) => c.maxInputTokens)),
		groundedMaxInputTokens: strictestGrounded(limits.map((c) => c.groundedMaxInputTokens)),
		groundedMaxOutputTokens: strictestGrounded(limits.map((c) => c.groundedMaxOutputTokens)),
		reported: { context: limits.some((c) => c.reported.context) },
	};
}

const COST_FIELDS = consumedFieldsOfKind("cost");

/**
 * Server costs are present-means-declared by construction: discovery's serverCostsOf already mapped LiteLLM's 0/0
 * no-pricing stamp to undefined at ingest, so every cost a provider entry still carries was declared and each field
 * with a usable cost is stored (normalizeCostPerToken canonicalizes -0 to +0, so a stored zero cannot ride a negative
 * sign into the per-million conversion; merged entries carry null for disagreeing costs, which reads as absent here).
 */
function serverCostValues(costs: Readonly<PerTokenCosts>): Partial<ServerCapabilityValues> {
	const values: DeclaredPerTokenCosts = {};
	for (const field of COST_FIELDS) {
		const cost = normalizeCostPerToken(costs[field]);
		if (cost !== undefined) {
			values[field] = cost;
		}
	}
	return values;
}

/** Providers-array entries are lenient pass-throughs, so a list is re-narrowed to the string-array kind's values. */
function narrowStrings(list: unknown[]): string[] {
	return list.filter((param): param is string => typeof param === "string" && param.length > 0);
}

function intersectReportedLists(lists: readonly (string[] | null | undefined)[]): readonly string[] | undefined {
	const [first, ...rest] = lists;
	if (!Array.isArray(first) || rest.some((list) => !Array.isArray(list))) {
		return undefined;
	}
	const tails = rest.map((list) => new Set(narrowStrings(list as unknown[])));
	return narrowStrings(first).filter((param) => tails.every((tail) => tail.has(param)));
}

function intersectReportedParams(providers: readonly LiteLLMProvider[]): readonly string[] | undefined {
	return intersectReportedLists(providers.map((p) => p.supported_openai_params));
}

/**
 * The proxy's own group merge, mirrored (router._set_model_group_info): one deployment resolved to unknown leaves the
 * whole group unknown, otherwise the deployments' answers intersect, so the menu offers nothing routing could reject.
 * Deployment merging, registration's configurationSchemaFor, and the capability baseline all read this one rule.
 *   {low, high} and {high, max} -> [high]
 *   {low} and {high}            -> []: the menu registers empty, the server's word
 *   {low} and unknown           -> undefined: the menu falls back to the built-in list
 */
export function reportedReasoningLevels(providers: readonly LiteLLMProvider[]): string[] | undefined {
	let merged: string[] | undefined;
	for (const [index, provider] of providers.entries()) {
		const levels = provider.reasoning_effort_levels;
		if (!Array.isArray(levels)) {
			return undefined;
		}
		const resolved = narrowStrings(levels);
		merged = index === 0 ? resolved : intersectSupportedReasoningEfforts(merged, resolved);
	}
	return merged;
}

/**
 * Whether every contributor demands reasoning_content on replayed assistant turns; registration stamps this on the
 * metadata and the baseline carries it to the capability walk. A merged or aggregated entry routes to any of its
 * contributors, so one that does not demand it keeps the field off the wire for all of them.
 */
export function replaysReasoningContent(providers: readonly LiteLLMProvider[]): boolean {
	return providers.length > 0 && providers.every((p) => p.replay_reasoning_content === true);
}

/**
 * The endpoint a set of contributors carries the model's chat requests on; the deployment merge and the baseline read
 * it.
 *   every contributor responses -> responses
 *   any contributor chat        -> chat: the proxy may route there, the route every model took before the capability
 *   otherwise                   -> null, unknown
 */
export function endpointAcross(providers: readonly LiteLLMProvider[]): Endpoint | null {
	if (providers.some((p) => p.endpoint === "chat")) {
		return "chat";
	}
	return providers.length > 0 && providers.every((p) => p.endpoint === "responses") ? "responses" : null;
}

export interface DiscoveredBaselineInput {
	/** The provider entries backing this registered entry; empty for bare /v1/models entries. */
	readonly providers: readonly LiteLLMProvider[];
	/** The limits this entry advertises, as registration derived them for its shape. */
	readonly limits: TokenConstraints;
	/** The input modalities exactly when the server supplied the array; undefined means unreported. */
	readonly modalities: readonly string[] | undefined;
	/** The toolCalling capability this entry advertises (registration's answer for its shape). */
	readonly toolCalling: boolean;
	/** Whether this entry advertises the reasoning-effort control (registration's answer for its shape). */
	readonly reasoning: boolean;
	/**
	 * The proxy's own Thinking Effort menu for the group (LiteLLMModelItem.reasoningEfforts): when present it outranks
	 * what the providers' flags resolved to, null reading as unreported.
	 */
	readonly reasoningEfforts?: readonly string[] | null | undefined;
	/**
	 * The entry-level endpoint the providers-array shapes carry (LiteLLMModelItem.endpoint); the deployment shape's
	 * provider carries its own, so undefined here defers to the contributors.
	 */
	readonly endpoint?: Endpoint | null | undefined;
	/**
	 * The per-token costs this entry's registration would have priced: present ONLY for the shapes whose route pins the
	 * serving deployment's cost. The untooled base entry and the cheapest/fastest aggregates pass none - registration
	 * deliberately never priced them, and the walk's server level must not offer what the picker refused to advertise.
	 */
	readonly costs?: Readonly<PerTokenCosts> | undefined;
}

/**
 * VALUES are registration's aggregates exactly as advertised, so a lower-precedence catalog guess never
 * displaces a server minimum, while a field no contributor reported stays absent for the catalog to fill.
 * max_input_tokens is the strictest figure the server grounds (reported, or derived from a reported window): a
 * floor-derived budget is the walk's own guess, which a user fallback window must be free to replace.
 */
export function discoveredCapabilityBaseline(input: DiscoveredBaselineInput): ServerDeclaredCapabilities {
	const { providers, limits, modalities, toolCalling, reasoning } = input;
	const reported = limits.reported;
	const toolsReported = providers.some((p) => typeof p.supports_tools === "boolean");
	const reasoningReported = providers.some(
		(p) => typeof p.supports_reasoning === "boolean" || Array.isArray(p.supported_openai_params)
	);
	const promptCachingReported = providers.some((p) => typeof p.supports_prompt_caching === "boolean");
	const responseSchemaReported = providers.some((p) => typeof p.supports_response_schema === "boolean");
	const reasoningReplayReported = providers.some((p) => typeof p.replay_reasoning_content === "boolean");
	const endpoint = input.endpoint ?? endpointAcross(providers);
	const supportedParams = intersectReportedParams(providers);
	const reasoningLevels =
		input.reasoningEfforts === undefined
			? reportedReasoningLevels(providers)
			: input.reasoningEfforts === null
				? undefined
				: [...input.reasoningEfforts];
	const values: Partial<ServerCapabilityValues> = {
		...(reported.context ? { context_length: limits.contextLength } : {}),
		...(limits.groundedMaxInputTokens !== undefined ? { max_input_tokens: limits.groundedMaxInputTokens } : {}),
		...(limits.groundedMaxOutputTokens !== undefined ? { max_output_tokens: limits.groundedMaxOutputTokens } : {}),
		...(toolsReported ? { supports_function_calling: toolCalling } : {}),
		...(reasoningReported ? { supports_reasoning: reasoning } : {}),
		...(modalities !== undefined
			? {
					supports_vision: modalities.includes("image"),
					supports_audio_input: modalities.includes("audio"),
					supports_pdf_input: modalities.includes("pdf"),
				}
			: {}),
		...(promptCachingReported
			? { supports_prompt_caching: providers.every((p) => p.supports_prompt_caching === true) }
			: {}),
		...(responseSchemaReported
			? { supports_response_schema: providers.every((p) => p.supports_response_schema === true) }
			: {}),
		...(reasoningReplayReported ? { replay_reasoning_content: replaysReasoningContent(providers) } : {}),
		...(endpoint !== null ? { endpoint } : {}),
		...(supportedParams !== undefined ? { supported_openai_params: supportedParams } : {}),
		...(reasoningLevels !== undefined ? { reasoning_effort_levels: reasoningLevels } : {}),
		...(input.costs !== undefined ? serverCostValues(input.costs) : {}),
	};
	return { kind: "discovered", values, defaultMaxTokens: limits.defaultMaxTokens };
}
