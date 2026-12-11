import { z } from "zod";
import type { CostCapabilityField } from "../../shared/config/capabilityResolution";
import { consumedFieldsOfKind } from "../../shared/config/capabilityResolution";
import type { Endpoint } from "../../shared/config/endpoints";
import { recordFromKeys } from "../../shared/util/json";

/**
 * Discovery payload schemas and the normalized model shapes they produce. The schemas are deliberately lenient.
 *   model-info entries -> parse per declared field
 *   provider entries   -> validate only their name
 *   unknown keys       -> pass through everywhere
 */

/**
 * A cost field under this prefix is discovery's long-context tier of the wire cost field it prefixes: LiteLLM
 * reports tiers as `<wire field>_above_<N>k_tokens` keys, never under the tier's own name.
 */
export const LONG_CONTEXT_COST_PREFIX = "long_context_";

export type LongContextCostField = Extract<CostCapabilityField, `${typeof LONG_CONTEXT_COST_PREFIX}${string}`>;

/** A cost field LiteLLM reports directly under its own name. */
type WireCostField = Exclude<CostCapabilityField, LongContextCostField>;

export function isLongContextCostField(field: CostCapabilityField): field is LongContextCostField {
	return field.startsWith(LONG_CONTEXT_COST_PREFIX);
}

export const LONG_CONTEXT_COST_FIELDS: readonly LongContextCostField[] =
	consumedFieldsOfKind("cost").filter(isLongContextCostField);
export const WIRE_COST_FIELDS: readonly WireCostField[] = consumedFieldsOfKind("cost").filter(
	(field): field is WireCostField => !isLongContextCostField(field)
);

/**
 * The per-token cost fields as LiteLLM reports them and a provider entry carries them: null where a merged entry's
 * deployments disagree, which reads as absent. Registration converts them to the per-million display cost and the
 * capability baseline stores them as the server level; a plain record of effective values satisfies it too.
 */
export type PerTokenCosts = { [K in CostCapabilityField]?: number | null | undefined };

export type DeclaredPerTokenCosts = { [K in keyof PerTokenCosts]: number };

/**
 * A single underlying provider (e.g. together, groq) for a model: capability metadata read from the LiteLLM API - what
 * the model CAN do, not what we ask it to do. Only `provider` is validated on the wire; discovery authors
 * reasoning_effort_levels and narrows the four token-limit fields (positive numbers or undefined, by construction) and
 * the cost fields (under the zero-pair no-pricing rule; the long-context tiers never pass through raw), and the
 * remaining fields are typed reads of the passed-through entry.
 */
export interface LiteLLMProvider extends PerTokenCosts {
	provider: string;
	status: string;
	/** Wire pass-throughs may carry null; supportsTools treats only an explicit false as a veto. */
	supports_tools?: boolean | null | undefined;
	/**
	 * The four token-limit fields are narrowed at the discovery mapping sites (normalizePositiveNumber: numeric strings
	 * parse, null and junk degrade to undefined), so every constructed provider carries positive numbers or undefined
	 * and downstream reads take them as-is.
	 */
	context_length?: number | undefined;
	max_tokens?: number | undefined;
	max_input_tokens?: number | undefined;
	max_output_tokens?: number | undefined;
	supports_prompt_caching?: boolean | null | undefined;
	supports_response_schema?: boolean | null | undefined;
	supports_reasoning?: boolean | null | undefined;
	supports_pdf_input?: boolean | null | undefined;
	/**
	 * Authored by discovery from litellm_provider, never passed through raw: true for a deepseek deployment, whose
	 * thinking mode refuses a tool-carrying request unless every replayed assistant message carries reasoning_content;
	 * null is "unknown".
	 */
	replay_reasoning_content?: boolean | null | undefined;
	/** Authored by discovery from mode and supported_endpoints, never passed through raw; null is "unknown". */
	endpoint?: Endpoint | null | undefined;
	supported_openai_params?: string[] | null | undefined;
	/**
	 * Authored by discovery, never passed through raw: modelConfiguration's mirror of LiteLLM's resolver over this
	 * entry's own flags; null is "unknown". The proxy's own group resolution rides LiteLLMModelItem.reasoningEfforts
	 * instead and outranks this.
	 */
	reasoning_effort_levels?: string[] | null | undefined;
}

/** The four token-limit fields as discovery narrows them, on a route entry or a listing entry alike. */
export type TokenLimitFields = Pick<
	LiteLLMProvider,
	"context_length" | "max_tokens" | "max_input_tokens" | "max_output_tokens"
>;

export interface LiteLLMArchitecture {
	input_modalities?: string[];
	output_modalities?: string[];
}

/**
 * What a limit figure rests on; the server level carries a reported one alone.
 *   reported -> the server's figure as reported; a pooled output is bounded by the windows of the routes that reported
 *               none
 *   ceiling  -> a declared window halves the output fill (an input budget standing in bounds it whole); no server
 *               report, so a user fallback fills
 *   guess    -> the built-in floor
 */
export type LimitSource = "reported" | "ceiling" | "guess";

export interface TokenLimit<Source extends LimitSource = LimitSource> {
	readonly value: number;
	readonly source: Source;
}

/** The output limit: reported, a ceiling under a declared window, or the floor guess. */
export type OutputLimit = TokenLimit;

/** The context window: reported, or the floor guess; nothing declared bounds a window. */
export type ContextLimit = TokenLimit<"reported" | "guess">;

export interface TokenConstraints {
	/** The output limit registration advertises, with what it rests on. */
	readonly output: OutputLimit;

	/**
	 * The request's max_tokens when nothing configures one. A reported limit is sent whole; a ceiling or a floor fill
	 * is a guess, so requests stay under DEFAULT_MAX_TOKENS_CAP while the advertised limit keeps the fill, and so is a
	 * provider-less listing row's limit, the widest behind the name.
	 */
	readonly defaultMaxTokens: number;

	/** The context window, with what it rests on; a pool keeps the strictest reported one, else the guess. */
	readonly context: ContextLimit;

	/** The input limit the server reported, the strictest in a pool; undefined when none did. */
	readonly reportedMaxInputTokens: number | undefined;

	/**
	 * The strictest input budget, a floor-derived guess included: what registration advertises before the walk. In a
	 * pool an unreported budget derives again as the contributor's window minus the merged output.
	 */
	readonly maxInputTokens: number;

	/**
	 * The strictest input limit the server grounds (reported, or a reported window minus a reported output): the server
	 * level's figure. Undefined when no contributor grounded one, so the walk derives the budget again.
	 */
	readonly groundedMaxInputTokens: number | undefined;

	/** The window the record declared (context_length, else max_input_tokens); it bounds a fill, never a report. */
	readonly declaredWindow: number | undefined;
}

/**
 * A merged deployment set's provider is the deployments' flag and cost merge; its limits are the collapse of every
 * deployment's own, which that merged record cannot express, so they ride beside it. A bare entry has no provider at
 * all, so its own limits ride the shape the same way.
 */
export type ModelShape =
	| { readonly kind: "deployment"; readonly provider: LiteLLMProvider; readonly limits: TokenConstraints }
	| { readonly kind: "bare"; readonly limits: TokenConstraints }
	| { readonly kind: "group"; readonly providers: readonly [LiteLLMProvider, ...LiteLLMProvider[]] };

export interface LiteLLMModelItem {
	id: string;
	shape: ModelShape;
	architecture?: LiteLLMArchitecture | undefined;
	/**
	 * LiteLLM's own resolution of the Thinking Effort menu for this model group (/model_group/info's
	 * supported_reasoning_efforts), carried on the item so every shape, the bare one included, keeps it: a list is the
	 * menu, null is the proxy saying unknown, absent is a proxy that never served the field (the per-provider
	 * reasoning_effort_levels then decide).
	 */
	reasoningEfforts?: readonly string[] | null | undefined;
	/**
	 * The endpoint the entry's own model_info selects, carried on the item so the providers-array shapes, the bare one
	 * included, keep it; the deployment shape's provider carries its own instead. Null is "unknown".
	 */
	endpoint?: Endpoint | null | undefined;
}

/**
 * Missing or null counts as supported - only an explicit false is a veto - because pass-through entries rarely declare
 * the flag and silently losing tool calling is the worse failure. The one home of that convention.
 */
export function supportsTools(provider: LiteLLMProvider): boolean {
	return provider.supports_tools !== false;
}

/** The envelope both listing endpoints answer with; element contents are narrowed per entry below. */
export const dataEnvelopeSchema = z.looseObject({ data: z.array(z.unknown()) });

export const providerEntrySchema = z.looseObject({
	provider: z.string(),
});

function firstNonEmptyString(...candidates: unknown[]): string | undefined {
	for (const candidate of candidates) {
		if (typeof candidate === "string" && candidate.length > 0) {
			return candidate;
		}
	}
	return undefined;
}

/** A malformed value degrades to undefined instead of dropping the whole entry, keeping downstream reads typed. */
const lenient = <T extends z.ZodType>(schema: T) => schema.optional().catch(undefined);

/** Capability flags arrive as booleans, or an explicit null meaning unknown. */
const lenientFlag = lenient(z.boolean().nullable());
/** Token limits arrive as numbers or numeric strings; normalizePositiveNumber narrows them at mapping. */
const lenientLimit = lenient(z.union([z.number(), z.string()]).nullable());
/**
 * Per-token costs are JSON numbers; normalizeCostPerToken re-narrows sign and finiteness at mapping. Long-context tiers
 * are read dynamically from the loose pass-through, so they carry no declarations here.
 */
const lenientCost = lenient(z.number().nullable());
/** The members of a wire string list, with per-element leniency: a non-string member drops alone instead of degrading the list to unknown. */
const stringMembers = z
	.array(z.unknown())
	.transform((items) => items.filter((item): item is string => typeof item === "string"));
/** A string list, or null meaning unknown. */
const lenientStringList = lenient(stringMembers.nullable());
/** LiteLLM's eligibility reader wraps a bare string into a one-element list (endpoint_eligibility.py), so one path reads as a list of one. */
const lenientPathList = lenient(z.union([z.string().transform((path) => [path]), stringMembers]).nullable());

const modelInfoFieldsSchema = z.looseObject({
	id: lenient(z.string()),
	key: lenient(z.string()),
	/** True when the proxy has paused this deployment; blocked deployments must not register. */
	blocked: lenientFlag,
	/**
	 * LiteLLM's endpoint discriminator.
	 *   Absent or unrecognized modes -> register as always
	 */
	mode: lenient(z.string()),
	max_tokens: lenientLimit,
	max_input_tokens: lenientLimit,
	max_output_tokens: lenientLimit,
	litellm_provider: lenient(z.string()),
	supports_function_calling: lenientFlag,
	supports_tool_choice: lenientFlag,
	supports_vision: lenientFlag,
	supports_prompt_caching: lenientFlag,
	supports_response_schema: lenientFlag,
	supports_reasoning: lenientFlag,
	supports_pdf_input: lenientFlag,
	supports_audio_input: lenientFlag,
	supports_audio_output: lenientFlag,
	supported_openai_params: lenientStringList,
	/** The endpoints a deployment advertises, e.g. ["/v1/responses"], a bridged route included; the endpoint capability reads it. */
	supported_endpoints: lenientPathList,
	...recordFromKeys(WIRE_COST_FIELDS, () => lenientCost),
});

/**
 * A /v1/models entry, on either listing. LiteLLM's own (ModelInfoResponse) carries mode and the two token limits at the
 * top level and nests no model_info; a proxy that nests one speaks through it first. The id and the providers array are
 * strict, so a malformed one drops the entry; the server-fact fields are lenient, so a malformed value degrades alone,
 * and provider entries are narrowed individually so one malformed entry drops alone.
 */
export const rawModelItemSchema = z.looseObject({
	id: z.string(),
	providers: z.array(z.unknown()).optional(),
	architecture: z.unknown().optional(),
	model_info: lenient(modelInfoFieldsSchema),
	mode: lenient(z.string()),
	max_input_tokens: lenientLimit,
	max_output_tokens: lenientLimit,
});

export type RawModelItem = z.infer<typeof rawModelItemSchema>;

/** The transform resolves it once as `modelId` so mapping is total. */
export const rawModelInfoItemSchema = z
	.looseObject({
		model_name: lenient(z.string()),
		litellm_params: lenient(z.looseObject({ model: lenient(z.string()) })),
		model_info: lenient(modelInfoFieldsSchema),
	})
	.transform((item, ctx) => {
		const modelId = firstNonEmptyString(
			item.model_name,
			item.litellm_params?.model,
			item.model_info?.key,
			item.model_info?.id
		);
		if (modelId === undefined) {
			ctx.addIssue({ code: "custom", message: "no usable model identifier" });
			return z.NEVER;
		}
		return { ...item, modelId };
	});

export type LiteLLMModelInfoItem = z.infer<typeof rawModelInfoItemSchema>;

/**
 * One /model_group/info entry, narrowed to the two keys discovery reads. supported_reasoning_efforts is LiteLLM's own
 * resolution for the group: a list is the menu, null is the proxy saying it does not know, and an absent key is a
 * proxy from before the field existed (it degrades to undefined like a malformed value, so the deployment flags decide).
 */
export const modelGroupInfoItemSchema = z.looseObject({
	model_group: z.string(),
	supported_reasoning_efforts: lenientStringList,
});

/**
 * The declared model_info fields without looseObject's index signature. Test builders type against this so a renamed
 * field fails the build instead of silently becoming an unexercised pass-through key.
 */
export type ModelInfoFields = Pick<
	z.infer<typeof modelInfoFieldsSchema>,
	keyof (typeof modelInfoFieldsSchema)["shape"]
>;
