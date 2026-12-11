/**
 * This table drives BOTH the generated LiteLLM proxy config and the docker suite's expectations, so the two cannot
 * drift.
 *
 * Naming is load-bearing: every upstream id carries the fake- prefix that keeps it out of LiteLLM's price map, while
 * realistic names live on the alias side.
 *
 *   Observed on v1.93: an entry with NO declared pricing comes back with input/output_cost_per_token stamped to 0
 *     -> "no pricing" arrives as zero pricing through the real proxy
 *   Observed on main-stable: the alias is read too
 *     -> gpt-5.2 came back supports_reasoning: true from LiteLLM's map
 *
 *   every discovery axis has at least one positive and one negative among the registered survivors
 *     -> The capability matrix is deliberate
 *   A negative has to be spelled out: discovery defaults a MISSING supports_function_calling to TRUE, and LiteLLM
 *   fills any other missing flag from its map
 *     -> every boolean capability flag is emitted explicitly, true or false
 */

export interface FakeModelPricing {
	/** Wire key: input_cost_per_token. */
	inputCostPerToken: number;
	/** Wire key: output_cost_per_token. */
	outputCostPerToken: number;
	/** Wire key: cache_read_input_token_cost. */
	cacheReadInputTokenCost?: number;
	/** Wire key: cache_creation_input_token_cost. */
	cacheCreationInputTokenCost?: number;
	/** Wire key: input_cost_per_token_above_200k_tokens. */
	inputCostPerTokenAbove200k?: number;
	/** Wire key: output_cost_per_token_above_200k_tokens. */
	outputCostPerTokenAbove200k?: number;
	/** Wire key: cache_read_input_token_cost_above_200k_tokens. */
	cacheReadInputTokenCostAbove200k?: number;
	/** Wire key: cache_creation_input_token_cost_above_200k_tokens. */
	cacheCreationInputTokenCostAbove200k?: number;
}

interface FakeDeployment {
	/** Bare upstream id; the generator emits model: openai/<upstreamModel>. */
	upstreamModel: string;
	/** Omitted limits are omitted from model_info (llama-4-scout's shape). */
	maxInputTokens?: number;
	maxOutputTokens?: number;
}

export interface FakeModelCapabilities {
	tools: boolean;
	/** Omitted here means emitted as false (see the file comment). */
	vision?: boolean;
	pdfInput?: boolean;
	reasoning?: boolean;
	promptCaching?: boolean;
	audioInput?: boolean;
	audioOutput?: boolean;
	/**
	 * Emitted as one supports_<level>_reasoning_effort: true flag per level; omission emits no per-level flags at
	 * all, so the extension's picker menu falls back to its built-in level list. The menu follows LiteLLM's flag rule,
	 * not this list verbatim: medium and high are always on, none, minimal and low are on unless flagged false, so
	 * only xhigh and max need listing to appear.
	 */
	reasoningEffortLevels?: readonly string[];
}

export interface FakeModel {
	/** The model_name LiteLLM serves; what the host registers. */
	alias: string;
	capabilities: FakeModelCapabilities;
	/**
	 * More than one deployment makes the alias a LiteLLM load-balancing group. Pricing and capabilities are declared
	 * ONCE per model and emitted identically on every deployment, because discovery merges deployments and any
	 * disagreement would silently null the merged value.
	 */
	deployments: readonly FakeDeployment[];
	pricing?: FakeModelPricing;
	/**
	 * Emitted as model_info mode. "completion" declares the alias a text-completion model - metadata for clients and
	 * health checks, not dispatch (LiteLLM routes by the endpoint the client calls).
	 */
	mode?: "completion";
	/** Emitted as model_info blocked: true; the model must never register. */
	blocked?: boolean;
	/**
	 * Emitted WITHOUT use_chat_completions_api, so LiteLLM forwards the alias's /v1/responses requests to the fake's own
	 * /v1/responses as is; every other deployment is bridged onto the fake's chat completions.
	 */
	nativeResponses?: true;
}

/** Flat pricing shared byte-identically by both gpt-5.2 deployments (the merge trap). */
const GPT_52_PRICING: FakeModelPricing = { inputCostPerToken: 1.25e-6, outputCostPerToken: 1e-5 };

/**
 * The playback model's shape, shared with its native-Responses twin so only the route differs between the two legs;
 * a limit or capability edited on one row alone would silently make them exercise different model metadata.
 */
const GPT_52_MINI = {
	capabilities: { tools: true, vision: true, pdfInput: true, reasoning: true },
	limits: { maxInputTokens: 128000, maxOutputTokens: 16000 },
	pricing: { inputCostPerToken: 2.5e-7, outputCostPerToken: 2e-6 },
} as const satisfies {
	capabilities: FakeModelCapabilities;
	limits: Omit<FakeDeployment, "upstreamModel">;
	pricing: FakeModelPricing;
};

// Declared `as const` so FakeModelAlias can derive the literal alias union; FAKE_MODELS below re-exposes it at the
// plain catalog type.
const FAKE_MODEL_DEFS = [
	{
		// The flagship: full capabilities, cache costs, and the above-200k tier (reachable: 1M declared input) so the
		// long-context tier synthesis and display run end to end against a real proxy.
		alias: "claude-opus-4-5",
		capabilities: { tools: true, vision: true, pdfInput: true, reasoning: true, promptCaching: true },
		deployments: [{ upstreamModel: "fake-flagship", maxInputTokens: 1000000, maxOutputTokens: 64000 }],
		pricing: {
			inputCostPerToken: 5e-6,
			outputCostPerToken: 2.5e-5,
			cacheReadInputTokenCost: 5e-7,
			cacheCreationInputTokenCost: 6.25e-6,
			inputCostPerTokenAbove200k: 1e-5,
			outputCostPerTokenAbove200k: 3.75e-5,
			cacheReadInputTokenCostAbove200k: 1e-6,
			cacheCreationInputTokenCostAbove200k: 1.25e-5,
		},
	},
	{
		// The load-balanced pair: two deployments with different declared limits, merged to the smaller bounds by
		// discovery. Tools-only, so it is also the vision-, reasoning-, and caching-negative that still carries tools.
		alias: "gpt-5.2",
		capabilities: { tools: true },
		deployments: [
			{ upstreamModel: "fake-balanced-a", maxInputTokens: 128000, maxOutputTokens: 16000 },
			{ upstreamModel: "fake-balanced-b", maxInputTokens: 64000, maxOutputTokens: 8000 },
		],
		pricing: GPT_52_PRICING,
	},
	{
		// The default target for %play playback, the stream fuzzer, and the multi-turn suite: reasoning on (the fuzzer
		// emits reasoning deltas), caching off (cache anchors would vary every fuzz request), single deployment
		// (responses cannot vary by routing).
		alias: "gpt-5.2-mini",
		capabilities: GPT_52_MINI.capabilities,
		deployments: [{ upstreamModel: "fake-mini", ...GPT_52_MINI.limits }],
		pricing: GPT_52_MINI.pricing,
	},
	{
		// The playback model's native-Responses twin: the one deployment LiteLLM forwards to the fake's /v1/responses
		// without the chat bridge, so the extension decodes OpenAI's own event grammar through a real proxy
		// (docker-responses-native). Reasoning included: that leg asserts the encrypted-reasoning round trip.
		alias: "gpt-5.2-mini-native",
		capabilities: GPT_52_MINI.capabilities,
		deployments: [{ upstreamModel: "fake-mini-native", ...GPT_52_MINI.limits }],
		pricing: GPT_52_MINI.pricing,
		nativeResponses: true,
	},
	{
		// The omni model: bidirectional media flags in LiteLLM's real vocabulary, tolerated-not-consumed by discovery.
		// Deliberately not a second flagship: no reasoning, no caching, no tier.
		alias: "gpt-5.2-omni",
		capabilities: { tools: true, vision: true, pdfInput: true, audioInput: true, audioOutput: true },
		deployments: [{ upstreamModel: "fake-omni", maxInputTokens: 200000, maxOutputTokens: 32000 }],
		pricing: { inputCostPerToken: 2.5e-6, outputCostPerToken: 1e-5 },
	},
	{
		// Reasoning without tools: the tools-negative that still reasons, and the reasoning_effort pass-through target.
		// Its per-level flags make it the server-declared-levels positive; the other reasoning models keep the built-in
		// list.
		alias: "deepseek-r2",
		capabilities: { tools: false, reasoning: true, reasoningEffortLevels: ["low", "medium", "high", "max"] },
		deployments: [{ upstreamModel: "fake-reasoner", maxInputTokens: 128000, maxOutputTokens: 32000 }],
		pricing: { inputCostPerToken: 6e-7, outputCostPerToken: 2.4e-6 },
	},
	{
		// Minimal registration: no declared limits (exercises the min(4096, default) output cap through a real proxy)
		// and no declared pricing, which v1.93 stamps to zero costs in /model/info. Second explicit tools-negative.
		alias: "llama-4-scout",
		capabilities: { tools: false },
		deployments: [{ upstreamModel: "fake-minimal" }],
	},
	{
		// The completions-mode model: mode: completion declares it a text-completion model, and the inline-completions
		// (FIM) feature calls it on /v1/completions. Tools-false like a real completion endpoint; the alias
		// deliberately matches nothing in the pinned OpenRouter fixture (models.test.ts guards it).
		//
		//   Discovery skips completion-mode models unless the entry's discovery.includeModes lists completion
		//     -> it stays out of the chat picker here and docker-litellm's seven survivors stay seven
		alias: "codestral-fim",
		capabilities: { tools: false },
		deployments: [{ upstreamModel: "fake-fim", maxInputTokens: 32000, maxOutputTokens: 4000 }],
		pricing: { inputCostPerToken: 2e-7, outputCostPerToken: 6e-7 },
		mode: "completion",
	},
	{
		// Blocked: must never register. v1.93 forwards blocked: true verbatim in /model/info while excluding the alias
		// from /v1/models, so both discovery paths get exercised.
		alias: "gpt-4-turbo",
		capabilities: { tools: true },
		deployments: [{ upstreamModel: "fake-blocked" }],
		blocked: true,
	},
] as const satisfies readonly FakeModel[];

export const FAKE_MODELS: readonly FakeModel[] = FAKE_MODEL_DEFS;

/**
 * The catalog's alias union: consumers that name a model (the dev usage seed's DEMO_USAGE_KEYS) type against this, so a
 * catalog rename fails typecheck instead of surfacing at runtime. Test-suite oracles stay independent literals.
 */
export type FakeModelAlias = (typeof FAKE_MODEL_DEFS)[number]["alias"];

/** Upstream ids the fake backend serves; blocked deployments are excluded, as real discovery never reaches them. */
export const FAKE_MODEL_UPSTREAM_IDS: readonly string[] = FAKE_MODELS.filter((model) => !model.blocked).flatMap(
	(model) => model.deployments.map((deployment) => deployment.upstreamModel)
);

/**
 * A catalog rename does NOT flow through automatically: the lookup is by alias literal, so renaming the model throws
 * here and the maintainer updates this one literal. The docker suites' own alias and upstream literals stay independent
 * oracles and must NOT be derived from this.
 *
 *   A designated target, exported -> target-selection plumbing reads one declaration
 *   Single deployment             -> part of the designation: responses must not vary by routing
 */
function designatedTarget(role: string, alias: string): FakeModel {
	const model = FAKE_MODELS.find((candidate) => candidate.alias === alias);
	if (model === undefined) {
		throw new Error(`${role} "${alias}" is not in FAKE_MODELS; update the designation's alias literal`);
	}
	if (model.blocked === true) {
		throw new Error(`${role} "${alias}" is blocked, so it never registers; designate a survivor`);
	}
	if (model.deployments.length !== 1) {
		throw new Error(`${role} "${alias}" must keep exactly one deployment, found ${model.deployments.length}`);
	}
	return model;
}

/** The %play playback, stream fuzzer, and multi-turn target. */
export const PLAYBACK_MODEL: { readonly alias: string } = {
	alias: designatedTarget("Playback target", "gpt-5.2-mini").alias,
};

/** The docker-responses-native target: forwarded to the fake's /v1/responses as is, and a reasoning model. */
export const NATIVE_RESPONSES_MODEL: { readonly alias: string } = (() => {
	const model = designatedTarget("Native Responses target", "gpt-5.2-mini-native");
	if (model.nativeResponses !== true) {
		throw new Error(`Native Responses target "${model.alias}" must declare nativeResponses, or LiteLLM bridges it`);
	}
	if (model.capabilities.reasoning !== true) {
		throw new Error(`Native Responses target "${model.alias}" must declare reasoning; the leg asserts its replay`);
	}
	return { alias: model.alias };
})();
