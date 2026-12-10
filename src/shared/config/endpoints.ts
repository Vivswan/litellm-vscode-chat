/**
 * The endpoint capability's vocabulary: which LiteLLM endpoint carries a model's chat requests. The words are the
 * capability's values as a user writes them; the paths behind them are the transport's business.
 */

export const ENDPOINTS = ["chat", "responses"] as const;

export type Endpoint = (typeof ENDPOINTS)[number];

/** Chat completions: the route every model took before the capability existed, and what an absent value reads as. */
export const DEFAULT_ENDPOINT: Endpoint = "chat";

export function isEndpoint(value: unknown): value is Endpoint {
	return typeof value === "string" && (ENDPOINTS as readonly string[]).includes(value);
}
