import * as assert from "node:assert";
import * as fc from "fast-check";
import { HttpResponse, http } from "msw/http";
import { APIError } from "openai";
import * as vscode from "vscode";
import { toLanguageModelError } from "../../provider";
import { mapModelInfoEntry, parseModelInfoItem } from "../../provider/catalog/discovery";
import { DiscoveryCache } from "../../provider/catalog/discoveryCache";
import type { DiscoveredGroupModels } from "../../provider/catalog/groupDiscovery";
import { attachGroup, groupClientId } from "../../provider/catalog/groupModels";
import { buildModelInfos } from "../../provider/catalog/registration";
import { groupIdentity } from "../../provider/catalog/statusWindow";
import { isHostCancellation } from "../../provider/transport/cancellation";
import { mapSdkError } from "../../provider/transport/errorMapping";
import { RequestError } from "../../provider/transport/transportErrors";
import { AUDIO_TOKEN_ESTIMATE } from "../../shared/conversion/tokenEstimation";
import { Logger, publicErrorText, type RecordedError } from "../../shared/logger";
import { MirroredError } from "../../shared/mirroredError";
import type { AggregatedStatus } from "../../shared/servers";
import { fixedHeaderValue } from "../../shared/util/headers";
import { resolveFuzzSeed } from "../fuzzStream";
import { discoveryHandlers, MODEL_INFO_URL, MODELS_URL, mswServer, TEST_BASE_URL, useMsw } from "../mocks/handlers";
import {
	assertEndsWith,
	bareShape,
	DEFAULT_DISCOVERY_PAYLOAD,
	deploymentShape,
	expectDefined,
	makeModelInfo,
} from "../pureHelpers";
import { makeProvider, testGroupServer, userMessage, withConfig } from "../testUtils";

const NUM_RUNS = Number(process.env.FUZZ_RUNS) || 100;
const SEED = resolveFuzzSeed();

suite("provider", () => {
	test("provideLanguageModelChatInformation returns empty array with no configured servers", async () => {
		const provider = makeProvider();

		const infos = await provider.provideLanguageModelChatInformation(
			{ silent: true },
			new vscode.CancellationTokenSource().token
		);
		assert.deepStrictEqual(infos, []);
	});

	test("a zero-server refresh prunes every cached server client", async () => {
		const provider = makeProvider();
		const internals = provider as unknown as { _client: { pruneClients(ids: Iterable<string>): void } };
		const pruneCalls: string[][] = [];
		const originalPrune = internals._client.pruneClients.bind(internals._client);
		internals._client.pruneClients = (ids) => {
			pruneCalls.push([...ids]);
			originalPrune(ids);
		};

		await provider.provideLanguageModelChatInformation({ silent: true }, new vscode.CancellationTokenSource().token);
		assert.deepStrictEqual(pruneCalls, [[]], "The no-servers path must prune the client cache to empty");
	});

	test("an unchanged group's serve prunes no caches; the cycle start prunes once however many groups the sweep serves", async () => {
		// The discovery keep-set composes one cache key per window entry, each parsing the servers setting twice, so a
		// prune per serve cost O(groups) parses per serve and O(groups squared) per sweep. A rotation prunes on its own
		// record instead (the next test).
		let prunes = 0;
		const provider = makeProvider(undefined, undefined, undefined, {
			discoveryCache: new (class extends DiscoveryCache<DiscoveredGroupModels> {
				override prune(keep: Iterable<string>): void {
					prunes += 1;
					super.prune(keep);
				}
			})(),
			fetch: async () =>
				new Response(JSON.stringify(DEFAULT_DISCOVERY_PAYLOAD), {
					headers: { "content-type": "application/json" },
				}),
		});
		const token = new vscode.CancellationTokenSource().token;
		const sweep = async () => {
			await provider.provideLanguageModelChatInformation({ silent: true }, token);
			for (const label of ["A", "B", "C"]) {
				await provider.provideLanguageModelChatInformation(
					{ silent: true, configuration: { baseUrl: TEST_BASE_URL, apiKey: "k", label } } as { silent: boolean },
					token
				);
			}
		};

		await sweep();
		await sweep();
		assert.strictEqual(prunes, 2, "one prune per cycle start, none per group serve");
	});

	test("a credential rotation prunes the retired client's caches at the record, so rolling back refetches", async () => {
		// Under a host that skips the group-agnostic call nothing else prunes between serves: the retired key's cached
		// discovery would otherwise answer a rollback to the first credentials with the pre-rotation list, healthy,
		// without a fetch. The rotation is the one event that retires a client ID, so the prune rides on it.
		// Discovery issues more than one request per listing, so the served ID names the listing, not the request.
		let listing = 1;
		let entryKey = "k-first";
		const provider = makeProvider(undefined, undefined, undefined, {
			resolveEntryCredentials: async () => ({ kind: "resolved", credentials: { apiKey: fixedHeaderValue(entryKey) } }),
			fetch: async () => HttpResponse.json({ data: [{ id: `model-${listing}` }] }),
		});
		const token = new vscode.CancellationTokenSource().token;
		const serve = () =>
			provider.provideLanguageModelChatInformation(
				{ silent: true, configuration: { baseUrl: TEST_BASE_URL, apiKey: "k-baked", label: "Prod" } } as {
					silent: boolean;
				},
				token
			);

		assert.deepStrictEqual(
			(await serve()).map((info) => info.id),
			["model-1"]
		);
		listing = 2;
		entryKey = "k-second";
		assert.deepStrictEqual(
			(await serve()).map((info) => info.id),
			["model-2"],
			"new credentials, new fetch"
		);
		listing = 3;
		entryKey = "k-first";
		assert.deepStrictEqual(
			(await serve()).map((info) => info.id),
			["model-3"],
			"the rollback must not serve the first credentials' retired cache entry"
		);
		assert.strictEqual(provider.getServerSnapshots().length, 1, "one owned entry throughout");
	});

	test("serving a host group outside the servers setting registers its credentials: a reply quoting its URL password or key comes back masked", async () => {
		// Drifts silently: the collector (extension/wiring/knownSecrets.ts) reads the servers setting, and a group
		// adopted from the host is in none, so only the provider's serve can hand its values to the output door.
		const password = "grp-pass-Q7";
		const key = "ext-key-Q7-marker";
		const provider = makeProvider(undefined, undefined, undefined, {
			fetch: async (_url, init) =>
				init?.method === "POST"
					? HttpResponse.json(
							{ error: { message: `no route for ${key} at http://alice:${password}@ext.test:4000/v1` } },
							{ status: 404 }
						)
					: HttpResponse.json({ data: [{ id: "m" }] }),
		});
		const token = new vscode.CancellationTokenSource().token;
		const [model] = await provider.provideLanguageModelChatInformation(
			{
				silent: true,
				configuration: { baseUrl: `http://alice:${password}@ext.test:4000`, apiKey: key, label: "Adopted" },
			} as { silent: boolean },
			token
		);
		await assert.rejects(
			provider.provideLanguageModelChatResponse(
				expectDefined(model),
				[userMessage("hi")],
				{} as unknown as vscode.ProvideLanguageModelChatResponseOptions,
				{ report: () => {} },
				token
			),
			(error: unknown) => {
				assertEndsWith(
					(error as Error).message,
					"\n\nDetails: LiteLLM 404: no route for [redacted] at http://alice:[redacted]@ext.test:4000/v1"
				);
				return true;
			}
		);
	});

	test("provideTokenCount prices a bare string and a one-text-part message alike at chars/4", async () => {
		const provider = makeProvider();
		const model = makeModelInfo({ id: "m", name: "m", maxInputTokens: 1000, maxOutputTokens: 1000 });
		const token = new vscode.CancellationTokenSource().token;
		const text = "hello world";

		const fromString = await provider.provideTokenCount(model, text, token);
		const fromMessage = await provider.provideTokenCount(model, userMessage(text), token);

		assert.strictEqual(fromString, 3, "11 chars at four per token");
		assert.strictEqual(fromMessage, fromString, "the message form prices only its transmitted text, no scaffolding");
	});

	test("provideTokenCount estimates tokens for image parts when the model takes image input", async () => {
		const provider = makeProvider();
		const imageData = new Uint8Array([0x89, 0x50, 0x4e, 0x47]);
		const msg: vscode.LanguageModelChatMessage = {
			role: vscode.LanguageModelChatMessageRole.User,
			content: [new vscode.LanguageModelTextPart("describe"), new vscode.LanguageModelDataPart(imageData, "image/png")],
			name: undefined,
		};
		const est = await provider.provideTokenCount(
			makeModelInfo({ id: "m", name: "m", maxOutputTokens: 1000, capabilities: { imageInput: true } }),
			msg,
			new vscode.CancellationTokenSource().token
		);
		assert.ok(est >= 765, `Should estimate at least 765 tokens for the image, got ${est}`);
	});

	test("provideTokenCount prices an image as zero for a model without image input", async () => {
		const provider = makeProvider();
		const imageData = new Uint8Array([0x89, 0x50, 0x4e, 0x47]);
		const msg: vscode.LanguageModelChatMessage = {
			role: vscode.LanguageModelChatMessageRole.User,
			content: [new vscode.LanguageModelTextPart("describe"), new vscode.LanguageModelDataPart(imageData, "image/png")],
			name: undefined,
		};
		const est = await provider.provideTokenCount(
			makeModelInfo({ id: "m", name: "m", maxOutputTokens: 1000 }),
			msg,
			new vscode.CancellationTokenSource().token
		);
		assert.strictEqual(
			est,
			Math.ceil("describe".length / 4),
			"conversion drops the image for a non-vision model, so only the text counts"
		);
	});

	// The budget follows the transport: the Responses input list has no audio block, so the converter drops a WAV before
	// sending, and pricing it would hand Copilot 1,000 phantom tokens per clip; the chat body carries it as input_audio.
	const wavPricing = [
		["responses", Math.ceil("Transcribe".length / 4)],
		["chat", Math.ceil("Transcribe".length / 4) + AUDIO_TOKEN_ESTIMATE],
	] as const;
	for (const [endpoint, expected] of wavPricing) {
		test(`provideTokenCount prices a text-plus-WAV message as the ${endpoint} transport sends it`, async () => {
			const provider = makeProvider();
			const base = makeModelInfo({ id: "m", name: "m", maxOutputTokens: 1000 });
			const model = { ...base, litellm: { ...base.litellm, endpoint, supportsAudioInput: true } };
			const msg: vscode.LanguageModelChatMessage = {
				role: vscode.LanguageModelChatMessageRole.User,
				content: [
					new vscode.LanguageModelTextPart("Transcribe"),
					new vscode.LanguageModelDataPart(new Uint8Array([0x52, 0x49, 0x46, 0x46]), "audio/wav"),
				],
				name: undefined,
			};

			const est = await provider.provideTokenCount(model, msg, new vscode.CancellationTokenSource().token);

			assert.strictEqual(est, expected);
		});
	}

	test("a model the provider cannot route fails classified, mirrored, and before any network call", async () => {
		// Two ways a model object can name no live group: it carries no identity (a hostile or pre-identity object),
		// or it names a group the window no longer holds (removed, or never served by this provider).
		const ghost = makeModelInfo({ id: "m", name: "m", maxInputTokens: 1000, maxOutputTokens: 1000 });
		const cases = [
			{ name: "no identity", model: ghost, classification: "RequestRouting(no group identity)" },
			{
				name: "unserved group",
				model: attachGroup(ghost, groupIdentity(testGroupServer(), groupClientId(testGroupServer()))),
				classification: "RequestRouting(group not served)",
			},
		];
		for (const { name, model, classification } of cases) {
			let fetchCalled = false;
			const provider = makeProvider(undefined, undefined, undefined, {
				fetch: async () => {
					fetchCalled = true;
					throw new Error("fetch must not be called");
				},
			});
			await assert.rejects(
				provider.provideLanguageModelChatResponse(
					model,
					[],
					{} as unknown as vscode.ProvideLanguageModelChatResponseOptions,
					{ report: () => {} },
					new vscode.CancellationTokenSource().token
				),
				(error: unknown) => {
					assert.ok(error instanceof MirroredError, `${name}: a mirrored error`);
					assert.strictEqual(
						error.message,
						'Model "m" is not registered with any configured server. Refresh the model list and try again.',
						`${name}: the display text`
					);
					assert.strictEqual(error.englishMessage, error.message, `${name}: the English mirror`);
					assert.strictEqual(publicErrorText(error), classification, `${name}: the classification`);
					return true;
				}
			);
			assert.strictEqual(fetchCalled, false, `${name}: no request may be sent`);
		}
	});

	test("user cancellation rejects with CancellationError and is not logged as an error", async () => {
		const lines: string[] = [];
		const channel = {
			info: (line: string) => lines.push(line),
			error: (line: string) => lines.push(`ERROR: ${line}`),
		} as unknown as vscode.LogOutputChannel;
		const provider = makeProvider(TEST_BASE_URL, "test-key", channel, {
			// Discovery answers the one serve that puts the group in the window; the chat POST then hangs until aborted.
			fetch: (_url, init) =>
				init?.method === "POST"
					? new Promise((_resolve, reject) => {
							init.signal?.addEventListener("abort", () => {
								reject(new DOMException("The operation was aborted.", "AbortError"));
							});
						})
					: Promise.resolve(
							new Response(JSON.stringify(DEFAULT_DISCOVERY_PAYLOAD), {
								status: 200,
								headers: { "Content-Type": "application/json" },
							})
						),
		});
		await provider.provideLanguageModelChatInformation({ silent: true }, new vscode.CancellationTokenSource().token);

		const cts = new vscode.CancellationTokenSource();
		const pending = provider.provideLanguageModelChatResponse(
			attachGroup(
				makeModelInfo({ id: "m", name: "m", maxInputTokens: 1000, maxOutputTokens: 1000 }),
				groupIdentity(testGroupServer(), groupClientId(testGroupServer()))
			),
			[userMessage("hi")],
			{} as unknown as vscode.ProvideLanguageModelChatResponseOptions,
			{ report: () => {} },
			cts.token
		);
		setTimeout(() => cts.cancel(), 20);
		await assert.rejects(pending, (err: unknown) => err instanceof vscode.CancellationError);
		assert.ok(
			!lines.some((l) => l.includes("ERROR:")),
			`Cancellation must not produce an error log. Lines: ${lines.join(" | ")}`
		);
	});

	// This nested suite mocks the network with msw; the tests above inject their transport instead, so the interceptor
	// never overlaps them.
	suite("all servers failing", () => {
		useMsw();

		test("a non-silent refresh rethrows the ORIGINAL classified error, never one rebuilt from the display string", async () => {
			// 400 responses are not retried, so the failure is immediate; the body's marker must survive to the
			// USER-FACING message while the classification keeps it out of anything that logs the throw.
			mswServer.use(
				http.get(MODEL_INFO_URL, () => HttpResponse.json({ error: "internal-billing-host-MARKER" }, { status: 400 })),
				http.get(MODELS_URL, () => HttpResponse.json({ error: "internal-billing-host-MARKER" }, { status: 400 }))
			);
			const provider = makeProvider(TEST_BASE_URL);

			await assert.rejects(
				provider.provideLanguageModelChatInformation({ silent: false }, new vscode.CancellationTokenSource().token),
				(error: unknown) => {
					assert.ok(error instanceof RequestError, `expected the original RequestError, got ${String(error)}`);
					assert.strictEqual(error.logClassification, "RequestError(http, status 400)");
					assert.ok(error.message.includes("internal-billing-host-MARKER"), "the display message keeps the body");
					return true;
				}
			);
		});

		test("a non-Error failure reason is rebuilt from its cause with the log-safe rendering as its English mirror", async () => {
			// Rejected from inside the group serve's try without ever being an Error: the rebuild renders the cause for the
			// UI (the thrown object's text, which may carry a response body, never reaches it) and keeps the log-safe
			// rendering for every public log surface.
			const hostile = {
				toString: () => "display text with RESPONSE-BODY-MARKER",
				logClassification: "InjectedFailure(non-Error)",
			};
			const failingCache = new DiscoveryCache<DiscoveredGroupModels>();
			failingCache.fetch = () => Promise.reject(hostile);
			const provider = makeProvider(TEST_BASE_URL, "test-key", undefined, { discoveryCache: failingCache });

			await assert.rejects(
				provider.provideLanguageModelChatInformation({ silent: false }, new vscode.CancellationTokenSource().token),
				(error: unknown) => {
					assert.ok(error instanceof MirroredError, `expected a MirroredError rebuild, got ${String(error)}`);
					assert.strictEqual(
						error.message,
						"Model discovery failed; the output log has the details",
						"the display rendering is the unclassified cause's, never the thrown object's text"
					);
					assert.strictEqual(
						publicErrorText(error),
						"InjectedFailure(non-Error)",
						"the display text must never become the public log rendering"
					);
					return true;
				}
			);
		});

		test("an unclassified throw's message reaches the private channel and no status, buffer, snapshot, or rebuilt error", async () => {
			// A plain Error thrown inside the serve (a platform failure, possibly localized): the status carries the
			// unclassified cause and the word, the public sinks (the issue-report buffer and the latest-error snapshot)
			// the kind and the word, and the non-silent rebuild renders the cause. The output channel alone keeps the
			// message, so the user can diagnose what "the output log has the details" points at.
			const failingCache = new DiscoveryCache<DiscoveredGroupModels>();
			failingCache.fetch = () => Promise.reject(new Error("一次性错误"));
			const channel: string[] = [];
			const buffer: string[] = [];
			const recorded: RecordedError[] = [];
			const logger = new Logger(
				{ info: (line) => channel.push(line), error: (line) => channel.push(`ERROR: ${line}`) },
				{ appendLog: (line) => buffer.push(line), recordError: (_source, error) => recorded.push(error) }
			);
			const provider = makeProvider(TEST_BASE_URL, "test-key", undefined, { discoveryCache: failingCache, logger });

			await provider.provideLanguageModelChatInformation({ silent: true }, new vscode.CancellationTokenSource().token);
			const status = expectDefined(provider.getServerSnapshots()[0]).status;
			assert.ok(status.state === "error");
			assert.deepStrictEqual(status.cause, { kind: "unclassified" });
			assert.strictEqual(status.logSafeError, "unclassified");
			assert.ok(!JSON.stringify(status).includes("一次性"), JSON.stringify(status));

			await assert.rejects(
				provider.provideLanguageModelChatInformation({ silent: false }, new vscode.CancellationTokenSource().token),
				(error: unknown) => {
					// An Error rethrows as itself (the chat surface shows its message once); its public rendering is the word.
					assert.ok(error instanceof Error);
					assert.strictEqual(publicErrorText(error), "unclassified");
					return true;
				}
			);
			assert.ok(
				channel.some((line) => line.includes("一次性错误")),
				`the private channel keeps the message: ${channel.join(" | ")}`
			);
			assert.ok(buffer.length > 0 && buffer.every((line) => !line.includes("一次性")), buffer.join(" | "));
			assert.ok(recorded.length > 0 && !JSON.stringify(recorded).includes("一次性"), JSON.stringify(recorded));
			assert.ok(
				recorded.every((entry) => entry.message === "unclassified"),
				"the snapshot carries the word"
			);
		});

		test("an all-failed silent refresh still serves the declared models", async () => {
			mswServer.use(
				http.get(MODEL_INFO_URL, () => HttpResponse.json({ error: "down" }, { status: 400 })),
				http.get(MODELS_URL, () => HttpResponse.json({ error: "down" }, { status: 400 }))
			);
			const provider = makeProvider(TEST_BASE_URL, "test-key", undefined, {
				getEntryDeclaredModels: (label, baseUrl) =>
					label === "Default" && baseUrl === TEST_BASE_URL ? ["declared-model"] : undefined,
			});

			const infos = await provider.provideLanguageModelChatInformation(
				{ silent: true },
				new vscode.CancellationTokenSource().token
			);
			assert.deepStrictEqual(
				infos.map((info) => info.id),
				["declared-model"],
				"declarations survive a total outage"
			);
			assert.strictEqual(
				expectDefined(infos[0]).litellm.declared,
				true,
				"the declared badge must survive group attachment"
			);
		});

		test("an all-expected non-silent refresh serves the declared models instead of throwing", async () => {
			mswServer.use(
				http.get(MODEL_INFO_URL, () => HttpResponse.json({ error: "down" }, { status: 400 })),
				http.get(MODELS_URL, () => HttpResponse.json({ error: "down" }, { status: 400 }))
			);
			const statuses: AggregatedStatus[] = [];
			const provider = makeProvider(TEST_BASE_URL, "test-key", undefined, {
				getExpectedFailures: () => ["modelListing"],
				getEntryDeclaredModels: () => ["declared-model"],
			});
			provider.setStatusCallback((status) => statuses.push(status));

			const infos = await provider.provideLanguageModelChatInformation(
				{ silent: false },
				new vscode.CancellationTokenSource().token
			);
			assert.deepStrictEqual(
				infos.map((info) => info.id),
				["declared-model"]
			);
			const status = expectDefined(expectDefined(statuses.at(-1)).serverStatuses[0]);
			assert.strictEqual(status.state, "error", "the sweep's outcome stays a truthful error");
			assert.strictEqual(status.state === "error" && status.expected, true);
			assert.strictEqual(status.state === "error" && status.declaredModelCount, 1);
		});
	});

	// This nested suite mocks the network with msw; the tests above inject their transport instead, so the interceptor
	// never overlaps them.
	suite("registered model shape", () => {
		useMsw();

		test("providers-array models register per-provider families, aggregates keep litellm", async () => {
			mswServer.use(
				...discoveryHandlers({
					object: "list",
					data: [
						{
							id: "multi-model",
							object: "model",
							created: 0,
							owned_by: "test",
							providers: [
								{ provider: "groq", status: "active", supports_tools: true },
								{ provider: "together", status: "active", supports_tools: true },
							],
						},
					],
				})
			);

			const infos = await makeProvider(TEST_BASE_URL).provideLanguageModelChatInformation(
				{ silent: true },
				new vscode.CancellationTokenSource().token
			);

			const familyOf = (id: string) =>
				expectDefined(
					infos.find((i) => i.id === id),
					`missing entry ${id}`
				).family;
			assert.strictEqual(familyOf("multi-model:cheapest"), "litellm", "aggregates keep the generic family");
			assert.strictEqual(familyOf("multi-model:fastest"), "litellm", "aggregates keep the generic family");
			assert.strictEqual(familyOf("multi-model:groq"), "groq");
			assert.strictEqual(familyOf("multi-model:together"), "together");
			for (const info of infos) {
				assert.strictEqual(info.isBYOK, true, `${info.id} runs on the user's own credentials`);
				assert.strictEqual(info.isUserSelectable, true, `${info.id} must be selectable in the model picker`);
				assert.ok(!("metadata" in info), `${info.id} must not carry the retired metadata duplicate`);
			}
		});

		test("a model whose providers all lack tools registers once with its first provider's family", async () => {
			mswServer.use(
				...discoveryHandlers({
					object: "list",
					data: [
						{
							id: "no-tools-model",
							object: "model",
							created: 0,
							owned_by: "test",
							providers: [
								{ provider: "perplexity", status: "active", supports_tools: false },
								{ provider: "other", status: "active", supports_tools: false },
							],
						},
					],
				})
			);

			const infos = await makeProvider(TEST_BASE_URL).provideLanguageModelChatInformation(
				{ silent: true },
				new vscode.CancellationTokenSource().token
			);

			assert.strictEqual(infos.length, 1, "no aggregates or per-provider entries without tool support");
			const info = expectDefined(infos[0]);
			assert.strictEqual(info.id, "no-tools-model");
			assert.strictEqual(info.family, "perplexity", "the base entry takes its first provider's family");
			assert.strictEqual(info.capabilities.toolCalling, false);
		});

		test("an untooled group's base entry collapses limits and caching across every provider", () => {
			const { infos } = buildModelInfos(
				[
					{
						id: "no-tools",
						shape: {
							kind: "group",
							providers: [
								{
									provider: "perplexity",
									status: "active",
									supports_tools: false,
									max_input_tokens: 128000,
									max_output_tokens: 16000,
									supports_prompt_caching: true,
								},
								{
									provider: "other",
									status: "active",
									supports_tools: false,
									max_input_tokens: 64000,
									max_output_tokens: 8000,
								},
							],
						},
					},
				],
				{ id: "srv1", label: "Default", baseUrl: TEST_BASE_URL, apiKey: fixedHeaderValue("k") },
				1,
				() => {}
			);

			assert.strictEqual(infos.length, 1, "an untooled group registers exactly its base entry");
			const info = expectDefined(infos[0]);
			assert.strictEqual(info.family, "perplexity", "display identity still follows the first provider");
			assert.strictEqual(info.maxOutputTokens, 8000, "the base entry stands for the whole group, so limits collapse");
			assert.strictEqual(info.maxInputTokens, 64000);
			assert.strictEqual(
				info.litellm.defaultMaxTokens,
				8000,
				"every provider declared a limit, so the collapse is sent whole"
			);
			assert.strictEqual(
				info.litellm.supportsPromptCaching,
				false,
				"caching holds only when every provider advertises it, not just the first"
			);
		});

		test("pricing converts per-token costs to per-million and appears only where the route pins the cost", () => {
			const { infos } = buildModelInfos(
				[
					{
						id: "sole",
						shape: deploymentShape({
							provider: "openai",
							status: "ok",
							input_cost_per_token: 0.000003,
							output_cost_per_token: 0.000015,
							cache_read_input_token_cost: 0.0000003,
							cache_creation_input_token_cost: 0.00000375,
						}),
					},
					{ id: "bare", shape: bareShape() },
					{
						id: "free",
						shape: deploymentShape({
							provider: "openai",
							status: "ok",
							input_cost_per_token: 0,
							output_cost_per_token: 1e308,
						}),
					},
					{
						// The stamp must arrive through the production /model/info ingest: discovery maps a raw 0/0
						// pair (and every cost beside it, tiered keys included) to undefined, so registration prices
						// nothing.
						id: "stamped",
						shape: deploymentShape(
							mapModelInfoEntry(
								expectDefined(
									parseModelInfoItem({
										model_name: "stamped",
										model_info: {
											litellm_provider: "openai",
											input_cost_per_token: 0,
											output_cost_per_token: 0,
											cache_read_input_token_cost: 0.0000003,
											input_cost_per_token_above_200k_tokens: 0.00001,
										},
									})
								)
							).provider
						),
					},
					{
						id: "multi",
						shape: {
							kind: "group",
							providers: [
								{
									provider: "groq",
									status: "active",
									supports_tools: true,
									input_cost_per_token: 0.000001,
									output_cost_per_token: "0.000002" as unknown as number,
								},
								{ provider: "together", status: "active", supports_tools: true, input_cost_per_token: 0.000002 },
							],
						},
					},
				],
				{ id: "srv1", label: "Default", baseUrl: TEST_BASE_URL, apiKey: fixedHeaderValue("k") },
				1,
				() => {}
			);
			const byId = new Map(infos.map((i) => [i.id, i]));

			const sole = expectDefined(byId.get("sole"));
			assert.strictEqual(sole.inputCost, 3, "0.000003 per token must convert to exactly 3 per million, not 2.999...");
			assert.strictEqual(sole.outputCost, 15);
			assert.strictEqual(sole.cacheCost, 0.3);
			assert.strictEqual(sole.cacheWriteCost, 3.75);
			assert.strictEqual(
				sole.pricing,
				"$3 in / $15 out per 1M tokens",
				"the compact label is the picker hover's only cost line without usage-based billing"
			);
			assert.strictEqual(sole.priceCategory, "medium", "blended (3*3+15)/4 = 6 lands in the medium band");
			assert.deepStrictEqual(
				Object.keys(sole).sort(),
				[
					"cacheCost",
					"cacheWriteCost",
					"capabilities",
					"detail",
					"family",
					"id",
					"inputCost",
					"isBYOK",
					"isUserSelectable",
					"litellm",
					"maxInputTokens",
					"maxOutputTokens",
					"name",
					"outputCost",
					"priceCategory",
					"pricing",
					"tooltip",
					"version",
				],
				"a priced sole entry adds exactly the cost keys to the registered field set"
			);

			const free = expectDefined(byId.get("free"));
			assert.strictEqual(free.inputCost, 0, "a zero cost NOT paired with a zero output registers as 0");
			assert.ok(!("outputCost" in free), "a cost that overflows the per-million conversion is omitted, not Infinity");
			assert.ok(!("priceCategory" in free), "one-sided pricing is an incomplete signal and derives no category");

			// LiteLLM stamps 0/0 onto undeclared pricing (observed on v1.93), so the zero PAIR reads as undeclared and
			// drops the whole block.
			const stamped = expectDefined(byId.get("stamped"));
			for (const key of [
				"inputCost",
				"outputCost",
				"cacheCost",
				"cacheWriteCost",
				"longContextInputCost",
				"longContextOutputCost",
				"longContextCacheCost",
				"longContextCacheWriteCost",
				"priceCategory",
				"pricing",
			] as const) {
				assert.ok(!(key in stamped), `a zero input/output pair must register with no ${key}`);
			}

			assert.strictEqual(expectDefined(byId.get("multi:groq")).inputCost, 1, "per-provider entries use their own cost");
			assert.strictEqual(expectDefined(byId.get("multi:together")).inputCost, 2);
			assert.ok(
				!("outputCost" in expectDefined(byId.get("multi:groq"))),
				"a malformed string cost on a providers-array entry degrades to absent"
			);
			assert.ok(!("priceCategory" in expectDefined(byId.get("multi:groq"))), "input-only pricing derives no category");
			assert.ok(!("pricing" in expectDefined(byId.get("multi:groq"))), "input-only pricing derives no label");

			for (const id of ["bare", "multi:cheapest", "multi:fastest"]) {
				const info = expectDefined(byId.get(id), `missing entry ${id}`);
				for (const key of [
					"inputCost",
					"outputCost",
					"cacheCost",
					"cacheWriteCost",
					"priceCategory",
					"pricing",
				] as const) {
					assert.ok(!(key in info), `${id} must not advertise a ${key} its routing does not pin`);
				}
			}
		});

		test("long-context pricing converts per-million, needs its base field, and drops when identical to it", () => {
			const { infos } = buildModelInfos(
				[
					{
						id: "tiered",
						shape: deploymentShape({
							provider: "anthropic",
							status: "ok",
							input_cost_per_token: 0.000003,
							output_cost_per_token: 0.000015,
							cache_read_input_token_cost: 0.0000003,
							long_context_input_cost_per_token: 0.000006,
							long_context_output_cost_per_token: 0.0000225,
							long_context_cache_read_input_token_cost: 0.0000003,
							long_context_cache_creation_input_token_cost: 0.00000375,
						}),
					},
					{
						id: "overflow",
						shape: deploymentShape({
							provider: "openai",
							status: "ok",
							input_cost_per_token: 0.000003,
							long_context_input_cost_per_token: 1e308,
						}),
					},
					{
						id: "multi",
						shape: {
							kind: "group",
							providers: [
								{
									provider: "groq",
									status: "active",
									supports_tools: true,
									input_cost_per_token: 0.000001,
									long_context_input_cost_per_token: 0.000002,
								},
								{
									provider: "together",
									status: "active",
									supports_tools: true,
									input_cost_per_token: 0.000001,
									long_context_input_cost_per_token: 0.000002,
								},
							],
						},
					},
				],
				{ id: "srv1", label: "Default", baseUrl: TEST_BASE_URL, apiKey: fixedHeaderValue("k") },
				1,
				() => {}
			);
			const byId = new Map(infos.map((i) => [i.id, i]));

			const tiered = expectDefined(byId.get("tiered"));
			assert.strictEqual(tiered.longContextInputCost, 6, "0.000006 per token must convert to exactly 6 per million");
			assert.strictEqual(tiered.longContextOutputCost, 22.5);
			assert.ok(
				!("longContextCacheCost" in tiered),
				"a tier cost identical to its base cost is omitted: the host declares longContext* as present only when it differs"
			);
			assert.ok(
				!("longContextCacheWriteCost" in tiered),
				"a tier cost without its base cost is omitted: the picker would render it beside an empty Default cell"
			);
			assert.deepStrictEqual(
				Object.keys(tiered).sort(),
				[
					"cacheCost",
					"capabilities",
					"detail",
					"family",
					"id",
					"inputCost",
					"isBYOK",
					"isUserSelectable",
					"litellm",
					"longContextInputCost",
					"longContextOutputCost",
					"maxInputTokens",
					"maxOutputTokens",
					"name",
					"outputCost",
					"priceCategory",
					"pricing",
					"tooltip",
					"version",
				],
				"a tier-priced sole entry adds exactly the differing, base-backed longContext keys"
			);

			const overflow = expectDefined(byId.get("overflow"));
			assert.strictEqual(overflow.inputCost, 3);
			assert.ok(
				!("longContextInputCost" in overflow),
				"a tier cost that overflows the per-million conversion is omitted, not Infinity"
			);

			assert.strictEqual(
				expectDefined(byId.get("multi:groq")).longContextInputCost,
				2,
				"per-provider entries carry their own tier cost"
			);
			assert.strictEqual(expectDefined(byId.get("multi:together")).longContextInputCost, 2);

			for (const id of ["multi:cheapest", "multi:fastest"]) {
				const info = expectDefined(byId.get(id), `missing entry ${id}`);
				for (const key of [
					"longContextInputCost",
					"longContextOutputCost",
					"longContextCacheCost",
					"longContextCacheWriteCost",
				] as const) {
					assert.ok(!(key in info), `${id} must not advertise a ${key} its routing does not pin`);
				}
			}
		});

		test("the server baseline carries the consumed fields under registration's exact per-shape rules", () => {
			const groq = {
				provider: "groq",
				status: "active",
				supports_tools: true,
				supports_prompt_caching: true,
				supports_response_schema: true,
				supported_openai_params: ["temperature", "reasoning_effort"],
				input_cost_per_token: 0.000001,
				output_cost_per_token: 0.000002,
			};
			const together = {
				...groq,
				provider: "together",
				supports_prompt_caching: false,
				// A mixed-type pass-through list: the baseline's element-wise re-narrowing keeps only non-empty
				// strings.
				supported_openai_params: ["temperature", 42, ""] as unknown as string[],
				input_cost_per_token: 0.000002,
			};
			const { infos } = buildModelInfos(
				[
					{
						id: "sole",
						shape: deploymentShape({ ...groq, provider: "openai" }),
						architecture: { input_modalities: ["text", "image", "pdf"] },
					},
					{
						// Built through the production ingest: the wire 0/0 stamp maps to undefined costs before
						// registration ever sees the provider.
						id: "stamped",
						shape: deploymentShape(
							mapModelInfoEntry(
								expectDefined(
									parseModelInfoItem({
										model_name: "stamped",
										model_info: {
											litellm_provider: "openai",
											supports_function_calling: true,
											supports_prompt_caching: true,
											supports_response_schema: true,
											supported_openai_params: ["temperature", "reasoning_effort"],
											input_cost_per_token: 0,
											output_cost_per_token: 0,
											cache_read_input_token_cost: 0.0000003,
										},
									})
								)
							).provider
						),
					},
					{
						id: "negzero",
						shape: deploymentShape({ ...groq, provider: "openai", input_cost_per_token: -0 }),
					},
					{ id: "multi", shape: { kind: "group", providers: [groq, together] } },
				],
				{ id: "srv1", label: "Default", baseUrl: TEST_BASE_URL, apiKey: fixedHeaderValue("k") },
				1,
				() => {}
			);
			const byId = new Map(infos.map((i) => [i.id, i]));
			const baseline = (id: string) => {
				const declared = expectDefined(byId.get(id), `missing entry ${id}`).litellm.serverDeclared;
				assert.ok(declared.kind === "discovered", `${id} must carry a discovered baseline`);
				return declared.values;
			};

			const sole = baseline("sole");
			assert.strictEqual(sole.supports_prompt_caching, true);
			assert.strictEqual(sole.supports_response_schema, true);
			assert.deepStrictEqual(sole.supported_openai_params, ["temperature", "reasoning_effort"]);
			assert.strictEqual(sole.supports_pdf_input, true, "pdf derives from the reported modalities array");
			assert.strictEqual(sole.input_cost_per_token, 0.000001, "a priced shape stores its per-token costs");
			assert.strictEqual(sole.output_cost_per_token, 0.000002);

			const stamped = baseline("stamped");
			assert.ok(!("input_cost_per_token" in stamped), "the 0/0 stamp is undeclared, not free");
			assert.ok(!("cache_read_input_token_cost" in stamped), "the stamp drops the stray cache cost too");

			const negzero = baseline("negzero");
			assert.ok(
				Object.is(negzero.input_cost_per_token, 0) && !Object.is(negzero.input_cost_per_token, -0),
				"a -0 cost canonicalizes to +0 in the baseline"
			);

			const aggregate = baseline("multi:cheapest");
			assert.ok(
				!("input_cost_per_token" in aggregate),
				"aggregates never price, so their baseline must not offer a cost the picker refused"
			);
			assert.strictEqual(
				aggregate.supports_prompt_caching,
				false,
				"the every-contributor rule, exactly as the registered metadata gates"
			);
			assert.deepStrictEqual(
				aggregate.supported_openai_params,
				["temperature"],
				"the params list intersects across contributors"
			);
			assert.ok(!("supports_pdf_input" in aggregate), "no modalities array means the pdf flag stays unreported");

			const perProvider = baseline("multi:groq");
			assert.strictEqual(
				perProvider.input_cost_per_token,
				0.000001,
				"per-provider entries price, so their baseline carries their own costs"
			);
			assert.strictEqual(perProvider.supports_prompt_caching, true);
		});

		test("open-field advisory notes bypass the issue-report buffer; record problems still consume it", async () => {
			// The issue reporter's ring buffer holds 50 lines; open capability fields log on every serve pass, so their
			// note must never evict real errors.
			const channelLines: string[] = [];
			const bufferLines: string[] = [];
			const logger = new Logger(
				{ info: (line) => channelLines.push(line), error: (line) => channelLines.push(line) },
				{ appendLog: (line) => bufferLines.push(line), recordError: () => {} }
			);
			const provider = makeProvider(TEST_BASE_URL, "test-key", undefined, { logger });
			mswServer.use(...discoveryHandlers(DEFAULT_DISCOVERY_PAYLOAD));

			await withConfig(
				{ "models.capabilities": { "test-model": { my_open_field: 7, max_output_tokens: -5 } } },
				async () => {
					await provider.provideLanguageModelChatInformation(
						{ silent: true },
						new vscode.CancellationTokenSource().token
					);
				}
			);

			assert.ok(
				channelLines.some((line) => line.includes("Applying an unrecognized capability field as-is")),
				"the advisory note still reaches the output channel"
			);
			assert.ok(
				!bufferLines.some((line) => line.includes("Applying an unrecognized capability field as-is")),
				"the advisory note must not consume issue-report budget"
			);
			assert.ok(
				bufferLines.some((line) => line.includes("Ignoring a modelCapabilities record problem")),
				"a real record problem still lands in the issue-report buffer"
			);
		});

		test("priceCategory bands follow the blended base cost, unmoved by long-context tiers", () => {
			// Symmetric input/output costs make the blend equal the per-million cost itself ((3x + x) / 4 = x), so each
			// case pins one band boundary exactly.
			const boundaries: ReadonlyArray<[number, string]> = [
				[0.99, "low"],
				[1, "medium"],
				[7.99, "medium"],
				[8, "high"],
				[39.99, "high"],
				[40, "very_high"],
			];
			const { infos } = buildModelInfos(
				boundaries.map(([perMillion]) => ({
					id: `m-${perMillion}`,
					shape: deploymentShape({
						provider: "openai",
						status: "ok",
						input_cost_per_token: perMillion / 1_000_000,
						output_cost_per_token: perMillion / 1_000_000,
						// The tier price describes an opt-in regime; it must not move the band.
						long_context_input_cost_per_token: 1,
						long_context_output_cost_per_token: 1,
					}),
				})),
				{ id: "srv1", label: "Default", baseUrl: TEST_BASE_URL, apiKey: fixedHeaderValue("k") },
				1,
				() => {}
			);
			const byId = new Map(infos.map((i) => [i.id, i]));
			for (const [perMillion, category] of boundaries) {
				assert.strictEqual(
					expectDefined(byId.get(`m-${perMillion}`)).priceCategory,
					category,
					`blended ${perMillion} per million`
				);
			}
		});

		test("the blend weights input 3:1 over output, and sub-unit costs render as the numeric field's 0", () => {
			const { infos } = buildModelInfos(
				[
					// Asymmetric pairs pin the 3:1 weighting: equal-cost boundary tests cannot tell (3x + y) / 4 from
					// any other mix.
					{
						id: "output-heavy",
						shape: deploymentShape({
							provider: "openai",
							status: "ok",
							input_cost_per_token: 0,
							output_cost_per_token: 3.9 / 1_000_000,
						}),
					},
					{
						id: "input-heavy",
						shape: deploymentShape({
							provider: "openai",
							status: "ok",
							input_cost_per_token: 3.9 / 1_000_000,
							output_cost_per_token: 0,
						}),
					},
					{
						id: "sub-unit",
						shape: deploymentShape({
							provider: "openai",
							status: "ok",
							// Rounds to 0 in the six-decimal per-million unit.
							input_cost_per_token: 1e-13,
							output_cost_per_token: 0.000003,
						}),
					},
					{
						id: "dust",
						shape: deploymentShape({
							provider: "openai",
							status: "ok",
							// BOTH sides are sub-unit dust: positive raw costs that slip the 0/0 undeclared check
							// but round to 0/0.
							input_cost_per_token: 1e-15,
							output_cost_per_token: 1e-15,
						}),
					},
				],
				{ id: "srv1", label: "Default", baseUrl: TEST_BASE_URL, apiKey: fixedHeaderValue("k") },
				1,
				() => {}
			);
			const byId = new Map(infos.map((i) => [i.id, i]));

			const outputHeavy = expectDefined(byId.get("output-heavy"));
			assert.strictEqual(outputHeavy.priceCategory, "low", "blended (3*0 + 3.9)/4 = 0.975 stays low");
			const inputHeavy = expectDefined(byId.get("input-heavy"));
			assert.strictEqual(inputHeavy.priceCategory, "medium", "blended (3*3.9 + 0)/4 = 2.925 is medium");

			const subUnit = expectDefined(byId.get("sub-unit"));
			assert.strictEqual(subUnit.inputCost, 0, "a positive per-token cost below the unit rounds to 0");
			assert.strictEqual(
				subUnit.pricing,
				"$0 in / $3 out per 1M tokens",
				"the label mirrors the numeric field's 0 instead of inventing a smaller unit"
			);
			assert.strictEqual(subUnit.priceCategory, "low");

			const dust = expectDefined(byId.get("dust"));
			assert.strictEqual(dust.inputCost, 0);
			assert.strictEqual(dust.outputCost, 0);
			assert.ok(!("pricing" in dust), "a pair that BOTH rounded to 0 must not advertise itself as free");
			assert.ok(!("priceCategory" in dust), "nor earn a low-cost badge");
		});

		test("a raw 0/0 pair prices as genuinely free (nightly seed 124443 counterexample, #282)", () => {
			// The boundary the dust rule must not swallow: a RAW zero pair at this layer can only be user-written free
			// (discovery maps the server's 0/0 no-pricing stamp to undefined before registration), so it keeps the free
			// label and the low badge - the zeroPair carve-out in pricingFromCosts.
			const { infos } = buildModelInfos(
				[
					{
						id: "free",
						shape: deploymentShape({
							provider: "openai",
							status: "ok",
							input_cost_per_token: 0,
							output_cost_per_token: 0,
						}),
					},
				],
				{ id: "srv1", label: "Default", baseUrl: TEST_BASE_URL, apiKey: fixedHeaderValue("k") },
				1,
				() => {}
			);
			const free = expectDefined(infos[0]);
			assert.strictEqual(free.inputCost, 0);
			assert.strictEqual(free.outputCost, 0);
			assert.strictEqual(free.priceCategory, "low", "genuinely free keeps the low-cost badge");
			assert.strictEqual(free.pricing, "$0 in / $0 out per 1M tokens", "and the free display label");
		});

		test("priceCategory is always one of the four literals the host renders", async () => {
			// The host renders any other string through a capitalized "<Foo> cost" fallback, so the derivation may only
			// ever emit the known four.
			const KNOWN = ["low", "medium", "high", "very_high"];
			const costArb = fc.double({ min: 0, max: 1, noNaN: true, noDefaultInfinity: true });
			await fc.assert(
				fc.property(costArb, costArb, (inputPerToken, outputPerToken) => {
					const { infos } = buildModelInfos(
						[
							{
								id: "m",
								shape: deploymentShape({
									provider: "openai",
									status: "ok",
									input_cost_per_token: inputPerToken,
									output_cost_per_token: outputPerToken,
								}),
							},
						],
						{ id: "srv1", label: "Default", baseUrl: TEST_BASE_URL, apiKey: fixedHeaderValue("k") },
						1,
						() => {}
					);
					const info = expectDefined(infos[0]);
					if (info.priceCategory !== undefined) {
						assert.ok(KNOWN.includes(info.priceCategory), `unknown category ${info.priceCategory}`);
					}
					if (info.inputCost !== undefined && info.outputCost !== undefined) {
						if (info.inputCost > 0 || info.outputCost > 0) {
							assert.ok(info.priceCategory !== undefined, "a nonzero two-sided price always derives a category");
						} else if (inputPerToken === 0 && outputPerToken === 0) {
							// The RAW zero pair at this layer can only be user-written "genuinely free": discovery's
							// serverCostsOf maps the server's 0/0 no-pricing stamp to undefined before any shape
							// reaches registration, so the zeroPair carve-out keeps the free label and badge on
							// purpose. Nightly seed 124443 caught the previous oracle asserting the opposite here
							// (#282).
							assert.strictEqual(info.priceCategory, "low", "a raw 0/0 pair prices as genuinely free");
							assert.ok(info.pricing !== undefined, "and carries the free display label");
						} else {
							// Both sides rounded to 0: sub-unit dust that slipped the raw 0/0 undeclared check must not
							// present the model as free.
							assert.ok(!("priceCategory" in info), "a rounded-0/0 pair derives no category");
							assert.ok(!("pricing" in info), "a rounded-0/0 pair derives no label");
						}
					} else {
						assert.ok(!("priceCategory" in info), "no category without both base costs");
					}
				}),
				{ numRuns: NUM_RUNS, seed: SEED }
			);
		});
	});

	suite("classification for status surfaces", () => {
		test("toLanguageModelError still maps a chat 404 to NotFound", () => {
			const err = APIError.generate(404, { error: { message: "model not found" } }, undefined, new Headers());
			const mapped = mapSdkError(
				err,
				{ surface: "chat", baseUrl: "http://litellm.test", timeoutMs: 5000 },
				isHostCancellation
			);
			const wrapped = toLanguageModelError(mapped);
			assert.ok(wrapped instanceof vscode.LanguageModelError, `expected LanguageModelError, got ${String(wrapped)}`);
			assert.strictEqual(wrapped.code, vscode.LanguageModelError.NotFound().code);
			assert.strictEqual(wrapped.cause, mapped);
		});
	});
});
