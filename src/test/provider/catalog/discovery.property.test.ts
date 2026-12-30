import * as assert from "node:assert";
import * as fc from "fast-check";
import { HttpResponse, http } from "msw/http";
import {
	fetchModels,
	mapModelInfoEntry,
	mergeModelDeployments,
	parseModelInfoItem,
} from "../../../provider/catalog/discovery";
import { deriveTokenConstraints } from "../../../provider/catalog/modelCatalog";
import { buildModelInfos } from "../../../provider/catalog/registration";
import type { LiteLLMProvider, ModelInfoFields, TokenConstraints } from "../../../provider/catalog/schemas";
import { supportsTools } from "../../../provider/catalog/schemas";
import { isHostCancellation } from "../../../provider/transport/cancellation";
import { createServerClient } from "../../../provider/transport/clients";
import { nodeHttpFetch } from "../../../provider/transport/nodeHttpFetch";
import { FLOOR_CONTEXT_LENGTH } from "../../../shared/config/capabilityResolution";
import { fixedHeaderValue } from "../../../shared/util/headers";
import { resolveFuzzSeed } from "../../fuzzStream";
import { emptyErrorResponse, MODEL_INFO_URL, MODELS_URL, mswServer, TEST_BASE_URL, useMsw } from "../../mocks/handlers";
import { expectDefined } from "../../pureHelpers";

const NUM_RUNS = Number(process.env.FUZZ_RUNS) || 200;
const SEED = resolveFuzzSeed();

const tokenLimit = fc.option(fc.integer({ min: 1, max: 500000 }), { nil: undefined });
const flag = fc.option(fc.boolean(), { nil: null });

const modelInfoArb: fc.Arbitrary<ModelInfoFields> = fc.record({
	max_tokens: tokenLimit,
	max_input_tokens: tokenLimit,
	max_output_tokens: tokenLimit,
	supports_function_calling: flag,
	supports_tool_choice: flag,
	supports_vision: flag,
	supports_pdf_input: flag,
	supports_reasoning: flag,
	supports_prompt_caching: flag,
} satisfies Partial<Record<keyof ModelInfoFields, fc.Arbitrary<unknown>>>);

const providerArb: fc.Arbitrary<LiteLLMProvider> = fc
	.record({
		context_length: tokenLimit,
		max_tokens: tokenLimit,
		max_input_tokens: tokenLimit,
		max_output_tokens: tokenLimit,
		supports_tools: fc.constantFrom<boolean | undefined>(true, false, undefined),
	})
	.map((fields) => ({ provider: "some-provider", status: "active", ...fields }));

/**
 * The output a collapse advertises: the strictest reported figure bounded by the windows of the contributors that
 * reported none, else the strictest fill. A fill is a guess, not a contributor, once any contributor reported.
 */
function strictestOutput(standalones: readonly TokenConstraints[]): number {
	const reported = standalones.flatMap((c) => (c.output.source === "reported" ? [c.output.value] : []));
	const unreported = standalones.filter((c) => c.output.source !== "reported");
	const windows = unreported.flatMap((c) => (c.declaredWindow === undefined ? [] : [c.declaredWindow]));
	return reported.length > 0 ? Math.min(...reported, ...windows) : Math.min(...standalones.map((c) => c.output.value));
}

/** The input a collapse advertises: a reported figure as reported, else the window minus the pool's output. */
function strictestInput(standalones: readonly TokenConstraints[]): number {
	const output = strictestOutput(standalones);
	return Math.min(...standalones.map((c) => c.reportedMaxInputTokens ?? Math.max(1, c.context.value - output)));
}

/** The window a collapse advertises: the strictest reported one, else the floor guess every unreported record carries. */
function strictestContext(standalones: readonly TokenConstraints[]): number {
	const reported = standalones.flatMap((c) => (c.context.source === "reported" ? [c.context.value] : []));
	return reported.length > 0 ? Math.min(...reported) : FLOOR_CONTEXT_LENGTH;
}

suite("provider/discovery deployment merge properties", () => {
	test("merged token constraints: the output is the reporters' strictest figure under the other windows, the context their strictest window, the input budget derives under the merged output, the request default never exceeds a deployment's own", async () => {
		await fc.assert(
			fc.property(fc.array(modelInfoArb, { minLength: 1, maxLength: 5 }), (infos) => {
				const deployments = infos.map((modelInfo) =>
					mapModelInfoEntry(expectDefined(parseModelInfoItem({ model_name: "balanced", model_info: modelInfo })))
				);
				const first = expectDefined(deployments[0]);
				const merged = mergeModelDeployments([first, ...deployments.slice(1)]);
				const mergedConstraints = merged.limits;
				const detail = `merged ${JSON.stringify(mergedConstraints)} vs standalone ${JSON.stringify(deployments.map((d) => d.limits))}`;
				assert.strictEqual(
					mergedConstraints.output.value,
					strictestOutput(deployments.map((d) => d.limits)),
					`maxOutputTokens is not the reporting deployments' minimum ${detail}`
				);

				assert.strictEqual(
					mergedConstraints.maxInputTokens,
					strictestInput(deployments.map((d) => d.limits)),
					`maxInputTokens is not the window-minus-output minimum under the pool's output ${detail}`
				);
				for (const deployment of deployments) {
					const standalone = deployment.limits;
					assert.ok(
						mergedConstraints.defaultMaxTokens <= standalone.defaultMaxTokens,
						`defaultMaxTokens exceeds ${detail}`
					);
				}
				assert.strictEqual(
					mergedConstraints.context.value,
					strictestContext(deployments.map((d) => d.limits)),
					`context is not the reporting deployments' minimum ${detail}`
				);
			}),
			{ numRuns: NUM_RUNS, seed: SEED }
		);
	});

	test("group entries' output is the reporting routes' strictest figure under the other windows, and their input budget derives under the merged output", async () => {
		// Registration aggregates and the untooled base entry collapse through the same collapseTokenLimits home as
		// deployment merging, so an inline formula (the shipped context-minus-output bug) fails here.
		await fc.assert(
			fc.property(fc.array(providerArb, { minLength: 1, maxLength: 5 }), (providers) => {
				const first = expectDefined(providers[0]);
				const { infos } = buildModelInfos(
					[{ id: "multi", shape: { kind: "group", providers: [first, ...providers.slice(1)] } }],
					{ id: "srv1", label: "Default", baseUrl: "http://litellm.test", apiKey: fixedHeaderValue("k") },
					1,
					() => {}
				);
				const toolProviders = providers.filter(supportsTools);
				const [entryId, contributors] =
					toolProviders.length > 0 ? (["multi:cheapest", toolProviders] as const) : (["multi", providers] as const);
				const entry = expectDefined(infos.find((info) => info.id === entryId));
				const standalones = contributors.map(deriveTokenConstraints);
				const detail = `${entryId}: entry {maxInputTokens: ${entry.maxInputTokens}, maxOutputTokens: ${entry.maxOutputTokens}} vs standalone ${JSON.stringify(standalones)}`;
				assert.strictEqual(
					entry.maxOutputTokens,
					strictestOutput(standalones),
					`maxOutputTokens is not the reporting routes' minimum ${detail}`
				);

				assert.strictEqual(
					entry.maxInputTokens,
					strictestInput(standalones),
					`maxInputTokens is not the window-minus-output minimum under the pool's output ${detail}`
				);
			}),
			{ numRuns: NUM_RUNS, seed: SEED }
		);
	});
});

suite("provider/discovery expectedFailures retry properties", () => {
	useMsw();

	/**
	 * The per-endpoint retry invariant over every expectedFailures and endpoint-failure
	 * combination: an expected endpoint gets exactly one attempt, an unexpected one keeps
	 * the full budget, a model/info success skips the fallback, and expectations never
	 * change WHICH failure is terminal. The retry backoff is a zero sleep: setup, not a pin.
	 */
	test("expected endpoints get one attempt, unexpected ones the full budget, per endpoint", async () => {
		const expectedArb = fc.record({ modelInfo: fc.boolean(), modelListing: fc.boolean() });
		await fc.assert(
			fc.property(expectedArb, fc.boolean(), fc.boolean(), async (expected, infoFails, listingFails) => {
				mswServer.resetHandlers();
				const attempts = { info: 0, models: 0 };
				mswServer.use(
					http.get(MODEL_INFO_URL, () => {
						attempts.info += 1;
						return infoFails
							? emptyErrorResponse(500)
							: HttpResponse.json({ data: [{ model_name: "m", model_info: { supports_function_calling: true } }] });
					}),
					http.get(MODELS_URL, () => {
						attempts.models += 1;
						return listingFails ? emptyErrorResponse(500) : HttpResponse.json({ object: "list", data: [{ id: "m" }] });
					})
				);
				const client = createServerClient(
					{
						serverId: "srv1",
						baseUrl: TEST_BASE_URL,
						apiKey: fixedHeaderValue("test-key"),
						userAgent: fixedHeaderValue("test-agent"),
						customHeaders: {},
					},
					nodeHttpFetch
				);
				const call = fetchModels({
					client,
					baseUrl: TEST_BASE_URL,
					apiVersion: undefined,
					discoveryTimeout: 30000,
					expected,
					log: () => {},
					isCancellation: isHostCancellation,
					sleep: () => Promise.resolve(),
				});
				if (infoFails && listingFails) {
					await assert.rejects(call, "only a /models failure is terminal, expected or not");
				} else {
					const { models } = await call;
					assert.ok(models.length > 0);
				}
				const budget = (isExpected: boolean) => (isExpected ? 1 : 3);
				assert.strictEqual(attempts.info, infoFails ? budget(expected.modelInfo) : 1, "model/info attempt count");
				const expectedModelsAttempts = !infoFails ? 0 : listingFails ? budget(expected.modelListing) : 1;
				assert.strictEqual(attempts.models, expectedModelsAttempts, "models attempt count");
			}),
			{ numRuns: NUM_RUNS, seed: SEED }
		);
	});
});
