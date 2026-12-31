import * as assert from "node:assert";
import { HttpResponse, http } from "msw/http";
import * as vscode from "vscode";
import { entryModelParametersFor } from "../../../../extension/servers/serverSync/setting";
import type { GroupServer, LiteLLMModelInfo } from "../../../../provider/catalog/groupModels";
import { attachGroup, groupClientId, parseModelMetadata } from "../../../../provider/catalog/groupModels";
import {
	DEFAULT_REASONING_EFFORT_LEVELS,
	pickerSchema,
	reasoningEffortSchema,
} from "../../../../provider/catalog/modelConfiguration";
import { groupIdentity } from "../../../../provider/catalog/statusWindow";
import { ChatClient } from "../../../../provider/transport/chatClient";
import type { CapabilityCatalogLookup } from "../../../../shared/config/capabilityResolution";
import { resolveModelParameters } from "../../../../shared/config/parameterResolution";
import { resolveSessionIdHeader } from "../../../../shared/config/sessionId";
import { getModelParametersConfig } from "../../../../shared/config/settings";
import { convertMessages } from "../../../../shared/conversion/messages";
import { estimateWireMessagesTokens } from "../../../../shared/conversion/tokenEstimation";
import type { OpenAIChatMessage } from "../../../../shared/conversion/wire";
import { normalizeBaseUrl } from "../../../../shared/util/baseUrl";
import { fixedHeaderValue } from "../../../../shared/util/headers";
import {
	CHAT_COMPLETIONS_URL,
	discoveryHandlers,
	MODEL_INFO_URL,
	mswServer,
	sseResponse,
	TEST_BASE_URL,
	useMsw,
} from "../../../mocks/handlers";
import { DEFAULT_DISCOVERY_PAYLOAD, expectDefined, makeModelInfo } from "../../../pureHelpers";
import {
	captureRequest,
	captureRequestBody,
	createConfiguredProvider,
	makeProvider,
	systemMessage,
	testGroupServer,
	userMessage,
	withConfig,
	withWorkspaceFolder,
} from "../../../testUtils";

/** Served with the Thinking Effort control, as the decorator serves a reasoning model: a pick counts only for a menu the served schema offers. */
const modelInfo = makeModelInfo({ configurationSchema: reasoningEffortSchema(DEFAULT_REASONING_EFFORT_LEVELS) });
/** The Default group as the host serves it, for requests that bypass captureRequest. */
const servedModel = attachGroup(modelInfo, groupIdentity(testGroupServer(), groupClientId(testGroupServer())));

/**
 * Put the Default group in the provider's status window the way a host sweep does, so a direct
 * provideLanguageModelChatResponse call can route; the discovery handlers answer that one sweep.
 */
async function serveDefaultGroup(provider: ReturnType<typeof makeProvider>): Promise<void> {
	mswServer.use(...discoveryHandlers(DEFAULT_DISCOVERY_PAYLOAD));
	await provider.provideLanguageModelChatInformation({ silent: true }, new vscode.CancellationTokenSource().token);
}

/**
 * The live-configuration read of the configured-parameters merge, exactly as the request path composes it (requests
 * reach the same merge through the provider's memoized ModelResolutionTable).
 */
function getModelParameters(
	rawModelId: string,
	entryParameters?: Readonly<Record<string, Readonly<Record<string, unknown>>>>
) {
	return resolveModelParameters({ rawModelId, globalParameters: getModelParametersConfig(), entryParameters });
}

function singleProviderListing(provider: Record<string, string | number | boolean | null>) {
	return {
		object: "list",
		data: [
			{
				id: "test-model",
				object: "model",
				created: 0,
				owned_by: "test",
				providers: [{ provider: "test-provider", status: "active", supports_tools: true, ...provider }],
			},
		],
	};
}

suite("provider/request contract", () => {
	useMsw();

	suite("token constraints", () => {
		test("uses token constraints from provider info when available", async () => {
			const provider = makeProvider(TEST_BASE_URL);
			mswServer.use(
				...discoveryHandlers(
					singleProviderListing({ context_length: 100000, max_output_tokens: 8000, max_input_tokens: 90000 })
				)
			);

			const infos = await provider.provideLanguageModelChatInformation(
				{ silent: true },
				new vscode.CancellationTokenSource().token
			);

			const providerEntry = infos.find((i) => i.id === "test-model:test-provider");
			assert.ok(providerEntry, "Provider entry should exist");
			assert.equal(providerEntry.maxOutputTokens, 8000);
			assert.equal(providerEntry.maxInputTokens, 90000);
		});

		test("registers models as selectable BYOK entries without the retired metadata bag", async () => {
			const provider = makeProvider(TEST_BASE_URL);
			mswServer.use(...discoveryHandlers(singleProviderListing({})));

			const infos = await provider.provideLanguageModelChatInformation(
				{ silent: true },
				new vscode.CancellationTokenSource().token
			);
			const providerEntry = infos.find((i) => i.id === "test-model:test-provider");
			assert.ok(providerEntry);

			assert.equal(
				providerEntry.isUserSelectable,
				true,
				"absent fails the truthy checks in the host's MCP sampling picker and local chat sessions"
			);
			assert.equal(providerEntry.isBYOK, true, "models run against the user's own LiteLLM credentials");
			assert.ok(!("metadata" in providerEntry), "the pre-1.120 metadata duplicate is retired");
		});

		test("treats null provider max_input_tokens as missing and derives context minus output", async () => {
			mswServer.use(
				...discoveryHandlers(
					singleProviderListing({ context_length: 100000, max_output_tokens: 8000, max_input_tokens: null })
				)
			);
			const infos = await makeProvider(TEST_BASE_URL).provideLanguageModelChatInformation(
				{ silent: true },
				new vscode.CancellationTokenSource().token
			);
			const providerEntry = infos.find((i) => i.id === "test-model:test-provider");
			assert.ok(providerEntry);
			assert.equal(providerEntry.maxInputTokens, 92000);
		});

		test("uses the built-in floors when the provider declares nothing", async () => {
			mswServer.use(...discoveryHandlers(singleProviderListing({})));
			const infos = await withConfig({}, () =>
				makeProvider(TEST_BASE_URL).provideLanguageModelChatInformation(
					{ silent: true },
					new vscode.CancellationTokenSource().token
				)
			);
			const providerEntry = infos.find((i) => i.id === "test-model:test-provider");
			assert.ok(providerEntry);
			assert.equal(providerEntry.maxOutputTokens, 16000);
			assert.equal(providerEntry.maxInputTokens, 112000);
		});

		test("aggregates collapse to the minimum standalone constraints for cheapest/fastest entries", async () => {
			// provider-a declares a max_input_tokens tighter than its context minus output; the aggregate must respect
			// the declared input limit.
			const provider = makeProvider(TEST_BASE_URL);
			mswServer.use(
				...discoveryHandlers({
					object: "list",
					data: [
						{
							id: "test-model",
							object: "model",
							created: 0,
							owned_by: "test",
							providers: [
								{
									provider: "provider-a",
									status: "active",
									supports_tools: true,
									context_length: 100000,
									max_output_tokens: 8000,
									max_input_tokens: 30000,
								},
								{
									provider: "provider-b",
									status: "active",
									supports_tools: true,
									context_length: 50000,
									max_output_tokens: 4000,
								},
							],
						},
					],
				})
			);

			const infos = await provider.provideLanguageModelChatInformation(
				{ silent: true },
				new vscode.CancellationTokenSource().token
			);

			const cheapestEntry = infos.find((i) => i.id === "test-model:cheapest");
			const fastestEntry = infos.find((i) => i.id === "test-model:fastest");
			assert.ok(cheapestEntry);
			assert.ok(fastestEntry);
			assert.equal(cheapestEntry.maxOutputTokens, 4000);
			assert.equal(fastestEntry.maxOutputTokens, 4000);
			assert.equal(
				cheapestEntry.maxInputTokens,
				30000,
				"provider-a's declared input limit is the strictest standalone constraint and must cap the aggregate"
			);
			assert.equal(fastestEntry.maxInputTokens, 30000);
		});

		test("provider max_output_tokens takes priority over max_tokens", async () => {
			const provider = makeProvider(TEST_BASE_URL);
			mswServer.use(
				...discoveryHandlers(
					singleProviderListing({ context_length: 100000, max_tokens: 10000, max_output_tokens: 8000 })
				)
			);

			const infos = await provider.provideLanguageModelChatInformation(
				{ silent: true },
				new vscode.CancellationTokenSource().token
			);

			const providerEntry = infos.find((i) => i.id === "test-model:test-provider");
			assert.ok(providerEntry);
			assert.equal(providerEntry.maxOutputTokens, 8000);
		});
	});

	suite("models.parameters configuration", () => {
		test("exact model ID match returns parameters", async () => {
			const params = await withConfig(
				{ "models.parameters": { "gpt-4": { temperature: 0.8, max_tokens: 8000 } } },
				() => getModelParameters("gpt-4").params
			);
			assert.deepEqual(params, { temperature: 0.8, max_tokens: 8000 });
		});

		test("an exact key matches only its exact ID; a trailing glob matches the family", async () => {
			const exactOnly = await withConfig(
				{ "models.parameters": { "gpt-4": { temperature: 0.7 } } },
				() => getModelParameters("gpt-4-turbo:openai").params
			);
			assert.deepEqual(exactOnly, {}, "exact keys are no longer implicit prefixes");

			const viaGlob = await withConfig(
				{ "models.parameters": { "gpt-4*": { temperature: 0.7 } } },
				() => getModelParameters("gpt-4-turbo:openai").params
			);
			assert.deepEqual(viaGlob, { temperature: 0.7 });
		});

		test("the glob with the longest literal prefix takes precedence", async () => {
			const params = await withConfig(
				{
					"models.parameters": {
						"gpt*": { temperature: 0.5 },
						"gpt-4*": { temperature: 0.7 },
						"gpt-4-turbo*": { temperature: 0.9 },
					},
				},
				() => getModelParameters("gpt-4-turbo:fastest").params
			);
			assert.deepEqual(params, { temperature: 0.9 });
		});

		test("no match returns empty object", async () => {
			const params = await withConfig(
				{ "models.parameters": { "gpt-4": { temperature: 0.7 } } },
				() => getModelParameters("claude-opus").params
			);
			assert.deepEqual(params, {});
		});

		test("empty configuration returns empty object", async () => {
			const params = await withConfig({}, () => getModelParameters("gpt-4").params);
			assert.deepEqual(params, {});
		});

		test("models.parameters supports various parameter types", async () => {
			const params = await withConfig(
				{
					"models.parameters": {
						"test-model": {
							temperature: 0.8,
							max_tokens: 4096,
							top_p: 0.9,
							frequency_penalty: 0.5,
							presence_penalty: 0.3,
							stop: ["END", "STOP"],
						},
					},
				},
				() => getModelParameters("test-model").params
			);
			assert.deepEqual(params, {
				temperature: 0.8,
				max_tokens: 4096,
				top_p: 0.9,
				frequency_penalty: 0.5,
				presence_penalty: 0.3,
				stop: ["END", "STOP"],
			});
		});

		test("a pre-migration URL-scoped key is inert in the global record", async () => {
			// Server scoping is gone from the global records: a "https://host/model" key can never match a model ID.
			// The upgrade migration moves such keys into the owning server entry.
			const params = await withConfig(
				{
					"models.parameters": {
						"http://litellm.test/gpt-4": { temperature: 0.2 },
						"gpt-4": { temperature: 0.8 },
					},
				},
				() => getModelParameters("gpt-4").params
			);
			assert.deepEqual(params, { temperature: 0.8 });
		});

		test("a pre-migration label scope no longer matches", async () => {
			const params = await withConfig(
				{
					"models.parameters": {
						"Production/gpt-4": { temperature: 0.4 },
						"gpt-4": { temperature: 0.8 },
					},
				},
				() => getModelParameters("gpt-4").params
			);
			assert.deepEqual(params, { temperature: 0.8 });
		});
	});

	suite("per-entry models.parameters", () => {
		/** The declared entry's group, as the host serves it: the entry's label at the test base URL. */
		const labeledGroup = (label: string): GroupServer => ({
			baseUrl: normalizeBaseUrl(TEST_BASE_URL),
			apiKey: fixedHeaderValue("test-key"),
			label,
		});

		test("entry parameters override the global match key by key", async () => {
			const params = await withConfig(
				{ "models.parameters": { "gpt-4*": { temperature: 0.8, top_p: 0.9 } } },
				() => getModelParameters("gpt-4-turbo", { "gpt-4*": { temperature: 0.2 } }).params
			);
			assert.deepEqual(params, { temperature: 0.2, top_p: 0.9 });
		});

		test("the most specific matcher wins within the entry record; URL keys are inert there too", async () => {
			const params = await withConfig(
				{ "models.parameters": {} },
				() =>
					getModelParameters("gpt-4-turbo", {
						"gpt*": { temperature: 0.5 },
						"gpt-4*": { temperature: 0.7 },
						"http://litellm.test/gpt-4": { temperature: 0.3 },
					}).params
			);
			assert.deepEqual(params, { temperature: 0.7 }, "a URL-prefixed entry key is just a non-matching key");
		});

		test("two entries sharing a base URL and key each send their own entry parameters", async () => {
			// Base-URL scoping cannot tell these apart, the entry label can. The resolver is the real extension-side
			// contract (entryModelParametersFor) over a declared setting, wired exactly as activation wires it.
			const setting = [
				{
					label: "team-a",
					baseUrl: TEST_BASE_URL,
					models: { parameters: { "test-model": { temperature: 0.1, top_p: 0.9 } } },
				},
				{ label: "team-b", baseUrl: TEST_BASE_URL, models: { parameters: { "test-model": { temperature: 0.6 } } } },
			];
			const provider = makeProvider(TEST_BASE_URL, "test-key", undefined, {
				getEntryModelParameters: (label, baseUrl) => entryModelParametersFor(setting, label, baseUrl),
			});
			const globalConfig = { "models.parameters": { "test-model": { temperature: 0.8, seed: 7 } } };

			const bodyA = await withConfig(globalConfig, () =>
				captureRequestBody(
					provider,
					modelInfo,
					{ toolMode: vscode.LanguageModelChatToolMode.Auto },
					{ group: labeledGroup("team-a") }
				)
			);
			assert.strictEqual(bodyA.temperature, 0.1);
			assert.strictEqual(bodyA.top_p, 0.9);
			assert.strictEqual(bodyA.seed, 7, "the global setting still supplies keys the entry leaves unset");

			const bodyB = await withConfig(globalConfig, () =>
				captureRequestBody(
					provider,
					modelInfo,
					{ toolMode: vscode.LanguageModelChatToolMode.Auto },
					{ group: labeledGroup("team-b") }
				)
			);
			assert.strictEqual(bodyB.temperature, 0.6);
			assert.strictEqual(bodyB.seed, 7);
		});

		test("a label match at a different base URL yields only the global setting", async () => {
			// A stale group can outlive a baseUrl edit and an external group can carry any label; neither may inherit a
			// declared entry's parameters.
			const setting = [
				{
					label: "team-a",
					baseUrl: "http://elsewhere.test",
					models: { parameters: { "test-model": { temperature: 0.1 } } },
				},
			];
			const provider = makeProvider(TEST_BASE_URL, "test-key", undefined, {
				getEntryModelParameters: (label, baseUrl) => entryModelParametersFor(setting, label, baseUrl),
			});
			const body = await withConfig({ "models.parameters": { "test-model": { temperature: 0.8 } } }, () =>
				captureRequestBody(
					provider,
					modelInfo,
					{ toolMode: vscode.LanguageModelChatToolMode.Auto },
					{ group: labeledGroup("team-a") }
				)
			);
			assert.strictEqual(body.temperature, 0.8, "only the global setting applies");
		});

		test("a base URL match under a different label yields only the global setting", async () => {
			const setting = [
				{ label: "team-a", baseUrl: TEST_BASE_URL, models: { parameters: { "test-model": { temperature: 0.1 } } } },
			];
			const provider = makeProvider(TEST_BASE_URL, "test-key", undefined, {
				getEntryModelParameters: (label, baseUrl) => entryModelParametersFor(setting, label, baseUrl),
			});
			const body = await withConfig({ "models.parameters": { "test-model": { temperature: 0.8 } } }, () =>
				captureRequestBody(
					provider,
					modelInfo,
					{ toolMode: vscode.LanguageModelChatToolMode.Auto },
					{ group: labeledGroup("team-b") }
				)
			);
			assert.strictEqual(body.temperature, 0.8, "only the global setting applies");
		});

		test("runtime options and the picker configuration still outrank entry parameters", async () => {
			const provider = makeProvider(TEST_BASE_URL, "test-key", undefined, {
				getEntryModelParameters: () => ({
					"test-model": { temperature: 0.2, reasoning_effort: "low", max_tokens: 3333 },
				}),
			});
			const body = await withConfig({ "models.parameters": { "test-model": { max_tokens: 2222 } } }, () =>
				captureRequestBody(
					provider,
					modelInfo,
					{
						toolMode: vscode.LanguageModelChatToolMode.Auto,
						modelOptions: { temperature: 0.9 },
						modelConfiguration: { reasoningEffort: "high" },
					},
					{ group: labeledGroup("team-a") }
				)
			);
			assert.strictEqual(body.temperature, 0.9, "runtime options outrank the entry");
			assert.strictEqual(body.reasoning_effort, "high", "the picker outranks the entry");
			assert.strictEqual(body.max_tokens, 3333, "the entry's max_tokens outranks the global setting's");
		});

		test("_force'd parameters outrank runtime options and the picker on the wire", async () => {
			const provider = makeProvider(TEST_BASE_URL, "test-key", undefined, {
				getEntryModelParameters: () => ({
					"test-model": { temperature: 0.2, reasoning_effort: "low", max_tokens: 9999, _force: true },
				}),
			});
			const body = await withConfig({ "models.parameters": { "test-model": { seed: 7, _force: ["seed"] } } }, () =>
				captureRequestBody(
					provider,
					modelInfo,
					{
						toolMode: vscode.LanguageModelChatToolMode.Auto,
						modelOptions: { temperature: 0.9, seed: 42, max_tokens: 1234 },
						modelConfiguration: { reasoningEffort: "high" },
					},
					{ group: labeledGroup("team-a") }
				)
			);
			assert.strictEqual(body.temperature, 0.2, "the forced entry value beats the runtime option");
			assert.strictEqual(body.reasoning_effort, "low", "the forced entry value beats the picker");
			assert.strictEqual(body.seed, 7, "the forced global value beats the runtime option");
			// 9999 exceeds this model's request default: a forced max_tokens is user-set, so the default never touches it.
			assert.strictEqual(body.max_tokens, 9999, "a forced max_tokens beats the runtime option, uncapped");
			assert.strictEqual(body._force, undefined, "the directive key itself never reaches the wire");
		});

		test("underscore-prefixed entry parameter keys are never forwarded", async () => {
			const provider = makeProvider(TEST_BASE_URL, "test-key", undefined, {
				getEntryModelParameters: () => ({ "test-model": { _internal: true, top_p: 0.5 } }),
			});
			const body = await withConfig({ "models.parameters": {} }, () =>
				captureRequestBody(
					provider,
					modelInfo,
					{ toolMode: vscode.LanguageModelChatToolMode.Auto },
					{ group: labeledGroup("team-a") }
				)
			);
			assert.strictEqual(body.top_p, 0.5);
			assert.strictEqual(body._internal, undefined);
		});

		test("provider-owned keys in an entry record never reach the body; ordinary keys still do", async () => {
			// The pass-through invariant test drives modelOptions; this drives the same hostile keys through the entry
			// record.
			const provider = makeProvider(TEST_BASE_URL, "test-key", undefined, {
				getEntryModelParameters: () => ({
					"test-model": {
						model: "attacker-model",
						messages: [{ role: "system", content: "pwned" }],
						stream: false,
						stream_options: { include_usage: false },
						tools: [{ type: "function", function: { name: "smuggled" } }],
						tool_choice: "none",
						temperature: 0.4,
					},
				}),
			});
			const body = await withConfig({ "models.parameters": {} }, () =>
				captureRequestBody(
					provider,
					modelInfo,
					{ toolMode: vscode.LanguageModelChatToolMode.Auto },
					{ group: labeledGroup("team-a") }
				)
			);
			assert.strictEqual(body.model, "test-model");
			assert.strictEqual(body.stream, true);
			assert.deepStrictEqual(body.stream_options, { include_usage: true });
			assert.ok(Array.isArray(body.messages));
			assert.notDeepEqual(body.messages, [{ role: "system", content: "pwned" }]);
			assert.strictEqual(body.tools, undefined, "a toolless request must not gain tools from config");
			assert.strictEqual(body.tool_choice, undefined);
			assert.strictEqual(body.temperature, 0.4, "ordinary keys in the same record still pass through");
		});

		test("a model served by an unlabeled group never consults entry parameters", async () => {
			let asked = 0;
			const provider = makeProvider(TEST_BASE_URL, "test-key", undefined, {
				getEntryModelParameters: () => {
					asked += 1;
					return { "test-model": { temperature: 0.1 } };
				},
			});
			const unlabeled: GroupServer = { baseUrl: normalizeBaseUrl(TEST_BASE_URL), apiKey: fixedHeaderValue("test-key") };
			const body = await withConfig({ "models.parameters": { "test-model": { temperature: 0.8 } } }, () =>
				captureRequestBody(
					provider,
					modelInfo,
					{ toolMode: vscode.LanguageModelChatToolMode.Auto },
					{ group: unlabeled }
				)
			);
			assert.strictEqual(body.temperature, 0.8, "only the global setting applies");
			assert.strictEqual(asked, 0, "the resolver is never called without a label");
		});
	});

	suite("request body construction", () => {
		test("filters underscore-prefixed internal keys from modelOptions", async () => {
			const body = await captureRequestBody(createConfiguredProvider(), modelInfo, {
				toolMode: vscode.LanguageModelChatToolMode.Auto,
				modelOptions: {
					temperature: 0.5,
					seed: 42,
					_capturingTokenCorrelationId: "some-internal-id",
					_otherInternalField: true,
				},
			});
			assert.equal(body.temperature, 0.5);
			assert.equal(body.seed, 42);
			assert.equal(body._capturingTokenCorrelationId, undefined);
			assert.equal(body._otherInternalField, undefined);
		});

		test("forwards valid modelOptions like response_format and reasoning_effort", async () => {
			const body = await captureRequestBody(createConfiguredProvider(), modelInfo, {
				toolMode: vscode.LanguageModelChatToolMode.Auto,
				modelOptions: { response_format: { type: "json_object" }, reasoning_effort: "high", top_k: 50 },
			});
			assert.deepEqual(body.response_format, { type: "json_object" });
			assert.equal(body.reasoning_effort, "high");
			assert.equal(body.top_k, 50);
		});

		test("forwards unknown exotic keys through the transport untouched", async () => {
			const exotic = { nested: [1, "two", { three: null }], π: 0.1234567890123 };
			const body = await captureRequestBody(createConfiguredProvider(), modelInfo, {
				toolMode: vscode.LanguageModelChatToolMode.Auto,
				modelOptions: { "weird-key.π": exotic, guided_json: { type: "object" } },
			});
			assert.deepStrictEqual(body["weird-key.π"], exotic);
			assert.deepStrictEqual(body.guided_json, { type: "object" });
		});

		test("does not overwrite provider-owned fields from modelOptions", async () => {
			const body = await captureRequestBody(createConfiguredProvider(), modelInfo, {
				toolMode: vscode.LanguageModelChatToolMode.Auto,
				modelOptions: { model: "attacker-model", messages: [{ role: "system", content: "pwned" }], stream: false },
			});
			assert.equal(body.model, "test-model");
			assert.equal(body.stream, true);
			assert.ok(Array.isArray(body.messages));
			assert.notDeepEqual(body.messages, [{ role: "system", content: "pwned" }]);
		});

		test("includes stream_options with include_usage by default", async () => {
			const body = await captureRequestBody(createConfiguredProvider(), modelInfo, {
				toolMode: vscode.LanguageModelChatToolMode.Auto,
			});
			assert.deepEqual(body.stream_options, { include_usage: true });
		});

		test("includes a declared entry's custom headers on chat requests", async () => {
			// Custom headers live on the server entry (there is no global headers setting), resolved through the
			// injected per-entry seam.
			const provider = makeProvider(TEST_BASE_URL, "test-key", undefined, {
				getEntryHeaders: (label, headerBaseUrl) =>
					label === "Default" && headerBaseUrl === TEST_BASE_URL
						? {
								"x-litellm-api-key": fixedHeaderValue("proxy-key"),
								"x-routing-env": fixedHeaderValue("prod"),
								"Content-Type": fixedHeaderValue("text/plain"),
								"User-Agent": fixedHeaderValue("spoofed-agent"),
							}
						: undefined,
			});
			const { headers } = await withConfig({ "models.parameters": {} }, () =>
				captureRequest(provider, modelInfo, {
					toolMode: vscode.LanguageModelChatToolMode.Auto,
				})
			);
			assert.equal(headers["x-litellm-api-key"], "proxy-key");
			assert.equal(headers["x-routing-env"], "prod");
			assert.equal(headers["content-type"], "application/json");
			assert.equal(headers["user-agent"], "GitHubCopilotChat/test VSCode/test");
			assert.equal(headers.authorization, "Bearer test-key");
			assert.equal(headers["x-api-key"], "test-key");
		});

		test("no parameters are injected when the user configures none", async () => {
			const body = await withConfig({ "models.parameters": {} }, () =>
				captureRequestBody(createConfiguredProvider(), modelInfo, {
					toolMode: vscode.LanguageModelChatToolMode.Auto,
				})
			);
			assert.strictEqual(body.temperature, undefined, "No temperature may be injected");
			const allowed = new Set(["model", "messages", "stream", "stream_options", "max_tokens", "tools", "tool_choice"]);
			for (const key of Object.keys(body)) {
				assert.ok(allowed.has(key), `Unexpected injected request field: ${key}`);
			}
		});

		test("underscore-prefixed keys in models.parameters are not forwarded", async () => {
			const body = await withConfig(
				{ "models.parameters": { "test-model": { _replaceDefaults: true, top_p: 0.9 } } },
				() =>
					captureRequestBody(createConfiguredProvider(), modelInfo, {
						toolMode: vscode.LanguageModelChatToolMode.Auto,
					})
			);
			assert.strictEqual(body.top_p, 0.9);
			assert.strictEqual(body._replaceDefaults, undefined, "Retired extension metadata must not reach the server");
			assert.strictEqual(body.temperature, undefined);
		});

		test("a keyword listed in chat.additionalToolSchemaKeywords survives into the wire tool schemas", async () => {
			const tools = [
				{
					name: "lookup",
					description: "a tool",
					inputSchema: {
						type: "object",
						properties: { key: { type: "string" } },
						propertyNames: { pattern: "^[a-z]+$" },
					},
				},
			];
			const opts = {
				toolMode: vscode.LanguageModelChatToolMode.Auto,
				tools,
			} as unknown as vscode.ProvideLanguageModelChatResponseOptions;
			const parametersOf = (body: Record<string, unknown>) =>
				(body.tools as readonly { function: { parameters: Record<string, unknown> } }[])[0]?.function.parameters;

			const defaultBody = await withConfig({}, () =>
				captureRequestBody(makeProvider(TEST_BASE_URL), servedModel, opts)
			);
			const defaultParameters = parametersOf(defaultBody);
			assert.ok(defaultParameters, "the tool must ride the request");
			assert.ok(
				!("propertyNames" in defaultParameters),
				"propertyNames is outside the built-in allowlist and must be pruned at the default"
			);

			const extendedBody = await withConfig({ "chat.additionalToolSchemaKeywords": ["propertyNames"] }, () =>
				captureRequestBody(makeProvider(TEST_BASE_URL), servedModel, opts)
			);
			const extendedParameters = parametersOf(extendedBody);
			assert.ok(extendedParameters, "the tool must ride the request");
			assert.deepStrictEqual(
				extendedParameters.propertyNames,
				{ pattern: "^[a-z]+$" },
				"a configured extra keyword must reach LiteLLM unchanged"
			);
		});

		test("the chat request's root follows the declared entry's apiVersion", async () => {
			// The version re-roots the real request, not just the log line.
			const cases = [
				{ version: undefined, path: "/v1/chat/completions", reason: "no override keeps the auto-appended /v1" },
				{ version: "v2", path: "/v2/chat/completions", reason: "a version replaces /v1" },
				{ version: "", path: "/chat/completions", reason: "the empty version appends nothing: the bare base URL" },
			];
			for (const { version, path, reason } of cases) {
				let chatUrl = "";
				const provider = makeProvider(TEST_BASE_URL, "test-key", undefined, {
					getEntryApiVersion: (label, versionBaseUrl) =>
						label === "Default" && versionBaseUrl === TEST_BASE_URL ? version : undefined,
				});
				// Discovery re-roots under the same version, so the serve that puts the group in the window answers there.
				const root = version === undefined ? "/v1" : version === "" ? "" : `/${version}`;
				mswServer.use(
					http.get(`${TEST_BASE_URL}${root}/model/info`, () => HttpResponse.json(DEFAULT_DISCOVERY_PAYLOAD)),
					http.get(`${TEST_BASE_URL}${root}/models`, () => HttpResponse.json(DEFAULT_DISCOVERY_PAYLOAD)),
					http.post(`${TEST_BASE_URL}${path}`, ({ request }) => {
						chatUrl = request.url;
						return sseResponse("data: [DONE]\n\n");
					})
				);
				await provider.provideLanguageModelChatInformation(
					{ silent: true },
					new vscode.CancellationTokenSource().token
				);
				await provider.provideLanguageModelChatResponse(
					servedModel,
					[userMessage("test")],
					{ toolMode: vscode.LanguageModelChatToolMode.Auto } as vscode.ProvideLanguageModelChatResponseOptions,
					{ report: () => {} },
					new vscode.CancellationTokenSource().token
				);
				assert.equal(chatUrl, `${TEST_BASE_URL}${path}`, reason);
			}
		});
	});

	suite("session id", () => {
		// The ids the agreed format spells: a readable prefix and twelve hex characters, so a session id in the proxy's
		// UI says what kind of session it is.
		const CHAT_SESSION_ID = /^vscode-chat-[0-9a-f]{12}$/;
		const FOLDER_SESSION_ID = /^vscode-folder-[0-9a-f]{12}$/;
		const FOLDER = "/home/dev/litellm-workspace-fixture";

		/** The session id one chat request carried under the given mode, or undefined when none rode along. */
		async function sessionIdUnder(
			mode: string,
			messages: vscode.LanguageModelChatRequestMessage[] = [userMessage("test")]
		): Promise<string | undefined> {
			const { headers } = await withConfig({ "chat.sessionId": mode }, () =>
				captureRequest(
					createConfiguredProvider(),
					modelInfo,
					{ toolMode: vscode.LanguageModelChatToolMode.Auto },
					{ messages }
				)
			);
			return headers["x-litellm-session-id"];
		}

		test("the chat request carries the chat's own session id by default: the resolver's answer for this window and question", async () => {
			const { headers } = await withConfig({}, () =>
				captureRequest(
					createConfiguredProvider(),
					modelInfo,
					{ toolMode: vscode.LanguageModelChatToolMode.Auto },
					{ messages: [userMessage("what does this repo do?")] }
				)
			);
			const sessionId = headers["x-litellm-session-id"];
			assert.ok(sessionId !== undefined, "the session id header must ride the chat request");
			assert.match(sessionId, CHAT_SESSION_ID);
			// The same rule, fed the host's window id and the reduced conversation by hand: pins that the transport
			// hands the resolver exactly what the host and the conversation reduction produce.
			assert.strictEqual(
				sessionId,
				resolveSessionIdHeader({
					mode: "on",
					context: { windowSessionId: vscode.env.sessionId },
					messages: [{ role: "user", text: "what does this repo do?", data: [] }],
				})
			);
		});

		test("folder rides the request as the resolver's hash of the host's open folder", async () => {
			const sessionId = await withWorkspaceFolder(FOLDER, () => sessionIdUnder("folder"));
			assert.ok(sessionId !== undefined, "the session id header must ride the chat request");
			assert.match(sessionId, FOLDER_SESSION_ID);
			assert.strictEqual(
				sessionId,
				resolveSessionIdHeader({
					mode: "folder",
					context: { windowSessionId: vscode.env.sessionId, folderPath: vscode.Uri.file(FOLDER).fsPath },
				})
			);
		});

		test("a window with no folder open has no folder to group by, so no session id rides along", async () => {
			// The test window opens no folder, which is the shape the rule was written for: there is nothing to group
			// by, and falling back to the window id would silently mean something else than the user asked for.
			assert.strictEqual(await sessionIdUnder("folder"), undefined);
		});

		test("window rides the request as the resolver's hash of the host's window id", async () => {
			assert.strictEqual(
				await sessionIdUnder("window"),
				resolveSessionIdHeader({ mode: "window", context: { windowSessionId: vscode.env.sessionId } })
			);
		});

		test("off sends no session id, so the request goes out as it did before the setting existed", async () => {
			assert.strictEqual(await sessionIdUnder("off"), undefined);
		});

		test("the discovery request carries no session id: the id rides the chat request, never the client", async () => {
			// The client cache keys on the client's own headers, so a session id among them would rebuild the client on
			// every new chat, and the discovery requests would carry a session id the proxy would group as a model call.
			let seen: string | null | undefined;
			mswServer.use(
				http.get(MODEL_INFO_URL, ({ request }) => {
					seen = request.headers.get("x-litellm-session-id");
					return HttpResponse.json(DEFAULT_DISCOVERY_PAYLOAD);
				})
			);
			await createConfiguredProvider().provideLanguageModelChatInformation(
				{ silent: true } as { silent: boolean },
				new vscode.CancellationTokenSource().token
			);
			assert.strictEqual(seen, null);
		});

		test("a credential in the session id's header keeps it: the id yields to the gateway key that owns the name", async () => {
			// docs/servers.md: extension-managed auth headers win every conflict, and the session id ranks below them
			// too, so a gateway that reads its key from this header keeps working with the setting on.
			const provider = makeProvider(TEST_BASE_URL, "test-key", undefined, {
				resolveEntryCredentials: async () => ({
					kind: "resolved",
					credentials: {
						apiKey: "",
						virtualKey: { header: "X-LiteLLM-Session-Id", value: fixedHeaderValue("gateway-key") },
					},
				}),
			});
			// The overlay makes the group the entry's own, so the request carries the served model object, the way
			// the host hands it back.
			const { headers } = await captureRequest(
				provider,
				modelInfo,
				{ toolMode: vscode.LanguageModelChatToolMode.Auto },
				{ useDiscoveredModel: true }
			);
			assert.strictEqual(headers["x-litellm-session-id"], "gateway-key");
		});

		test("a custom header named like the session id keeps it: the entry's fixed value rides, not the chat's", async () => {
			const provider = makeProvider(TEST_BASE_URL, "test-key", undefined, {
				getEntryHeaders: () => ({ "x-litellm-session-id": fixedHeaderValue("entry-session") }),
			});
			const { headers } = await captureRequest(provider, modelInfo, {
				toolMode: vscode.LanguageModelChatToolMode.Auto,
			});
			assert.strictEqual(headers["x-litellm-session-id"], "entry-session");
		});
	});

	suite("model picker configuration", () => {
		test("the picker's reasoning effort choice lands as reasoning_effort", async () => {
			const body = await captureRequestBody(createConfiguredProvider(), modelInfo, {
				toolMode: vscode.LanguageModelChatToolMode.Auto,
				modelConfiguration: { reasoningEffort: "high" },
			});
			assert.strictEqual(body.reasoning_effort, "high");
		});

		test("an unset picker sends no reasoning_effort key", async () => {
			// Unset arrives as the resolved schema default ("default", the provider-default sentinel); a host without
			// the schema sends no modelConfiguration at all.
			const sentinel = await captureRequestBody(createConfiguredProvider(), modelInfo, {
				toolMode: vscode.LanguageModelChatToolMode.Auto,
				modelConfiguration: { reasoningEffort: "default" },
			});
			assert.ok(!("reasoning_effort" in sentinel), "picking Provider default (or never picking) sends nothing");

			const absent = await captureRequestBody(createConfiguredProvider(), modelInfo, {
				toolMode: vscode.LanguageModelChatToolMode.Auto,
			});
			assert.ok(!("reasoning_effort" in absent));
		});

		test("runtime modelOptions.reasoning_effort outranks the picker choice", async () => {
			const body = await captureRequestBody(createConfiguredProvider(), modelInfo, {
				toolMode: vscode.LanguageModelChatToolMode.Auto,
				modelOptions: { reasoning_effort: "low" },
				modelConfiguration: { reasoningEffort: "high" },
			});
			assert.strictEqual(body.reasoning_effort, "low");
		});

		test("the picker choice outranks configured models.parameters", async () => {
			const body = await withConfig({ "models.parameters": { "test-model": { reasoning_effort: "low" } } }, () =>
				captureRequestBody(createConfiguredProvider(), modelInfo, {
					toolMode: vscode.LanguageModelChatToolMode.Auto,
					modelConfiguration: { reasoningEffort: "high" },
				})
			);
			assert.strictEqual(body.reasoning_effort, "high");
		});

		// The reporter's backend (#753) reads a numeric effort from the chat template and rejects reasoning_effort.
		const MAPPED_EFFORT = {
			"models.parameters": {
				"test-model": {
					_picker: {
						reasoningEffort: { high: { chat_template_kwargs: { reasoning_effort: 75 } } },
						Thinking: { off: { chat_template_kwargs: { enable_thinking: false } } },
					},
				},
			},
		};

		test("a _picker mapping replaces what a Thinking Effort level sends (#753)", async () => {
			const body = await withConfig(MAPPED_EFFORT, () =>
				captureRequestBody(createConfiguredProvider(), modelInfo, {
					toolMode: vscode.LanguageModelChatToolMode.Auto,
					modelConfiguration: { reasoningEffort: "high" },
				})
			);
			assert.deepStrictEqual(body.chat_template_kwargs, { reasoning_effort: 75 });
			assert.ok(!("reasoning_effort" in body), "the mapped level sends only what the record names");
			assert.ok(!("_picker" in body), "the directive itself never reaches the wire");
		});

		test("a level the mapping does not name goes out verbatim", async () => {
			const body = await withConfig(MAPPED_EFFORT, () =>
				captureRequestBody(createConfiguredProvider(), modelInfo, {
					toolMode: vscode.LanguageModelChatToolMode.Auto,
					modelConfiguration: { reasoningEffort: "medium" },
				})
			);
			assert.strictEqual(body.reasoning_effort, "medium");
			assert.ok(!("chat_template_kwargs" in body));
		});

		test("a menu VS Code's picker cannot show never sends, even when a pick for it arrives", async () => {
			// The served schema is what the decorator builds from the same record: only the Thinking Effort menu.
			const menus = resolveModelParameters({
				rawModelId: "test-model",
				globalParameters: MAPPED_EFFORT["models.parameters"],
			}).picker;
			const info = makeModelInfo({
				configurationSchema: expectDefined(pickerSchema(DEFAULT_REASONING_EFFORT_LEVELS, menus, "chat", {})),
			});
			assert.deepStrictEqual(Object.keys(info.configurationSchema?.properties ?? {}), ["reasoningEffort"]);
			const body = await withConfig(MAPPED_EFFORT, () =>
				captureRequestBody(createConfiguredProvider(), info, {
					toolMode: vscode.LanguageModelChatToolMode.Auto,
					modelConfiguration: { reasoningEffort: "default", Thinking: "off" },
				})
			);
			assert.ok(!("chat_template_kwargs" in body));
			assert.ok(!("reasoning_effort" in body));
		});

		test("a pick for a menu the served schema does not offer is stale and sends nothing", async () => {
			// The host merges saved picks without checking them against the current schema, so a level picked while the
			// model still advertised reasoning keeps arriving after the control is gone.
			const demoted = makeModelInfo();
			const body = await withConfig(MAPPED_EFFORT, () =>
				captureRequestBody(createConfiguredProvider(), demoted, {
					toolMode: vscode.LanguageModelChatToolMode.Auto,
					modelConfiguration: { reasoningEffort: "high", Thinking: "off" },
				})
			);
			assert.ok(!("reasoning_effort" in body));
			assert.ok(!("chat_template_kwargs" in body));
		});

		test("a mapped choice's max_tokens is the output cap, between runtime options and the records", async () => {
			const config = {
				"models.parameters": {
					"test-model": { max_tokens: 1000, _picker: { reasoningEffort: { high: { max_tokens: 777 } } } },
				},
			};
			const picked = await withConfig(config, () =>
				captureRequestBody(createConfiguredProvider(), modelInfo, {
					toolMode: vscode.LanguageModelChatToolMode.Auto,
					modelConfiguration: { reasoningEffort: "high" },
				})
			);
			assert.strictEqual(picked.max_tokens, 777, "the choice beats the record's max_tokens");
			const runtime = await withConfig(config, () =>
				captureRequestBody(createConfiguredProvider(), modelInfo, {
					toolMode: vscode.LanguageModelChatToolMode.Auto,
					modelOptions: { max_tokens: 555 },
					modelConfiguration: { reasoningEffort: "high" },
				})
			);
			assert.strictEqual(runtime.max_tokens, 555, "a runtime option beats the choice");
		});

		test("a mapped pick sits at the picker's precedence: under runtime options and forced fields, over records", async () => {
			const config = {
				"models.parameters": {
					"test-model": {
						temperature: 0.2,
						top_p: 0.5,
						seed: 1,
						_force: ["temperature"],
						_picker: { reasoningEffort: { high: { temperature: 0.9, top_p: 0.9, seed: 9 } } },
					},
				},
			};
			const body = await withConfig(config, () =>
				captureRequestBody(createConfiguredProvider(), modelInfo, {
					toolMode: vscode.LanguageModelChatToolMode.Auto,
					modelOptions: { top_p: 0.7 },
					modelConfiguration: { reasoningEffort: "high" },
				})
			);
			assert.strictEqual(body.temperature, 0.2, "a forced field beats the mapped pick");
			assert.strictEqual(body.top_p, 0.7, "a runtime option beats the mapped pick");
			assert.strictEqual(body.seed, 9, "the mapped pick beats a plain record field");
		});

		test("an unknown picker string is a user-set level (open vocabulary) and outranks the config", async () => {
			const configured = await withConfig(
				{ "models.parameters": { "test-model": { reasoning_effort: "medium" } } },
				() =>
					captureRequestBody(createConfiguredProvider(), modelInfo, {
						toolMode: vscode.LanguageModelChatToolMode.Auto,
						modelConfiguration: { reasoningEffort: "extreme" },
					})
			);
			assert.strictEqual(configured.reasoning_effort, "extreme", "a stored string counts as user-set and goes as-is");
		});

		test("a non-string picker value drops and leaves lower-precedence sources intact", async () => {
			const configured = await withConfig(
				{ "models.parameters": { "test-model": { reasoning_effort: "medium" } } },
				() =>
					captureRequestBody(createConfiguredProvider(), modelInfo, {
						toolMode: vscode.LanguageModelChatToolMode.Auto,
						modelConfiguration: { reasoningEffort: 42 },
					})
			);
			assert.strictEqual(configured.reasoning_effort, "medium", "the invalid choice must not shadow the config");

			const bare = await captureRequestBody(createConfiguredProvider(), modelInfo, {
				toolMode: vscode.LanguageModelChatToolMode.Auto,
				modelConfiguration: { reasoningEffort: 42 },
			});
			assert.ok(!("reasoning_effort" in bare), "an invalid choice with no other source sends nothing");
		});

		test("modelConfiguration properties outside the declared schema never reach the body", async () => {
			const body = await captureRequestBody(createConfiguredProvider(), modelInfo, {
				toolMode: vscode.LanguageModelChatToolMode.Auto,
				modelConfiguration: { reasoningEffort: "low", verbosity: "high", temperature: 0.9 },
			});
			assert.strictEqual(body.reasoning_effort, "low");
			assert.ok(!("verbosity" in body), "only schema-declared properties are mapped, never a blind spread");
			assert.ok(!("temperature" in body));
		});
	});

	suite("message conversion capability gates", () => {
		// Pins the chatClient wiring, not the conversion itself (shared/messages tests own that): deleting either gate
		// from the convertMessages call site must fail here.
		const imageMessage = (): vscode.LanguageModelChatRequestMessage => ({
			role: vscode.LanguageModelChatMessageRole.User,
			content: [
				new vscode.LanguageModelTextPart("look:"),
				new vscode.LanguageModelDataPart(new Uint8Array([1, 2, 3]), "image/png"),
			],
			name: undefined,
		});
		const audioMessage = (): vscode.LanguageModelChatRequestMessage => ({
			role: vscode.LanguageModelChatMessageRole.User,
			content: [
				new vscode.LanguageModelTextPart("listen:"),
				new vscode.LanguageModelDataPart(new Uint8Array([4, 5, 6]), "audio/wav"),
			],
			name: undefined,
		});

		test("the model's imageInput capability gates image conversion on the wire", async () => {
			const withImageInput = await captureRequestBody(
				createConfiguredProvider(),
				makeModelInfo({ capabilities: { imageInput: true } }),
				{ toolMode: vscode.LanguageModelChatToolMode.Auto },
				{ messages: [imageMessage()] }
			);
			assert.ok(JSON.stringify(withImageInput.messages).includes("image_url"), "a vision model gets the image block");

			const withoutImageInput = await captureRequestBody(
				createConfiguredProvider(),
				makeModelInfo(),
				{ toolMode: vscode.LanguageModelChatToolMode.Auto },
				{ messages: [imageMessage()] }
			);
			assert.ok(
				!JSON.stringify(withoutImageInput.messages).includes("image_url"),
				"a non-vision model must never receive an image block"
			);
		});

		test("the model's audio metadata gates input_audio conversion on the wire", async () => {
			const withAudio = await captureRequestBody(
				createConfiguredProvider(),
				makeModelInfo({
					litellm: {
						rawModelId: "test-model",
						supportsPromptCaching: false,
						defaultMaxTokens: 4096,
						supportsAudioInput: true,
						serverDeclared: { kind: "discovered", values: {}, defaultMaxTokens: 4096 },
					},
				}),
				{ toolMode: vscode.LanguageModelChatToolMode.Auto },
				{ messages: [audioMessage()] }
			);
			assert.ok(
				JSON.stringify(withAudio.messages).includes("input_audio"),
				"an audio model gets the input_audio block"
			);

			const withoutAudio = await captureRequestBody(
				createConfiguredProvider(),
				makeModelInfo(),
				{ toolMode: vscode.LanguageModelChatToolMode.Auto },
				{ messages: [audioMessage()] }
			);
			assert.ok(
				!JSON.stringify(withoutAudio.messages).includes("input_audio"),
				"a non-audio model must never receive an input_audio block"
			);
		});

		test("the model's reasoning replay metadata puts reasoning_content on every replayed assistant message (#551)", async function () {
			const thinkingPartClass: unknown = Reflect.get(vscode, "LanguageModelThinkingPart");
			if (typeof thinkingPartClass !== "function") {
				this.skip();
				return;
			}
			const cls = thinkingPartClass as new (text: string, id?: string, metadata?: unknown) => object;
			// A DeepSeek thinking model's second turn: its first turn's reasoning came back as unsigned thinking parts.
			const history = [
				{
					role: vscode.LanguageModelChatMessageRole.Assistant,
					content: [new cls("plan the lookup"), new vscode.LanguageModelToolCallPart("call-1", "lookup", { q: 1 })],
					name: undefined,
				} as vscode.LanguageModelChatRequestMessage,
				{
					role: vscode.LanguageModelChatMessageRole.User,
					content: [new vscode.LanguageModelToolResultPart("call-1", [new vscode.LanguageModelTextPart("42")])],
					name: undefined,
				} as vscode.LanguageModelChatRequestMessage,
				{
					role: vscode.LanguageModelChatMessageRole.Assistant,
					content: [new vscode.LanguageModelTextPart("Done.")],
					name: undefined,
				} as vscode.LanguageModelChatRequestMessage,
				userMessage("and now?"),
			];
			const replaying = await captureRequestBody(
				createConfiguredProvider(),
				makeModelInfo({
					litellm: {
						rawModelId: "test-model",
						supportsPromptCaching: false,
						defaultMaxTokens: 4096,
						replayReasoningContent: true,
						serverDeclared: { kind: "discovered", values: {}, defaultMaxTokens: 4096 },
					},
				}),
				{ toolMode: vscode.LanguageModelChatToolMode.Auto },
				{ messages: history }
			);
			assert.deepStrictEqual(replaying.messages, [
				{
					role: "assistant",
					tool_calls: [{ id: "call-1", type: "function", function: { name: "lookup", arguments: '{"q":1}' } }],
					reasoning_content: "plan the lookup",
				},
				{ role: "tool", tool_call_id: "call-1", content: "42" },
				{ role: "assistant", content: "Done.", reasoning_content: "" },
				{ role: "user", content: "and now?" },
			]);

			const plain = await captureRequestBody(
				createConfiguredProvider(),
				makeModelInfo(),
				{ toolMode: vscode.LanguageModelChatToolMode.Auto },
				{ messages: history }
			);
			assert.ok(
				!JSON.stringify(plain.messages).includes("reasoning_content"),
				"a model without the capability sends the wire it sent before"
			);
		});
	});

	suite("max_tokens precedence", () => {
		const infoListing = (...modelInfos: Record<string, unknown>[]) => ({
			data: modelInfos.map((modelInfo) => ({
				model_name: "test-model",
				model_info: { supports_function_calling: true, max_input_tokens: 100000, ...modelInfo },
			})),
		});

		const providersListing = (...providers: Record<string, unknown>[]) => ({
			object: "list",
			data: [
				{
					id: "test-model",
					object: "model",
					created: 0,
					owned_by: "test",
					providers: providers.map((provider, i) => ({
						provider: `provider-${i}`,
						status: "active",
						supports_tools: true,
						context_length: 100000,
						...provider,
					})),
				},
			],
		});

		const catalogFilling = (fields: Record<string, number>): CapabilityCatalogLookup => {
			const entry = { kind: "found", id: "openai/test-model", fields } as const;
			return {
				byExactId: (id) => (id === entry.id ? entry : { kind: "not-found" }),
				byRawModelId: (rawId) => (rawId === "test-model" ? entry : { kind: "not-found" }),
			};
		};

		/** Metadata an earlier build minted: no request default stamped, only the provenance word it carried then. */
		const olderMetadata = (maxOutputTokens: number, outputLimitSource: string) =>
			({
				...makeModelInfo({ maxOutputTokens }),
				litellm: {
					rawModelId: "test-model",
					supportsPromptCaching: false,
					outputLimitSource,
					group: groupIdentity(testGroupServer(), groupClientId(testGroupServer())),
				},
			}) as unknown as LiteLLMModelInfo;

		interface MaxTokensCase {
			readonly name: string;
			/** The listing the model registers from; a row without one sends `model` by hand. */
			readonly discovery?: unknown;
			readonly model?: LiteLLMModelInfo;
			readonly config?: Record<string, unknown>;
			readonly modelOptions?: Record<string, unknown>;
			readonly catalog?: CapabilityCatalogLookup;
			/** maxOutputTokens as the host sees it. */
			readonly advertised: number;
			/** max_tokens as the server receives it. */
			readonly wire: number;
		}

		const CASES: readonly MaxTokensCase[] = [
			{
				name: "a server-declared limit",
				discovery: infoListing({ max_output_tokens: 32000 }),
				advertised: 32000,
				wire: 32000,
			},
			{ name: "a floor-filled limit", discovery: infoListing({}), advertised: 16000, wire: 4096 },
			{
				name: "merged deployments, every one declared",
				discovery: infoListing({ max_output_tokens: 32000 }, { max_output_tokens: 24000 }),
				advertised: 24000,
				wire: 24000,
			},
			{
				name: "merged deployments, one undeclared",
				discovery: infoListing({ max_output_tokens: 32000 }, {}),
				advertised: 32000,
				wire: 4096,
			},
			{
				name: "merged deployments, the declared minimum already under the cap",
				discovery: infoListing({ max_output_tokens: 2000 }, {}),
				advertised: 2000,
				wire: 2000,
			},
			{
				name: "an aggregate entry, every provider declared",
				model: makeModelInfo({ id: "test-model:cheapest" }),
				discovery: providersListing({ max_output_tokens: 32000 }, { max_output_tokens: 24000 }),
				advertised: 24000,
				wire: 24000,
			},
			{
				name: "an aggregate entry, one provider undeclared",
				model: makeModelInfo({ id: "test-model:fastest" }),
				discovery: providersListing({ max_output_tokens: 32000 }, {}),
				advertised: 32000,
				wire: 4096,
			},
			{
				name: "a user capability record over a floor fill",
				discovery: infoListing({}),
				config: { "models.capabilities": { "test-model": { max_output_tokens: 32000 } } },
				advertised: 32000,
				wire: 32000,
			},
			{
				name: "a user _fallback fill over a floor fill",
				discovery: infoListing({}),
				config: { "models.capabilities": { "test-model": { _fallback: true, max_output_tokens: 32000 } } },
				advertised: 32000,
				wire: 32000,
			},
			{
				name: "an _openrouter_model directive over a floor fill",
				discovery: infoListing({}),
				config: { "models.capabilities": { "test-model": { _openrouter_model: "openai/test-model" } } },
				catalog: catalogFilling({ max_output_tokens: 24000 }),
				advertised: 24000,
				wire: 4096,
			},
			{
				name: "an OpenRouter catalog fill over a floor fill",
				discovery: infoListing({}),
				catalog: catalogFilling({ max_output_tokens: 24000 }),
				advertised: 24000,
				wire: 4096,
			},
			{
				name: "a runtime option over a configured record and a declared limit",
				discovery: infoListing({ max_output_tokens: 32000 }),
				config: { "models.parameters": { "test-model": { max_tokens: 2222 } } },
				modelOptions: { max_tokens: 1234 },
				advertised: 32000,
				wire: 1234,
			},
			{
				name: "a configured record over a declared limit",
				discovery: infoListing({ max_output_tokens: 32000 }),
				config: { "models.parameters": { "test-model": { max_tokens: 2222 } } },
				advertised: 32000,
				wire: 2222,
			},
			{
				name: "older metadata, a guessed limit above the cap",
				model: olderMetadata(8000, "defaults"),
				advertised: 8000,
				wire: 4096,
			},
			{
				name: "older metadata, a guessed limit under the cap",
				model: olderMetadata(2000, "defaults"),
				advertised: 2000,
				wire: 2000,
			},
			{
				name: "older metadata, a server-declared limit",
				model: olderMetadata(8000, "provider"),
				advertised: 8000,
				wire: 8000,
			},
			{ name: "older metadata, a user-set limit", model: olderMetadata(8000, "user"), advertised: 8000, wire: 8000 },
			{ name: "older metadata, an unknown word", model: olderMetadata(8000, "forged"), advertised: 8000, wire: 4096 },
		];

		test("the advertised output limit and the wire max_tokens, per limit source", async () => {
			for (const row of CASES) {
				const catalog = row.catalog;
				const provider =
					catalog === undefined
						? createConfiguredProvider()
						: makeProvider(TEST_BASE_URL, "test-key", undefined, { getCatalogLookup: () => catalog });
				const { body, model } = await withConfig({ "models.parameters": {}, ...row.config }, () =>
					captureRequest(
						provider,
						row.model ?? modelInfo,
						{ toolMode: vscode.LanguageModelChatToolMode.Auto, modelOptions: row.modelOptions },
						row.discovery === undefined ? {} : { discoveryPayload: row.discovery, useDiscoveredModel: true }
					)
				);
				assert.strictEqual(model.maxOutputTokens, row.advertised, `${row.name}: advertised`);
				assert.strictEqual(body.max_tokens, row.wire, `${row.name}: wire`);
			}
		});
	});

	suite("prompt caching", () => {
		const cachingDiscoveryPayload = (supportsPromptCaching: boolean) => ({
			data: [
				{
					model_name: "test-model",
					model_info: {
						id: "test-model",
						supports_function_calling: true,
						supports_prompt_caching: supportsPromptCaching,
						max_input_tokens: 100000,
						max_output_tokens: 8000,
					},
				},
			],
		});

		const chatMessages = [systemMessage("You are helpful."), userMessage("hi")];

		function assistantMessage(text: string): vscode.LanguageModelChatRequestMessage {
			return {
				role: vscode.LanguageModelChatMessageRole.Assistant,
				content: [new vscode.LanguageModelTextPart(text)],
				name: undefined,
			};
		}

		const agentMessages = [
			systemMessage("You are helpful."),
			userMessage("Review the repository."),
			assistantMessage("Starting with the README."),
			userMessage("Now check the tests."),
		];

		const agentTools = [
			{ name: "read_file", description: "Read a file", inputSchema: { type: "object", properties: {} } },
			{ name: "list_dir", description: "List a directory", inputSchema: { type: "object", properties: {} } },
		];

		function systemEntry(body: Record<string, unknown>): unknown {
			const messages = body.messages as Array<{ role: string; content: unknown }>;
			const system = messages.find((m) => m.role === "system");
			assert.ok(system, "Request must contain a system message");
			return system.content;
		}

		function countMarkers(body: Record<string, unknown>): number {
			return JSON.stringify(body).split('"cache_control"').length - 1;
		}

		function cachedBlock(text: string) {
			return [{ type: "text", text, cache_control: { type: "ephemeral" } }];
		}

		test("system message carries cache_control when the model supports caching and the setting is on", async () => {
			const body = await withConfig({ "chat.promptCaching": true }, () =>
				captureRequestBody(
					createConfiguredProvider(),
					modelInfo,
					{ toolMode: vscode.LanguageModelChatToolMode.Auto },
					{ messages: chatMessages, discoveryPayload: cachingDiscoveryPayload(true), useDiscoveredModel: true }
				)
			);
			const content = systemEntry(body);
			assert.ok(Array.isArray(content), "Cached system content must use the array form");
			assert.deepStrictEqual(content, cachedBlock("You are helpful."));
		});

		test("a tools + multi-turn request spends the full four-breakpoint budget", async () => {
			const body = await withConfig({ "chat.promptCaching": true }, () =>
				captureRequestBody(
					createConfiguredProvider(),
					modelInfo,
					{ toolMode: vscode.LanguageModelChatToolMode.Auto, tools: agentTools },
					{ messages: agentMessages, discoveryPayload: cachingDiscoveryPayload(true), useDiscoveredModel: true }
				)
			);

			const tools = body.tools as Array<{ function: { name: string }; cache_control?: unknown }>;
			assert.strictEqual(tools[0]?.cache_control, undefined, "only the last tool is marked");
			assert.deepStrictEqual(tools[1]?.cache_control, { type: "ephemeral" }, "the last tool caches the tools block");

			const messages = body.messages as Array<{ role: string; content: unknown }>;
			assert.deepStrictEqual(messages[0]?.content, cachedBlock("You are helpful."), "system anchor");
			assert.deepStrictEqual(messages[1]?.content, cachedBlock("Review the repository."), "first-user anchor");
			assert.strictEqual(messages[2]?.content, "Starting with the README.", "mid-conversation stays a string");
			assert.deepStrictEqual(messages[3]?.content, cachedBlock("Now check the tests."), "rolling anchor");
			assert.strictEqual(countMarkers(body), 4, "exactly the four-breakpoint budget");
		});

		test("colliding anchors keep the request within budget", async () => {
			const body = await withConfig({ "chat.promptCaching": true }, () =>
				captureRequestBody(
					createConfiguredProvider(),
					modelInfo,
					{ toolMode: vscode.LanguageModelChatToolMode.Auto },
					{ messages: chatMessages, discoveryPayload: cachingDiscoveryPayload(true), useDiscoveredModel: true }
				)
			);
			// "hi" is both the first user message and the last message; one marker.
			const messages = body.messages as Array<{ role: string; content: unknown }>;
			assert.deepStrictEqual(messages[1]?.content, cachedBlock("hi"));
			assert.strictEqual(countMarkers(body), 2, "system plus the deduplicated user anchor");
		});

		test("no cache_control when the model does not advertise prompt caching support", async () => {
			const body = await withConfig({ "chat.promptCaching": true }, () =>
				captureRequestBody(
					createConfiguredProvider(),
					modelInfo,
					{ toolMode: vscode.LanguageModelChatToolMode.Auto, tools: agentTools },
					{ messages: agentMessages, discoveryPayload: cachingDiscoveryPayload(false), useDiscoveredModel: true }
				)
			);
			assert.strictEqual(systemEntry(body), "You are helpful.", "Unsupported models keep plain string content");
			assert.strictEqual(countMarkers(body), 0, "no marker anywhere in the request");
		});

		test("no cache_control when chat.promptCaching is off, even for supporting models", async () => {
			const body = await withConfig({ "chat.promptCaching": false }, () =>
				captureRequestBody(
					createConfiguredProvider(),
					modelInfo,
					{ toolMode: vscode.LanguageModelChatToolMode.Auto, tools: agentTools },
					{ messages: agentMessages, discoveryPayload: cachingDiscoveryPayload(true), useDiscoveredModel: true }
				)
			);
			assert.strictEqual(systemEntry(body), "You are helpful.", "Disabled setting keeps plain string content");
			assert.strictEqual(countMarkers(body), 0, "no marker anywhere in the request");
		});
	});

	suite("request limits", () => {
		/**
		 * Scoped to the test host's base URL so unrelated background HTTP from built-in extensions cannot pollute the
		 * recording.
		 */
		function trackUnexpectedRequests(): string[] {
			const urls: string[] = [];
			mswServer.use(
				http.all(`${TEST_BASE_URL}/*`, ({ request }) => {
					urls.push(request.url);
					return HttpResponse.error();
				})
			);
			return urls;
		}

		test("rejects when the estimated input exceeds the model token limit without sending a request", async () => {
			const provider = makeProvider(TEST_BASE_URL);
			await serveDefaultGroup(provider);
			const requests = trackUnexpectedRequests();
			await assert.rejects(
				provider.provideLanguageModelChatResponse(
					attachGroup(
						makeModelInfo({ maxInputTokens: 10 }),
						groupIdentity(testGroupServer(), groupClientId(testGroupServer()))
					),
					[userMessage("x".repeat(4000))],
					{ toolMode: vscode.LanguageModelChatToolMode.Auto } as vscode.ProvideLanguageModelChatResponseOptions,
					{ report: () => {} },
					new vscode.CancellationTokenSource().token
				),
				/token limit exceeded before send/
			);
			assert.deepStrictEqual(requests, [], "Over-limit requests must be rejected before any network call");
		});

		test("the pre-send estimate prices exactly the message array the request sends", async () => {
			// The sandwich pins the budget to the wire array: at a limit equal to the estimate the request ships and
			// its recorded messages price back to that number; one token lower rejects unsent. Any pass that alters the
			// array between pricing and sending breaks one of the two legs.
			const messages = [userMessage("first message, some words"), userMessage("and a second one")];
			const expected = estimateWireMessagesTokens(convertMessages(messages, { imageInput: false, audioInput: false }));
			const body = await captureRequestBody(
				makeProvider(TEST_BASE_URL),
				makeModelInfo({ maxInputTokens: expected }),
				{ toolMode: vscode.LanguageModelChatToolMode.Auto },
				{ messages }
			);
			assert.strictEqual(
				estimateWireMessagesTokens(body.messages as OpenAIChatMessage[]),
				expected,
				"the sent messages must price back to the pre-send estimate"
			);
			const provider = makeProvider(TEST_BASE_URL);
			await serveDefaultGroup(provider);
			const requests = trackUnexpectedRequests();
			await assert.rejects(
				provider.provideLanguageModelChatResponse(
					attachGroup(
						makeModelInfo({ maxInputTokens: expected - 1 }),
						groupIdentity(testGroupServer(), groupClientId(testGroupServer()))
					),
					messages,
					{ toolMode: vscode.LanguageModelChatToolMode.Auto } as vscode.ProvideLanguageModelChatResponseOptions,
					{ report: () => {} },
					new vscode.CancellationTokenSource().token
				),
				new RegExp(`local estimate ${expected} tokens \\(messages \\+ tools\\), input limit ${expected - 1}`)
			);
			assert.deepStrictEqual(requests, [], "one token under the estimate must reject before any network call");
		});

		test("rejects requests with more than 128 tools without sending a request", async () => {
			const provider = makeProvider(TEST_BASE_URL);
			await serveDefaultGroup(provider);
			const tools = Array.from({ length: 129 }, (_, i) => ({
				name: `tool_${i}`,
				description: "a tool",
				inputSchema: { type: "object", properties: {} },
			}));
			const requests = trackUnexpectedRequests();
			await assert.rejects(
				provider.provideLanguageModelChatResponse(
					servedModel,
					[userMessage("hi")],
					{
						toolMode: vscode.LanguageModelChatToolMode.Auto,
						tools,
					} as unknown as vscode.ProvideLanguageModelChatResponseOptions,
					{ report: () => {} },
					new vscode.CancellationTokenSource().token
				),
				/Too many chat tools are enabled/
			);
			assert.deepStrictEqual(requests, [], "Requests over the tool limit must be rejected before any network call");
		});

		test("a chat.maxToolsPerRequest raised above 128 lets a 129-tool request reach the wire", async () => {
			// The counterpart of the default-cap refusal above: the setting is not a display nicety, it decides what
			// the request path sends.
			const tools = Array.from({ length: 129 }, (_, i) => ({
				name: `tool_${i}`,
				description: "a tool",
				inputSchema: { type: "object", properties: {} },
			}));
			const body = await withConfig({ "chat.maxToolsPerRequest": 129 }, () =>
				captureRequestBody(makeProvider(TEST_BASE_URL), servedModel, {
					toolMode: vscode.LanguageModelChatToolMode.Auto,
					tools,
				} as unknown as vscode.ProvideLanguageModelChatResponseOptions)
			);
			const wireTools = body.tools as readonly { function: { name: string } }[];
			assert.strictEqual(wireTools.length, 129, "all 129 tools must ride the request under the raised cap");
		});
	});

	suite("localized display / English mirror pairs", () => {
		// Every chatClient throw site pairs a localized display message with a full English mirror (localizedError).
		// Under the test host's English fallback the two coincide, so these fail when a mirror drifts or is forgotten.
		function expectMirroredRejection(promise: Promise<unknown>, expected: RegExp): Promise<void> {
			return assert.rejects(promise, (e: unknown) => {
				assert.ok(e instanceof Error, `expected an Error, got ${String(e)}`);
				assert.match(e.message, expected);
				assert.strictEqual(
					(e as Error & { englishMessage?: string }).englishMessage,
					e.message,
					"the English mirror must match the English display"
				);
				return true;
			});
		}

		/** The group every mirrored-message request here routes through; the provider resolves it before send. */
		const MIRROR_SERVER: GroupServer = {
			baseUrl: normalizeBaseUrl(TEST_BASE_URL),
			apiKey: fixedHeaderValue("test-key"),
			label: "Mirror",
		};

		function send(
			client: ChatClient,
			model: LiteLLMModelInfo,
			options: vscode.ProvideLanguageModelChatResponseOptions = {
				toolMode: vscode.LanguageModelChatToolMode.Auto,
			} as vscode.ProvideLanguageModelChatResponseOptions,
			messages: vscode.LanguageModelChatRequestMessage[] = [userMessage("hi")]
		): Promise<void> {
			return client.send({
				metadata: parseModelMetadata(model),
				server: MIRROR_SERVER,
				messages,
				options,
				progress: { report: () => {} },
				token: new vscode.CancellationTokenSource().token,
			});
		}

		test("more tools than the cap rejects with the mirrored tools-cap message", async () => {
			const client = new ChatClient({ userAgent: fixedHeaderValue("test") });
			const model = makeModelInfo();
			const tools = Array.from({ length: 129 }, (_, i) => ({ name: `tool_${i}`, description: "a tool" }));
			await assert.rejects(
				send(client, model, {
					toolMode: vscode.LanguageModelChatToolMode.Auto,
					tools,
				} as unknown as vscode.ProvideLanguageModelChatResponseOptions),
				(e: unknown) => {
					assert.ok(e instanceof Error);
					assert.strictEqual(
						e.message,
						"Too many chat tools are enabled for this request. Disable some in the chat Tools picker, or turn off unused extensions or MCP servers, and try again.\n\nDetails: 129 tools requested; the limit is 128 (request not sent)"
					);
					assert.strictEqual((e as Error & { englishMessage?: string }).englishMessage, e.message);
					return true;
				}
			);
		});

		test("an over-limit prompt rejects with the mirrored token-limit message", async () => {
			const client = new ChatClient({ userAgent: fixedHeaderValue("test") });
			const model = makeModelInfo({ maxInputTokens: 10 });
			await assert.rejects(send(client, model, undefined, [userMessage("x".repeat(4000))]), (e: unknown) => {
				assert.ok(e instanceof Error);
				const paragraphs = e.message.split("\n\n");
				assert.strictEqual(paragraphs.length, 2, e.message);
				const [summary, details] = paragraphs;
				assert.strictEqual(
					summary,
					"This conversation looks too long for the model - trim messages or attachments, or raise the model's " +
						"input limit in settings if it is wrong."
				);
				assert.match(
					details ?? "",
					/^Details: token limit exceeded before send: local estimate \d+ tokens \(messages \+ tools\), input limit 10$/
				);
				assert.strictEqual((e as Error & { englishMessage?: string }).englishMessage, e.message);
				return true;
			});
		});

		test("an empty 200 body rejects with the mirrored no-response-body message", async () => {
			mswServer.use(http.post(CHAT_COMPLETIONS_URL, () => new HttpResponse(null, { status: 200 })));
			const client = new ChatClient({ userAgent: fixedHeaderValue("test") });
			const model = makeModelInfo();
			await expectMirroredRejection(
				send(client, model),
				/^The server accepted the request but sent nothing back\. Try again; if it keeps happening, check any proxy or gateway between VS Code and the LiteLLM server\.\n\nDetails: LiteLLM answered 200 with a missing response body \(http:\/\/litellm\.test\)$/
			);
		});
	});
});
