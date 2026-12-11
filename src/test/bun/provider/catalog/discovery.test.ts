import { describe, expect, test } from "bun:test";
import OpenAI from "openai";
import {
	fetchModels,
	mapModelInfoEntry,
	mergeModelDeployments,
	normalizeModelItem,
	parseModelInfoItem,
} from "../../../../provider/catalog/discovery";
import type { DiscoveryLog } from "../../../../provider/catalog/discoveryLog";
import {
	collapseTokenLimits,
	deriveTokenConstraints,
	discoveredCapabilityBaseline,
	replaysReasoningContent,
} from "../../../../provider/catalog/modelCatalog";
import type { ContextLimit, LimitSource } from "../../../../provider/catalog/schemas";
import type { TransportFetch } from "../../../../provider/transport/nodeHttpFetch";
import type { BackoffSleep } from "../../../../provider/transport/retry";
import { retryBudgetMs } from "../../../../provider/transport/retry";
import { RequestError } from "../../../../provider/transport/transportErrors";
import {
	FLOOR_CONTEXT_LENGTH,
	FLOOR_MAX_OUTPUT_TOKENS,
	guessedMaxTokensDefault,
} from "../../../../shared/config/capabilityResolution";
import type { Endpoint } from "../../../../shared/config/endpoints";
import { DISCOVERY_MAX_RETRIES } from "../../../../shared/config/settingSpec";

const BASE_URL = "http://litellm.test";
/** Per attempt, far below any real setting: the clocks under test are the attempt's and the budget's, not the server's. */
const ATTEMPT_TIMEOUT_MS = 50;
const noBackoff: BackoffSleep = () => Promise.resolve();
const neverCancelled = (_error: unknown): _error is Error => false;

type Signal = AbortSignal | null | undefined;
/** What undici rejects or errors a body with once the request's signal aborts. */
const abortError = () => new DOMException("This operation was aborted", "AbortError");

/** Never answers; rejects the way undici does once the attempt's clock aborts the request. */
function hangBeforeHeaders(signal: Signal): Promise<Response> {
	return new Promise((_resolve, reject) => {
		signal?.addEventListener("abort", () => reject(abortError()), { once: true });
	});
}

/** Answers HTTP 200 at once with a body that never flows, which the SDK's own headers clock would never catch. */
function stallAfterHeaders(signal: Signal): Promise<Response> {
	const body = new ReadableStream({
		start(controller) {
			signal?.addEventListener("abort", () => controller.error(abortError()), { once: true });
		},
	});
	return Promise.resolve(new Response(body, { status: 200, headers: { "content-type": "application/json" } }));
}

/** The headers arrive with an error status and the body never flows; the SDK still raises the status, not the stall. */
function stallErrorBody(status: number): Hang {
	return (signal) => stallAfterHeaders(signal).then((answered) => new Response(answered.body, { status }));
}

type Hang = (signal: Signal) => Promise<Response>;
const HANG_PHASES: readonly [phase: string, hang: Hang][] = [
	["before the headers", hangBeforeHeaders],
	["after the headers", stallAfterHeaders],
];

interface Attempts {
	info: number;
	models: number;
}

interface Bodies {
	readonly info: readonly unknown[];
	readonly models: readonly unknown[];
}

const ANSWERED_BODIES: Bodies = { info: [{ model_name: "answered", model_info: {} }], models: [{ id: "fallback" }] };

/** Both discovery endpoints hang for their first `hangs` attempts and answer `bodies` after; every other route is a 404. */
function fakeServer(
	hang: Hang,
	hangs: number,
	bodies: Bodies = ANSWERED_BODIES
): { transport: TransportFetch; attempts: Attempts } {
	const attempts: Attempts = { info: 0, models: 0 };
	const transport: TransportFetch = (url, init) => {
		const { pathname } = new URL(String(url));
		if (pathname === "/v1/model/info") {
			attempts.info += 1;
			return attempts.info <= hangs ? hang(init?.signal) : Promise.resolve(Response.json({ data: bodies.info }));
		}
		if (pathname === "/v1/models") {
			attempts.models += 1;
			return attempts.models <= hangs
				? hang(init?.signal)
				: Promise.resolve(Response.json({ object: "list", data: bodies.models }));
		}
		return Promise.resolve(new Response("", { status: 404 }));
	};
	return { transport, attempts };
}

/** A rich listing answered at once, with an empty /v1/models fallback behind it. */
function richListing(info: readonly unknown[]): TransportFetch {
	return fakeServer(hangBeforeHeaders, 0, { info, models: [] }).transport;
}

function request(transport: TransportFetch) {
	return {
		// Not createServerClient: the bun preload registers happy-dom's window, which the SDK's constructor reads as a
		// browser and refuses. The per-request options getJson passes (maxRetries 0, the signal) are what is under test.
		client: new OpenAI({
			baseURL: `${BASE_URL}/v1`,
			apiKey: "test-key",
			dangerouslyAllowBrowser: true,
			fetch: (url, init) => transport(url instanceof Request ? url.url : url, init),
		}),
		baseUrl: BASE_URL,
		apiVersion: undefined,
		discoveryTimeout: ATTEMPT_TIMEOUT_MS,
		log: () => {},
		isCancellation: neverCancelled,
		sleep: noBackoff,
	};
}

describe("discovery GETs retry a timed-out attempt", () => {
	// Regression: the whole-call bound used to equal the per-attempt timeout, so one hung attempt spent the entire
	// budget and the retries only ever covered fast failures. The SDK's own timeout stops at the headers, so a body that
	// stalls after them is the second way an attempt hangs.
	test.each(HANG_PHASES)(
		"a first attempt that hangs %s past the per-attempt timeout is retried and the second attempt's answer serves",
		async (_phase, hang) => {
			const server = fakeServer(hang, 1);
			const result = await fetchModels(request(server.transport));
			expect(result.models.map((model) => model.id)).toEqual(["answered"]);
			expect(server.attempts).toEqual({ info: 2, models: 0 });
		}
	);

	test.each(HANG_PHASES)(
		"every attempt hanging %s ends the call inside the retry budget with the both-unserved timeout verdict",
		async (_phase, hang) => {
			const server = fakeServer(hang, Number.POSITIVE_INFINITY);
			const started = Date.now();
			const failure = await fetchModels(request(server.transport)).then(
				() => undefined,
				(error: unknown) => error
			);
			const elapsed = Date.now() - started;
			expect(failure).toBeInstanceOf(RequestError);
			const mapped = failure as RequestError;
			expect(mapped.kind).toBe("timeout");
			expect(mapped.logClassification).toBe("RequestError(timeout, discovery, no endpoint served)");
			expect(server.attempts).toEqual({ info: DISCOVERY_MAX_RETRIES + 1, models: DISCOVERY_MAX_RETRIES + 1 });
			// Two GETs, each with its own budget, every attempt run to its timeout and every backoff slept at zero.
			expect(elapsed).toBeLessThan(2 * retryBudgetMs(ATTEMPT_TIMEOUT_MS, DISCOVERY_MAX_RETRIES));
		}
	);
});

describe("a stalled error body keeps its status", () => {
	// Regression: an attempt-clock abort used to replace whatever the SDK threw with its timeout error, so a stalled
	// 401 body was retried three times and reported as a timeout; with retries off, the budget rendering did the same.
	// A status that reached the headers keeps its classification under either clock.
	// Declaring both failures expected turns retries off, so the budget clock and the attempt clock fire together.
	const retriesOff = { expected: { modelInfo: true, modelListing: true } };
	test.each([
		[401, "auth", "retries on", {}],
		[404, "http", "retries on", {}],
		[401, "auth", "retries off", retriesOff],
		[404, "http", "retries off", retriesOff],
	] as const)(
		"an HTTP %i whose body stalls past the attempt timeout ends after one attempt as %s (%s)",
		async (status, kind, _clocks, overrides) => {
			const server = fakeServer(stallErrorBody(status), Number.POSITIVE_INFINITY);
			const failure = await fetchModels({ ...request(server.transport), ...overrides }).then(
				() => undefined,
				(error: unknown) => error
			);
			expect(failure).toBeInstanceOf(RequestError);
			const mapped = failure as RequestError;
			expect(mapped.kind).toBe(kind);
			expect(mapped.status).toBe(status);
			expect(server.attempts).toEqual({ info: 1, models: 1 });
		}
	);
});

/** Through the production parse-and-map path, never by hand. */
function deployment(modelInfo: Record<string, unknown>) {
	const item = parseModelInfoItem({ model_name: "thinking", model_info: modelInfo });
	if (item === undefined) {
		throw new Error("the fixture did not parse");
	}
	return mapModelInfoEntry(item);
}

/** The server level the capability walk reads for this deployment set. */
function serverValues(mapped: ReturnType<typeof deployment>) {
	const baseline = discoveredCapabilityBaseline({
		providers: [mapped.provider],
		limits: mapped.limits,
		modalities: undefined,
		toolCalling: true,
		reasoning: true,
	});
	return baseline.kind === "discovered" ? baseline.values : {};
}

describe("the reasoning replay default a deployment's provider name sets", () => {
	test("LiteLLM spells the provider `deepseek`: that deployment's server level carries replay_reasoning_content true, any other leaves the field unset", () => {
		expect(serverValues(deployment({ litellm_provider: "deepseek" })).replay_reasoning_content).toBe(true);
		for (const modelInfo of [{}, { litellm_provider: "openai" }, { litellm_provider: "anthropic" }]) {
			expect(serverValues(deployment(modelInfo))).not.toHaveProperty("replay_reasoning_content");
		}
	});

	test("a model_name load-balanced over a deepseek and a non-deepseek deployment reports nothing, so the user's record decides", () => {
		const merged = mergeModelDeployments([
			deployment({ litellm_provider: "deepseek" }),
			deployment({ litellm_provider: "openai" }),
		]);
		expect(serverValues(merged)).not.toHaveProperty("replay_reasoning_content");
		const allDeepseek = mergeModelDeployments([
			deployment({ litellm_provider: "deepseek" }),
			deployment({ litellm_provider: "deepseek" }),
		]);
		expect(serverValues(allDeepseek).replay_reasoning_content).toBe(true);
	});

	test("the providers-array shape (/v1/models, and /v1/model/info entries carrying one) stamps each entry from its own provider name, so a DeepSeek route found that way replays too", () => {
		const noLog = (() => {}) as DiscoveryLog;
		const groupProviders = (names: readonly string[]) => {
			const item = normalizeModelItem({ id: "thinking", providers: names.map((provider) => ({ provider })) }, noLog);
			if (item.shape.kind !== "group") {
				throw new Error("the fixture did not produce a provider group");
			}
			return item.shape.providers;
		};
		const groupValues = (names: readonly string[]) => {
			const providers = groupProviders(names);
			const baseline = discoveredCapabilityBaseline({
				providers,
				limits: mapModelInfoEntry(expectParsed(parseModelInfoItem({ model_name: "thinking", model_info: {} }))).limits,
				modalities: undefined,
				toolCalling: true,
				reasoning: true,
			});
			return baseline.kind === "discovered" ? baseline.values : {};
		};

		expect(replaysReasoningContent(groupProviders(["deepseek"]))).toBe(true);
		expect(groupValues(["deepseek", "deepseek"]).replay_reasoning_content).toBe(true);
		// Mixed routes report false: the proxy may route to the deployment that rejects the field.
		expect(replaysReasoningContent(groupProviders(["deepseek", "openrouter"]))).toBe(false);
		expect(groupValues(["deepseek", "openrouter"]).replay_reasoning_content).toBe(false);
		expect(replaysReasoningContent(groupProviders(["openrouter", "anthropic"]))).toBe(false);
		expect(groupValues(["openrouter", "anthropic"])).not.toHaveProperty("replay_reasoning_content");
	});
});

describe("the endpoint a deployment's model info selects", () => {
	test("mode responses or chat decides the server level; the supported_endpoints list speaks only when the mode is neither: a list naming only /v1/responses reads responses, a chat path reads chat, and no signal reports nothing", () => {
		expect(serverValues(deployment({ mode: "responses" })).endpoint).toBe("responses");
		expect(serverValues(deployment({ supported_endpoints: ["/v1/responses"] })).endpoint).toBe("responses");
		expect(serverValues(deployment({ supported_endpoints: ["/responses"] })).endpoint).toBe("responses");
		// LiteLLM's eligibility reader wraps a bare string into a one-element list (endpoint_eligibility.py).
		expect(serverValues(deployment({ supported_endpoints: "/v1/responses" })).endpoint).toBe("responses");
		// LiteLLM's registry lists a bridged chat route beside /v1/responses on some Responses-native models; the mode decides.
		expect(
			serverValues(deployment({ mode: "responses", supported_endpoints: ["/v1/chat/completions", "/v1/responses"] }))
				.endpoint
		).toBe("responses");
		expect(serverValues(deployment({ mode: "chat", supported_endpoints: ["/v1/responses"] })).endpoint).toBe("chat");
		expect(serverValues(deployment({ mode: "embedding", supported_endpoints: ["/v1/responses"] })).endpoint).toBe(
			"responses"
		);
		// Without a mode, a list naming both endpoints keeps the default route: chat completions serve such a model today.
		expect(serverValues(deployment({ supported_endpoints: ["/v1/chat/completions", "/v1/responses"] })).endpoint).toBe(
			"chat"
		);
		expect(serverValues(deployment({ mode: "chat" })).endpoint).toBe("chat");
		expect(serverValues(deployment({ supported_endpoints: ["/chat/completions"] })).endpoint).toBe("chat");
		for (const modelInfo of [{}, { mode: "audio_speech" }, { supported_endpoints: ["/v1/embeddings"] }]) {
			expect(serverValues(deployment(modelInfo))).not.toHaveProperty("endpoint");
		}
	});

	test(
		"LiteLLM reads a supported_endpoints entry the way its endpoint_eligibility module does (docs/proxy/" +
			"model_management#reject-chat-calls-on-non-chat-models): case folded, slashes trimmed, then one /openai, one " +
			"/v1beta, and one /v1 prefix peeled in that order, then everything through the last colon dropped; an Azure " +
			"deployment path or an unknown prefix names no endpoint",
		() => {
			const cases: readonly [paths: readonly string[], endpoint: Endpoint | undefined][] = [
				[["/v1/responses", "/openai/chat/completions"], "chat"],
				[["/OPENAI/v1/responses/"], "responses"],
				[["/v1beta/chat/completions"], "chat"],
				[["/V1Beta/Responses/"], "responses"],
				[["v1/responses"], "responses"],
				[["/openai/chat/completions"], "chat"],
				// A Gemini-style path names its action after the colon, as LiteLLM's helper reads it.
				[["/v1/models/example:responses"], "responses"],
				[["/v1/responses", "/v1/models/example:chat/completions"], "chat"],
				[["/v1beta/models/example:generateContent"], undefined],
				// The deployment path does not count, so this list names Responses alone.
				[["/v1/responses", "/openai/deployments/example/chat/completions"], "responses"],
				[["/v2/responses"], undefined],
				[["/v1/v1/responses"], undefined],
			];
			expect(cases.map(([paths]) => serverValues(deployment({ supported_endpoints: [...paths] })).endpoint)).toEqual(
				cases.map(([, endpoint]) => endpoint)
			);
		}
	);

	test("a model_name load-balanced over a responses and a chat deployment merges to chat; all-responses deployments merge to responses; a responses deployment beside an unknown one reports nothing", () => {
		const mixed = mergeModelDeployments([deployment({ mode: "responses" }), deployment({ mode: "chat" })]);
		expect(serverValues(mixed).endpoint).toBe("chat");
		const allResponses = mergeModelDeployments([
			deployment({ mode: "responses" }),
			deployment({ supported_endpoints: ["/v1/responses"] }),
		]);
		expect(serverValues(allResponses).endpoint).toBe("responses");
		const partlyUnknown = mergeModelDeployments([deployment({ mode: "responses" }), deployment({})]);
		expect(serverValues(partlyUnknown)).not.toHaveProperty("endpoint");
	});

	test(
		"the providers-array shapes read the endpoint from the entry's model_info, else from LiteLLM's own top-level mode, " +
			"never from a provider's own key: an entry with neither reports unknown, one with either reports on the rich " +
			"listing, grouped or bare",
		async () => {
			// The item carries the entry-level endpoint registration's baselineFor forwards; null is unknown.
			const entryEndpoint = async (entry: Record<string, unknown>) => {
				const { models } = await fetchModels(request(richListing([entry])));
				return expectParsed(models[0]).endpoint;
			};

			expect(
				await entryEndpoint({
					id: "thinking",
					providers: [{ provider: "openai", endpoint: "responses" }, { provider: "azure" }],
				})
			).toBeNull();
			// The registration filter already reads a listing-shaped entry's model_info.mode; the endpoint follows the same field.
			expect(
				await entryEndpoint({ id: "thinking", providers: [{ provider: "openai" }], model_info: { mode: "responses" } })
			).toBe("responses");
			expect(
				await entryEndpoint({
					id: "thinking",
					providers: [{ provider: "openai" }],
					model_info: { supported_endpoints: ["/v1/chat/completions"] },
				})
			).toBe("chat");
			// LiteLLM's own /v1/models entry (ModelInfoResponse) carries mode at the top level and nests no model_info.
			expect(await entryEndpoint({ id: "thinking", mode: "responses" })).toBe("responses");
			// A nested model_info speaks first where a proxy sends both.
			expect(await entryEndpoint({ id: "thinking", mode: "chat", model_info: { mode: "responses" } })).toBe(
				"responses"
			);
		}
	);

	test(
		"LiteLLM's /v1/models entry carries max_input_tokens and max_output_tokens at the top level: a route stating no " +
			"token limit takes the entry's, one stating any keeps its own four, and a nested model_info speaks first, its " +
			"legacy max_tokens included",
		async () => {
			const { models } = await fetchModels(
				request(
					richListing([
						{
							id: "routed",
							providers: [
								{ provider: "openai" },
								{ provider: "azure", max_input_tokens: 100000 },
								{ provider: "anthropic", max_tokens: 4096 },
								{ provider: "google", context_length: 32000 },
							],
							max_input_tokens: "200000",
							max_output_tokens: 8192,
						},
						{
							id: "nested",
							providers: [{ provider: "openai" }],
							max_input_tokens: 1,
							model_info: { max_input_tokens: 300000 },
						},
						{
							id: "legacy-nested",
							providers: [{ provider: "mistral" }],
							model_info: { max_tokens: 16384 },
							max_output_tokens: 32768,
						},
						{
							id: "mirrored",
							providers: [{ provider: "mistral" }],
							model_info: { max_input_tokens: 65536, max_tokens: 65536 },
							max_output_tokens: 2048,
						},
						{
							id: "distinct-nested",
							providers: [{ provider: "mistral" }],
							model_info: { max_input_tokens: 32768, max_tokens: 2048 },
						},
						{
							id: "sized-route",
							providers: [{ provider: "mistral", max_input_tokens: 32768, max_tokens: 2048 }],
							max_output_tokens: 8192,
						},
						{ id: "equal-route", providers: [{ provider: "mistral", max_input_tokens: 65536, max_tokens: 65536 }] },
						{ id: "windowed", providers: [{ provider: "mistral", context_length: 16384 }], max_output_tokens: 32768 },
						{ id: "narrow", providers: [{ provider: "mistral", context_length: 2048 }], max_output_tokens: 32768 },
						{ id: "narrow-input", providers: [{ provider: "mistral", max_input_tokens: 2048 }] },
					])
				)
			);
			const routesOf = (id: string) => {
				const item = expectParsed(models.find((model) => model.id === id));
				if (item.shape.kind !== "group") {
					throw new Error("the fixture did not produce a provider group");
				}
				return item.shape.providers;
			};
			const limitsOf = (id: string) => routesOf(id).map((route) => [route.max_input_tokens, route.max_output_tokens]);
			expect(limitsOf("routed")).toEqual([
				[200000, 8192],
				[100000, undefined],
				[undefined, undefined],
				[undefined, undefined],
			]);
			// The routes' own numbers reach the derivation untouched: 4096 stays the output limit, 32000 the window.
			const derived = routesOf("routed").map((route) => deriveTokenConstraints(route));
			expect(derived[0]?.output.value).toBe(8192);
			expect(derived[2]?.output.value).toBe(4096);
			expect(derived[3]?.context.value).toBe(32000);
			expect(limitsOf("nested")).toEqual([[300000, undefined]]);
			// The rich listing reads a nested max_tokens as the output limit when max_output_tokens is absent; so does this one.
			expect(limitsOf("legacy-nested")).toEqual([[undefined, 16384]]);
			// A nested max_tokens equal to max_input_tokens is read as LiteLLM's input mirror, never as an output limit.
			expect(limitsOf("mirrored")).toEqual([[65536, 2048]]);
			// One that differs from max_input_tokens is read as an output limit.
			expect(limitsOf("distinct-nested")).toEqual([[32768, 2048]]);
			// A route record's max_tokens is its output limit whatever stands beside it: the shape is not model_info.
			const [sizedRoute] = routesOf("sized-route").map((route) => deriveTokenConstraints(route));
			expect([sizedRoute?.output.value, sizedRoute?.defaultMaxTokens]).toEqual([2048, 2048]);
			const [equalRoute] = routesOf("equal-route").map((route) => deriveTokenConstraints(route));
			expect(equalRoute?.output.value).toBe(65536);
			// An entry-level output limit never meets a route-level window it could exceed, and the fill under a declared
			// window (context_length, else max_input_tokens) stays inside it: neither the advertised limit nor the request
			// default passes the window. A context_length under twice the floor halves the fill (an input budget standing
			// in bounds it whole): a ceiling, never a server report, so a user fallback output still fills under it at the
			// walk.
			const windows: [id: string, window: number, contextLength: number, source: LimitSource][] = [
				["windowed", 16384, 16384, "ceiling"],
				["narrow", 2048, 2048, "ceiling"],
				["narrow-input", 2048, FLOOR_CONTEXT_LENGTH, "ceiling"],
			];
			for (const [id, window, contextLength, source] of windows) {
				const [route] = routesOf(id).map((route) => deriveTokenConstraints(route));
				expect(route?.context.value).toBe(contextLength);
				expect(route?.output.value).toBeLessThanOrEqual(window);
				expect(route?.defaultMaxTokens).toBeLessThanOrEqual(window);
				expect([route?.output.source, route?.declaredWindow]).toEqual([source, window]);
			}
		}
	);

	test(
		"LiteLLM's get_model_info writes max_tokens as max_output_tokens when that exists, else as a copy of " +
			"max_input_tokens (utils.py), and a configured model_info overrides either field (proxy_server.py); the " +
			"extension reads an equal max_tokens beside max_input_tokens as that mirror and any other as an output limit",
		() => {
			const rows: [modelInfo: Record<string, unknown>, output: number | undefined][] = [
				[{ max_tokens: 16384 }, 16384],
				[{ max_input_tokens: 32768, max_tokens: 2048 }, 2048],
				[{ max_input_tokens: 65536, max_tokens: 65536 }, undefined],
				[{ max_input_tokens: 32768, max_tokens: 2048, max_output_tokens: 1024 }, 1024],
			];
			for (const [modelInfo, output] of rows) {
				const limits = deployment(modelInfo).limits;
				expect([limits.output.value, limits.defaultMaxTokens, limits.output.source]).toEqual([
					output ?? FLOOR_MAX_OUTPUT_TOKENS,
					output ?? guessedMaxTokensDefault(FLOOR_MAX_OUTPUT_TOKENS),
					output === undefined ? "guess" : "reported",
				]);
			}
			expect(deployment({ max_input_tokens: 65536, max_tokens: 65536 }).limits.maxInputTokens).toBe(65536);
		}
	);

	test(
		"a merged pool advertises and serves the strictest output limit a deployment reported, never the floor fill of " +
			"one that reported none: the fill protects the request default alone, and a pool where none reported keeps " +
			"the floor off the server level",
		() => {
			const unreported = { max_input_tokens: 65536, max_tokens: 65536 };
			const pool = mergeModelDeployments([
				deployment(unreported),
				deployment({ max_input_tokens: 65536, max_output_tokens: 32768 }),
			]);
			expect([pool.limits.output.value, serverValues(pool).max_output_tokens]).toEqual([32768, 32768]);
			expect(pool.limits.defaultMaxTokens).toBe(guessedMaxTokensDefault(FLOOR_MAX_OUTPUT_TOKENS));
			const noneReported = mergeModelDeployments([deployment(unreported), deployment({})]);
			expect(noneReported.limits.output).toEqual({ value: FLOOR_MAX_OUTPUT_TOKENS, source: "guess" });
			expect(serverValues(noneReported)).not.toHaveProperty("max_output_tokens");
			// A contributor that reported no output limit still bounds the pool by the window it declared: 16384 is the
			// tightest figure the server itself stated, and the 16000 guess is no contributor once another reported.
			const windowed = mergeModelDeployments([
				deployment({ max_input_tokens: 16384 }),
				deployment({ max_input_tokens: 65536, max_output_tokens: 32768 }),
			]);
			expect([windowed.limits.output.value, serverValues(windowed).max_output_tokens]).toEqual([16384, 16384]);
			expect(windowed.limits.defaultMaxTokens).toBe(guessedMaxTokensDefault(FLOOR_MAX_OUTPUT_TOKENS));
		}
	);

	test(
		"a pool of two deployments that both reported an output keeps the strictest report, 8192 beside a 2048 input " +
			"budget: a reporting contributor's own window never bounds the pool's output (the server is right about its " +
			"own pair, and a model_info window is the input budget mapModelInfoEntry synthesized)",
		() => {
			const bothReported = mergeModelDeployments([
				deployment({ max_input_tokens: 2048, max_output_tokens: 8192 }),
				deployment({ max_input_tokens: 65536, max_output_tokens: 32768 }),
			]);
			expect([bothReported.limits.output.value, serverValues(bothReported).max_output_tokens]).toEqual([8192, 8192]);
			expect(bothReported.limits.defaultMaxTokens).toBe(8192);
		}
	);

	test(
		"a pool's unreported input budget is its window minus the merged output, fills included: a 6000 window beside a " +
			"3000-input route fits 3000 and 3000, and a reported input cap stays as reported",
		() => {
			const split = collapseTokenLimits([
				deriveTokenConstraints({ context_length: 6000 }),
				deriveTokenConstraints({ max_input_tokens: 3000 }),
			]);
			expect([split.output, split.maxInputTokens, split.groundedMaxInputTokens, split.defaultMaxTokens]).toEqual([
				{ value: 3000, source: "ceiling" },
				3000,
				3000,
				3000,
			]);
			const capped = mergeModelDeployments([
				deployment({ max_input_tokens: 100000, max_output_tokens: 4000 }),
				deployment({ max_input_tokens: 120000, max_output_tokens: 32000 }),
			]);
			expect([capped.limits.output.value, capped.limits.maxInputTokens]).toEqual([4000, 100000]);
			expect(serverValues(capped)).toMatchObject({ max_input_tokens: 100000, max_output_tokens: 4000 });
		}
	);

	test(
		"a merged pool's server level carries the strictest context window a deployment reported, never the floor " +
			"guess of one that reported none, and the collapsed context says which it rests on",
		() => {
			const rows: [
				pool: Record<string, unknown>[],
				serverContext: number | undefined,
				source: ContextLimit["source"],
			][] = [
				[[{ max_input_tokens: 200000 }, {}], 200000, "reported"],
				[[{ max_input_tokens: 200000 }, { max_input_tokens: 32000 }], 32000, "reported"],
				[[{}, {}], undefined, "guess"],
			];
			for (const [pool, serverContext, source] of rows) {
				const [first, ...rest] = pool.map(deployment);
				const merged = mergeModelDeployments([expectParsed(first), ...rest]);
				expect(serverValues(merged).context_length).toBe(serverContext);
				expect(merged.limits.context).toEqual({ value: serverContext ?? FLOOR_CONTEXT_LENGTH, source });
			}
		}
	);

	test(
		"an input budget derived from a guessed output is a guess: the server level carries a reported max_input_tokens " +
			"or a window minus a REPORTED output, standalone and in a pool, so the walk derives the rest again once " +
			"overrides and fallbacks have resolved the output",
		() => {
			const rows = [
				[deriveTokenConstraints({ context_length: 8192 }), undefined],
				[deriveTokenConstraints({ context_length: 8192, max_output_tokens: 6000 }), 2192],
				[deriveTokenConstraints({ max_input_tokens: 3000 }), 3000],
				[
					collapseTokenLimits([
						deriveTokenConstraints({ context_length: 6000 }),
						deriveTokenConstraints({ context_length: 20000 }),
					]),
					undefined,
				],
				[
					collapseTokenLimits([
						deriveTokenConstraints({ context_length: 32768 }),
						deriveTokenConstraints({ context_length: 65536, max_output_tokens: 32000 }),
					]),
					768,
				],
				[
					collapseTokenLimits([
						deriveTokenConstraints({ context_length: 6000 }),
						deriveTokenConstraints({ context_length: 20000, max_input_tokens: 10000 }),
					]),
					10000,
				],
			] as const;
			for (const [limits, grounded] of rows) {
				expect(limits.groundedMaxInputTokens).toBe(grounded);
			}
			// Attach still advertises the derived budget; only the server level leaves it to the walk. In the last pool the
			// narrow route's guess-derived 3000 is the advertised budget while the wide route's reported 10000 is the
			// server's; the walk bounds that cap by the narrow window once the output is resolved.
			expect(deriveTokenConstraints({ context_length: 8192 }).maxInputTokens).toBe(4096);
			expect(expectParsed(rows[5])[0].maxInputTokens).toBe(3000);
		}
	);

	test("the mode filter judges a /v1/models-shaped entry by LiteLLM's top-level mode as it judges a /v1/model/info entry by model_info.mode: embedding entries of either shape drop and count, a responses one registers with its endpoint", async () => {
		const result = await fetchModels(
			request(
				richListing([
					{ id: "embed", mode: "embedding" },
					{ model_name: "embed-rich", model_info: { mode: "embedding" } },
					{ id: "talk", mode: "responses" },
				])
			)
		);
		expect(result.models.map((model) => [model.id, model.endpoint])).toEqual([["talk", "responses"]]);
		expect(result.skippedModeCounts).toEqual({ embedding: 2 });
	});
});

function expectParsed<T>(value: T | undefined): T {
	if (value === undefined) {
		throw new Error("the fixture did not parse");
	}
	return value;
}
