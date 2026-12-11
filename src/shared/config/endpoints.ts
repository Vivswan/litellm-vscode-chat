/**
 * The endpoint capability's vocabulary: which LiteLLM endpoint carries a model's chat requests. The words are the
 * capability's values as a user writes them; the paths behind them are the transport's business.
 */

export const ENDPOINTS = ["chat", "responses"] as const;

export type Endpoint = (typeof ENDPOINTS)[number];

/** Chat completions: the route every model took before the capability existed, and what an absent value reads as. */
export const DEFAULT_ENDPOINT: Endpoint = "chat";

/**
 * The request fields the extension owns, one set per endpoint: the body builders skip these keys on every pass-through
 * source and the inspector renders them as not-sent. Every other user key reaches LiteLLM unchanged.
 */
export const PROVIDER_OWNED_KEYS: Readonly<Record<Endpoint, ReadonlySet<string>>> = {
	// max_tokens is owned because a numeric configured value feeds resolveMaxTokens instead of passing through.
	chat: new Set(["model", "messages", "stream", "stream_options", "max_tokens", "tools", "tool_choice"]),

	// max_tokens is owned here too: the same configured VALUE feeds resolveMaxTokens and goes out as max_output_tokens.
	responses: new Set([
		"model",
		"input",
		"stream",
		"max_tokens",
		"max_output_tokens",
		"tools",
		"tool_choice",
		"store",
		"include",
	]),
};

export function isEndpoint(value: unknown): value is Endpoint {
	return typeof value === "string" && (ENDPOINTS as readonly string[]).includes(value);
}

/** An absent or malformed value reads as chat, the route every model took before the capability existed. */
export function endpointOrDefault(value: unknown): Endpoint {
	return isEndpoint(value) ? value : DEFAULT_ENDPOINT;
}
