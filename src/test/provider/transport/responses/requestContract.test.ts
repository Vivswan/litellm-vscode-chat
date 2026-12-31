import * as assert from "node:assert";
import { HttpResponse, http } from "msw/http";
import * as vscode from "vscode";
import { attachGroup, groupClientId } from "../../../../provider/catalog/groupModels";
import {
	DEFAULT_REASONING_EFFORT_LEVELS,
	reasoningEffortSchema,
} from "../../../../provider/catalog/modelConfiguration";
import { groupIdentity } from "../../../../provider/catalog/statusWindow";
import { mswServer, responsesSseTextResponse, TEST_BASE_URL, useMsw } from "../../../mocks/handlers";
import { DEFAULT_DISCOVERY_PAYLOAD, makeModelInfo } from "../../../pureHelpers";
import {
	captureRequest,
	captureRequestBody,
	createConfiguredProvider,
	makeProvider,
	testGroupServer,
	userMessage,
	withConfig,
} from "../../../testUtils";

/**
 * The Responses twin of chat/requestContract.test.ts: what reaches /v1/responses through the provider when a model's
 * endpoint capability names it. The chat suite cannot stand in, since the owned set, the cap's spelling, and the
 * picker's respelling all differ per endpoint.
 */

const chatInfo = makeModelInfo();
/** The fixture stamped the way capabilityOverrides serves a reasoning model whose record names the Responses endpoint. */
const responsesInfo = makeModelInfo({
	litellm: { ...chatInfo.litellm, endpoint: "responses" },
	configurationSchema: reasoningEffortSchema(DEFAULT_REASONING_EFFORT_LEVELS),
});
const options = { toolMode: vscode.LanguageModelChatToolMode.Auto };

/** The captured body of one Responses-routed request under `config`, the parameters record empty unless given. */
function responsesBody(
	opts: unknown = options,
	config: Record<string, unknown> = {}
): Promise<Record<string, unknown>> {
	return withConfig({ "models.parameters": {}, ...config }, () =>
		captureRequestBody(createConfiguredProvider(), responsesInfo, opts, { endpoint: "responses" })
	);
}

suite("provider/transport/responses request contract", () => {
	useMsw();

	test("the body is exactly the Responses owned fields plus the user's keys: nothing else is injected", async () => {
		const bare = await responsesBody();
		assert.deepStrictEqual(Object.keys(bare).sort(), [
			"include",
			"input",
			"max_output_tokens",
			"model",
			"store",
			"stream",
		]);
		assert.strictEqual(bare.model, "test-model");
		assert.deepStrictEqual(bare.input, [{ role: "user", content: "test" }]);
		assert.strictEqual(bare.stream, true);
		assert.strictEqual(bare.store, false);
		assert.deepStrictEqual(bare.include, ["reasoning.encrypted_content"]);
		assert.strictEqual(bare.max_output_tokens, 4096, "the fixture's default cap, under the Responses name");

		const configured = await responsesBody(options, {
			"models.parameters": { "test-model": { temperature: 0.4, seed: 7 } },
		});
		assert.strictEqual(configured.temperature, 0.4);
		assert.strictEqual(configured.seed, 7);
		assert.strictEqual(Object.keys(configured).length, 8, "the user's two keys and nothing more join the owned six");
	});

	test("the request's root follows the declared entry's apiVersion, under /responses", async () => {
		const cases = [
			{ version: undefined, root: "/v1", reason: "no override keeps the auto-appended /v1" },
			{ version: "v2", root: "/v2", reason: "a version replaces /v1" },
			{ version: "", root: "", reason: "the empty version appends nothing: the bare base URL" },
		];
		const served = attachGroup(responsesInfo, groupIdentity(testGroupServer(), groupClientId(testGroupServer())));
		for (const { version, root, reason } of cases) {
			let requestUrl = "";
			const provider = makeProvider(TEST_BASE_URL, "test-key", undefined, {
				getEntryApiVersion: (label, versionBaseUrl) =>
					label === "Default" && versionBaseUrl === TEST_BASE_URL ? version : undefined,
			});
			// Discovery re-roots under the same version, so the serve that puts the group in the window answers there.
			mswServer.use(
				http.get(`${TEST_BASE_URL}${root}/model/info`, () => HttpResponse.json(DEFAULT_DISCOVERY_PAYLOAD)),
				http.get(`${TEST_BASE_URL}${root}/models`, () => HttpResponse.json(DEFAULT_DISCOVERY_PAYLOAD)),
				http.post(`${TEST_BASE_URL}${root}/responses`, ({ request }) => {
					requestUrl = request.url;
					return responsesSseTextResponse("ok");
				})
			);
			await provider.provideLanguageModelChatInformation({ silent: true }, new vscode.CancellationTokenSource().token);
			await provider.provideLanguageModelChatResponse(
				served,
				[userMessage("test")],
				options as vscode.ProvideLanguageModelChatResponseOptions,
				{ report: () => {} },
				new vscode.CancellationTokenSource().token
			);
			assert.strictEqual(requestUrl, `${TEST_BASE_URL}${root}/responses`, reason);
		}
	});

	test("a models.capabilities record naming the endpoint routes the request to /responses", async () => {
		const { body, model } = await withConfig(
			{ "models.parameters": {}, "models.capabilities": { "test-model": { endpoint: "responses" } } },
			() =>
				captureRequest(createConfiguredProvider(), chatInfo, options, {
					endpoint: "responses",
					useDiscoveredModel: true,
				})
		);
		assert.strictEqual(model.litellm?.endpoint, "responses", "the served model carries the resolved capability");
		assert.ok(Array.isArray(body.input), "the Responses body reached /responses");
	});

	test("max_tokens from a parameters record arrives as max_output_tokens, never under the chat name", async () => {
		const body = await responsesBody(options, { "models.parameters": { "test-model": { max_tokens: 2222 } } });
		assert.strictEqual(body.max_output_tokens, 2222);
		assert.ok(!("max_tokens" in body));
	});

	test("the picker's reasoning effort arrives as reasoning.effort with a summary asked for", async () => {
		const body = await responsesBody({ ...options, modelConfiguration: { reasoningEffort: "high" } });
		assert.deepStrictEqual(body.reasoning, { effort: "high", summary: "auto" });
		assert.ok(!("reasoning_effort" in body), "the picker's chat spelling never reaches the Responses wire");
	});

	test("a _picker mapping goes out as written on Responses too: no respelling, no reasoning object (#753)", async () => {
		const body = await responsesBody(
			{ ...options, modelConfiguration: { reasoningEffort: "high" } },
			{
				"models.parameters": {
					"test-model": { _picker: { reasoningEffort: { high: { chat_template_kwargs: { reasoning_effort: 75 } } } } },
				},
			}
		);
		assert.deepStrictEqual(body.chat_template_kwargs, { reasoning_effort: 75 });
		assert.ok(!("reasoning" in body), "a mapped level is not respelled; the user wrote the whole object");
		assert.ok(!("reasoning_effort" in body));
	});

	test("a mapped choice's max_tokens goes out as max_output_tokens, like a record's", async () => {
		const body = await responsesBody(
			{ ...options, modelConfiguration: { reasoningEffort: "high" } },
			{ "models.parameters": { "test-model": { _picker: { reasoningEffort: { high: { max_tokens: 777 } } } } } }
		);
		assert.strictEqual(body.max_output_tokens, 777);
		assert.ok(!("max_tokens" in body));
	});

	test("a user record's reasoning object passes through unchanged", async () => {
		const reasoning = { effort: "low", summary: "detailed" };
		const body = await responsesBody(options, { "models.parameters": { "test-model": { reasoning } } });
		assert.deepStrictEqual(body.reasoning, reasoning);
	});
});
