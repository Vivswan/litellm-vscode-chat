import type { ServerCapabilityValues, ServerDeclaredCapabilities } from "../../shared/config/capabilityResolution";
import {
	consumedFieldsOfKind,
	derivedInputBudget,
	FLOOR_CONTEXT_LENGTH,
	FLOOR_MAX_OUTPUT_TOKENS,
	guessedMaxTokensDefault,
	guessedOutputLimit,
} from "../../shared/config/capabilityResolution";
import type { Endpoint } from "../../shared/config/endpoints";
import { normalizeCostPerToken, normalizePositiveNumber } from "../../shared/util/numbers";
import { intersectSupportedReasoningEfforts } from "./modelConfiguration";
import type {
	ContextLimit,
	DeclaredPerTokenCosts,
	LiteLLMProvider,
	ModelInfoFields,
	OutputLimit,
	PerTokenCosts,
	TokenConstraints,
	TokenLimit,
	TokenLimitFields,
} from "./schemas";

/**
 * The limit fields of a wire model_info. A providers-array record carries `provider`, which this shape refuses: its
 * max_tokens reads through deriveTokenConstraints as an output limit.
 */
type ModelInfoLimitFields = Pick<ModelInfoFields, "max_tokens" | "max_input_tokens" | "max_output_tokens"> & {
	readonly provider?: never;
};

export function buildExposedModelId(rawModelId: string, serverId: string, serverCount: number): string {
	if (serverCount <= 1) {
		return rawModelId;
	}
	return `${serverId}/${rawModelId}`;
}

/**
 * The output limit the extension reads from a LiteLLM model_info. get_model_info (utils.py) writes max_tokens as
 * max_output_tokens when that exists, else as a copy of max_input_tokens, and a configured model_info overrides either
 * field (proxy_server.py), so the reading goes by the numbers alone.
 *   max_output_tokens present            -> it
 *   max_tokens equal to max_input_tokens -> none: the input mirror
 *   any other max_tokens                 -> it, read as an output limit
 */
export function modelInfoOutputLimit(limits: ModelInfoLimitFields | undefined): number | undefined {
	const declared = normalizePositiveNumber(limits?.max_output_tokens);
	if (declared !== undefined) {
		return declared;
	}
	const maxTokens = normalizePositiveNumber(limits?.max_tokens);
	return maxTokens === normalizePositiveNumber(limits?.max_input_tokens) ? undefined : maxTokens;
}

/**
 * The bound a fill respects: half a declared context_length, so the derived input keeps the other half; an input budget
 * standing in for the window bounds the fill whole, since that budget is reported beside it and nothing derives from a
 * split.
 */
function fillBoundOf(limits: TokenLimitFields | undefined): number | undefined {
	if (limits?.context_length !== undefined) {
		return guessedOutputLimit(limits.context_length);
	}
	return limits?.max_input_tokens;
}

/**
 * The output fact a record carries, kept apart by what it rests on: the reported limit as reported (the server is right
 * about its own pair, an output above the input budget included); else the fill bound when the floor fill would pass
 * it; else the floor. The walk sees the first alone, so a fallback output a user declares outranks the other two.
 */
function outputLimitOf(reported: number | undefined, fillBound: number | undefined): OutputLimit {
	if (reported !== undefined) {
		return { value: reported, source: "reported" };
	}
	if (fillBound !== undefined && fillBound < FLOOR_MAX_OUTPUT_TOKENS) {
		return { value: fillBound, source: "ceiling" };
	}
	return { value: FLOOR_MAX_OUTPUT_TOKENS, source: "guess" };
}

/** The window a record declared, or the floor guess the walk floors to as well. */
function contextLimitOf(declared: number | undefined): ContextLimit {
	if (declared === undefined) {
		return { value: FLOOR_CONTEXT_LENGTH, source: "guess" };
	}
	return { value: declared, source: "reported" };
}

/**
 * The input budget a record, or a pool contributor, carries under an output: a reported max_input_tokens as reported,
 * else the window minus that output. A figure derived from a guess is a guess: the budget is grounded (the server
 * level's) only when reported, or derived from a reported window and a reported output; otherwise it stays the
 * advertised budget, and the walk derives it again once overrides and fallbacks have resolved the output.
 */
function inputBudgetOf(
	reported: number | undefined,
	context: ContextLimit,
	output: OutputLimit
): { value: number; grounded: boolean } {
	if (reported !== undefined) {
		return { value: reported, grounded: true };
	}
	return {
		value: derivedInputBudget(context.value, output.value),
		grounded: context.source === "reported" && output.source === "reported",
	};
}

/**
 * The single home of the fallback rules: an unreported output limit falls back to the built-in floor (the same FLOOR_*
 * literal the capability walk floors to) under the window the record declares, a missing input limit derives from
 * context minus output, and the request default is decided here, at the fill, so no later layer needs to know which
 * number was a guess. The limit fields are read as-is: discovery narrowed them to positive numbers or undefined at the
 * mapping sites. The output and the context carry their source; the input figure comes in two, the advertised budget
 * and the grounded one the server level carries, which a budget derived from a guessed output never is.
 */
export function deriveTokenConstraints(limits: TokenLimitFields | undefined): TokenConstraints {
	// A record's max_tokens is its output limit: the providers-array shape is not model_info, so no input mirror hides
	// in it, and the deployment mapping resolved model_info's reading before authoring the record.
	const declaredWindow = limits?.context_length ?? limits?.max_input_tokens;
	const output = outputLimitOf(limits?.max_output_tokens ?? limits?.max_tokens, fillBoundOf(limits));
	const defaultMaxTokens = output.source === "reported" ? output.value : guessedMaxTokensDefault(output.value);
	const context = contextLimitOf(limits?.context_length);
	const reportedMaxInputTokens = limits?.max_input_tokens;
	const input = inputBudgetOf(reportedMaxInputTokens, context, output);
	return {
		output,
		defaultMaxTokens,
		context,
		reportedMaxInputTokens,
		maxInputTokens: input.value,
		groundedMaxInputTokens: input.grounded ? input.value : undefined,
		declaredWindow,
	};
}

/**
 * A provider-less /v1/models row's own limits. LiteLLM lists a configured group limit first, else the widest any
 * deployment behind the listed name declares (proxy/utils.py, create_model_info_response over _group_token_limit), so
 * the figure is advertised whole and the request default stays under the cap, as for any other guessed limit.
 */
export function deriveListingRowConstraints(limits: TokenLimitFields): TokenConstraints {
	const constraints = deriveTokenConstraints(limits);
	return { ...constraints, defaultMaxTokens: guessedMaxTokensDefault(constraints.output.value) };
}

function strictestGrounded(figures: readonly (number | undefined)[]): number | undefined {
	const grounded = figures.filter((value): value is number => value !== undefined);
	return grounded.length > 0 ? Math.min(...grounded) : undefined;
}

function strictestReported(limits: readonly TokenLimit[]): number | undefined {
	return strictestGrounded(limits.map((limit) => (limit.source === "reported" ? limit.value : undefined)));
}

/**
 * A reported figure stands for the pool, bounded by the window of every contributor that reported no output (one that
 * reported stated its own pair); with none reported the strictest fill stands, source and all, so a ceiling-bounded
 * fill counts before a plain guess.
 */
function strictestOutput(limits: readonly TokenConstraints[]): OutputLimit {
	const outputs = limits.map((c) => c.output);
	const reported = strictestReported(outputs);
	if (reported === undefined) {
		return outputs.reduce((strictest, output) => (output.value < strictest.value ? output : strictest));
	}
	const unreportedWindows = limits.flatMap((c) =>
		c.output.source === "reported" || c.declaredWindow === undefined ? [] : [c.declaredWindow]
	);
	return { value: Math.min(reported, ...unreportedWindows), source: "reported" };
}

/** A reported window stands for the pool; with none reported every contributor's window is the floor guess. */
function strictestContext(contexts: readonly ContextLimit[]): ContextLimit {
	const reported = strictestReported(contexts);
	if (reported === undefined) {
		return { value: FLOOR_CONTEXT_LENGTH, source: "guess" };
	}
	return { value: reported, source: "reported" };
}

/**
 * The one home of the min-collapse rule: deployment merging and registration's cheapest/fastest aggregates both
 * advertise through it. The request default collapses to the strictest contributor, floor fills included: one
 * floor-filled contributor keeps the whole set under the cap. The output and the context collapse to the strictest
 * reported figure, the output bounded by the windows of the contributors that reported none, and fall back to the
 * strictest fill only when none reported; the input follows that output. A fill is a guess, not a contributor, so
 * attach and serve agree on the output (an input budget standing in for a window bounds attach alone) and the context,
 * and the server level never carries a guess.
 *
 * The input alone splits: registration advertises the strictest budget, a floor-derived one included, while the server
 * level carries the strictest grounded one (reported, or a reported window minus a reported output), so the walk can
 * serve more input than attach advertised (a 200000 window beside a route stating nothing: 112000, then 184000).
 * Contributors are leaves, never a collapsed result: the collapse is not associative.
 */
export function collapseTokenLimits(limits: readonly [TokenConstraints, ...TokenConstraints[]]): TokenConstraints {
	const output = strictestOutput(limits);
	const inputs = limits.map((c) => inputBudgetOf(c.reportedMaxInputTokens, c.context, output));
	return {
		output,
		defaultMaxTokens: Math.min(...limits.map((c) => c.defaultMaxTokens)),
		context: strictestContext(limits.map((c) => c.context)),
		reportedMaxInputTokens: strictestGrounded(limits.map((c) => c.reportedMaxInputTokens)),
		maxInputTokens: Math.min(...inputs.map((input) => input.value)),
		groundedMaxInputTokens: strictestGrounded(inputs.map((input) => (input.grounded ? input.value : undefined))),
		declaredWindow: strictestGrounded(limits.map((c) => c.declaredWindow)),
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
 * context_length is the strictest window a contributor reported; a floor guess never reaches the server level.
 * max_input_tokens is the strictest figure the server grounds (reported, or a reported window minus a reported output):
 * a budget derived from a guessed output is the walk's own guess, which a user fallback output must be free to resize.
 * max_output_tokens is the reported figure alone, in a pool bounded by the windows of the routes that reported none; a
 * ceiling or a floor fill never reaches the server level, so a user fallback output fills under either.
 */
export function discoveredCapabilityBaseline(input: DiscoveredBaselineInput): ServerDeclaredCapabilities {
	const { providers, limits, modalities, toolCalling, reasoning } = input;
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
		...(limits.context.source === "reported" ? { context_length: limits.context.value } : {}),
		...(limits.groundedMaxInputTokens !== undefined ? { max_input_tokens: limits.groundedMaxInputTokens } : {}),
		...(limits.output.source === "reported" ? { max_output_tokens: limits.output.value } : {}),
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
