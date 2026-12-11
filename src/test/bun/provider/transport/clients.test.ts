/**
 * The *Url helpers state what the transport calls, and those lines feed public issue reports. The routes are LiteLLM's
 * (docs.litellm.ai/docs/response_api): /v1/chat/completions and /v1/responses under the auto API root, and the root
 * as-is under an empty apiVersion. Nothing in the repository enforces the proxy's paths, so a slip here would log a URL
 * no proxy serves.
 */
import { describe, test } from "bun:test";
import * as assert from "node:assert";
import { chatCompletionsUrl, responsesUrl } from "../../../../provider/transport/clients";

describe("provider/transport clients endpoint URLs", () => {
	test("the chat and Responses URLs are LiteLLM's routes under the API root", () => {
		const base = "https://proxy.example.com";
		assert.strictEqual(chatCompletionsUrl(base, undefined), `${base}/v1/chat/completions`);
		assert.strictEqual(responsesUrl(base, undefined), `${base}/v1/responses`);
		assert.strictEqual(
			responsesUrl(`${base}/openai`, ""),
			`${base}/openai/responses`,
			"an empty version is the root as-is"
		);
	});
});
