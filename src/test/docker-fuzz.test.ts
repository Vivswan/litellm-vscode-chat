import * as assert from "node:assert";
import * as vscode from "vscode";
import { STACK_DEFAULTS } from "./envFile";
import { COMMAND_SIGIL } from "./fakeStack/commands";
import { NATIVE_RESPONSES_MODEL } from "./fakeStack/models";
import { NO_DISCOVERY_PREFIX } from "./fakeStack/noDiscovery";
import type { ResponsesStats } from "./fakeStack/responses";
import type { FuzzEvent } from "./fuzzCorpus";
import { FUZZ_CORPUS } from "./fuzzCorpus";
import { appliesOnResponses, generateResponsesEvents } from "./fuzzResponses";
import { corpusEntryMarker, logFuzzSeed, resolveDockerFuzzSeed } from "./fuzzSeed";
import {
	type AssembledStream,
	assemble,
	chunkOf,
	generateEvents,
	mulberry32,
	responsesExpectedText,
} from "./fuzzStream";
import {
	assertIdsUnserved,
	restoreServersSettingAfterRun,
	type ServerSettingEntry,
	uniqueName,
	writeServerEntry,
} from "./groupApiHelpers";
import {
	catalogOff,
	collectStream,
	ensureActivated,
	extractText,
	extractThinkingParts,
	extractToolCalls,
	modelRoutedTo,
	waitForHostModels,
} from "./hostApiHelpers";
import { expectDefined } from "./pureHelpers";

/**
 * The event generators and the assembly oracle live in fuzzStream.ts, shared with the in-process property
 * suites. Failures shrink to a minimal event list, fuzzCorpus.ts replays past failures first, and the seed is
 * always logged (`FUZZ_SEED=<seed> bun run test:docker` reproduces a run). The Responses targets drive the same
 * streams through the Responses decoder: the kinds the oracle covers there (fuzzResponses.ts), natively through the
 * fake's own /v1/responses and through LiteLLM's bridge of the fake's chat completions.
 */

const BASE_URL = (process.env.LITELLM_DOCKER_BASE_URL || "").replace(/\/+$/, "");
const API_KEY = process.env.LITELLM_DOCKER_API_KEY || STACK_DEFAULTS.LITELLM_MASTER_KEY;
// Trailing slashes stripped: the prefix concatenation below must not mint a double slash.
const FAKE_URL = (process.env.LITELLM_DOCKER_FAKE_URL || "").replace(/\/+$/, "");
// Explicit seeds reproduce exactly, including 0; anything unset or invalid draws a fresh pid- and time-mixed seed (see
// src/test/fuzzSeed.ts).
const SEED = resolveDockerFuzzSeed();
const ITERATIONS = Math.max(1, Math.floor(Number(process.env.FUZZ_ITERATIONS)) || 10);
const MAX_SHRINK_RUNS = 32;

/**
 * The path a target's requests take. Both Responses routes leave the extension on /v1/responses; what tells them apart
 * is the fake's side: a native request reaches the fake's own /v1/responses, a bridged one its chat completions.
 */
type Route = "chat" | "responses-native" | "responses-bridged";

/** Plays one named stream through the target's model and asserts the oracle; the target configures it once. */
type StreamRunner = (name: string, events: FuzzEvent[]) => Promise<void>;

interface FuzzTarget {
	readonly title: string;
	/** Direct-mode targets skip the proxy, so the generator adds the shapes LiteLLM would reject. */
	readonly directMode: boolean;
	readonly route: Route;
	/**
	 * The declared servers-setting entry (unique label) whose group carries the fuzzed streams. The first target that
	 * needs an entry writes it; targets sharing one (the proxy entry discovers the whole catalog into this host, so a
	 * second proxy entry would make two groups serve one id) find their model served by that write.
	 */
	readonly entry: ServerSettingEntry;
	readonly modelId: string;
	/** XORed into SEED so each target draws its own event sequences from the shared seed. */
	readonly seedSalt: number;
}

async function registerScenario(name: string, config: Record<string, unknown>): Promise<void> {
	const registered = await fetch(`${FAKE_URL}/_test/custom-scenario`, {
		method: "PUT",
		body: JSON.stringify({ name, config }),
	});
	assert.ok(registered.ok, `custom-scenario registration failed (${name}): ${registered.status}`);
}

/** The fake's Responses counters; they only grow, so the assertions read deltas. */
async function responsesStats(): Promise<ResponsesStats> {
	const response = await fetch(`${FAKE_URL}/_test/responses-stats`);
	assert.ok(response.ok, `GET /_test/responses-stats failed: ${response.status}`);
	return (await response.json()) as ResponsesStats;
}

async function runStream(
	model: vscode.LanguageModelChat,
	name: string,
	events: FuzzEvent[],
	expectedText: (assembled: AssembledStream) => string
): Promise<void> {
	const assembled = assemble(events);
	await registerScenario(name, { type: "sse", chunks: assembled.chunks });
	const response = await model.sendRequest(
		[vscode.LanguageModelChatMessage.User(`${COMMAND_SIGIL}play:${name}`)],
		{},
		new vscode.CancellationTokenSource().token
	);
	const parts = await collectStream(response);

	const text = extractText(parts);
	assert.strictEqual(text, expectedText(assembled), "text diverged");

	const calls = extractToolCalls(parts);
	assert.strictEqual(calls.length, assembled.expectedToolCalls.length, "tool call count diverged");
	const actualSorted = calls
		.map((c) => ({ name: c.name, args: c.input as Record<string, unknown> }))
		.sort((a, b) => Number(a.args.seq) - Number(b.args.seq));
	assert.deepStrictEqual(actualSorted, assembled.expectedToolCalls, "tool calls diverged");
	const ids = calls.map((c) => c.callId);
	assert.strictEqual(new Set(ids).size, ids.length, `duplicate tool call IDs: ${ids.join(", ")}`);

	// Only when the stream declares an expectation (corpus entries do): a reasoning stream that resolves with NO
	// thinking parts must fail here, or deleting reasoning extraction would leave every entry green.
	if (assembled.expectedThinking.length > 0) {
		const thinking = extractThinkingParts(parts)
			.map((part) => part.value ?? "")
			.join("");
		assert.strictEqual(thinking, assembled.expectedThinking, "thinking text diverged");
	}
}

/**
 * Shrink a failing event list to a minimal one that still fails: remove spans, halving the span size down to single
 * events, bounded by MAX_SHRINK_RUNS extra runs. A transient infrastructure failure during a candidate run counts as a
 * reproduction, so the bound also limits how far a flake can distort the minimized output. The shrinker is this
 * file's own, shared by the chat and Responses targets alike: every candidate is a round trip through the proxy and
 * the host, so fast-check's shrinking stays with the in-process suites.
 */
async function shrinkFailure(run: StreamRunner, namePrefix: string, events: FuzzEvent[]): Promise<FuzzEvent[]> {
	let current = events;
	let budget = MAX_SHRINK_RUNS;
	let step = Math.max(1, Math.floor(current.length / 2));
	while (budget > 0) {
		let shrunk = false;
		for (let start = 0; start < current.length && budget > 0; start += step) {
			const candidate = [...current.slice(0, start), ...current.slice(start + step)];
			if (candidate.length === 0) {
				continue;
			}
			budget--;
			try {
				await run(`${namePrefix}-shrink-${budget}`, candidate);
			} catch {
				current = candidate;
				shrunk = true;
				break;
			}
		}
		if (shrunk) {
			step = Math.min(step, Math.max(1, Math.floor(current.length / 2)));
		} else if (step > 1) {
			step = Math.max(1, Math.floor(step / 2));
		} else {
			break;
		}
	}
	return current;
}

async function fuzzIteration(
	run: StreamRunner,
	name: string,
	events: FuzzEvent[],
	label: string,
	mode: "proxy" | "direct"
): Promise<void> {
	try {
		await run(name, events);
	} catch (error) {
		const minimal = await shrinkFailure(run, name, events);
		const entry = { name: `<issue-ref>`, mode, events: minimal };
		const serialized = JSON.stringify(entry, null, 1);
		const detail =
			serialized.length > 12000
				? `${serialized.slice(0, 12000)}\n... (truncated; full repro via the seed)`
				: serialized;
		throw new Error(`${label}: ${String(error)}\n${corpusEntryMarker("fuzzCorpus.ts")}\n${detail}`, {
			cause: error,
		});
	}
}

/** The last chat completions body the fake received, as text: the chat-only capture a bridged request lands in. */
async function lastChatRequestText(): Promise<string> {
	const response = await fetch(`${FAKE_URL}/_test/last-request`);
	assert.ok(response.ok, `GET /_test/last-request failed: ${response.status}`);
	return JSON.stringify(await response.json());
}

/**
 * One echo through the model, then the fake's own evidence tells the upstream: a native request reaches the fake's
 * /v1/responses once and never its chat route, a bridged one the other way round (LiteLLM calls the fake's chat
 * completions for it). Without this, a deployment that lost its use_chat_completions_api would pass the bridged target
 * on the native path, since the extension logs /v1/responses either way.
 */
async function assertUpstream(model: vscode.LanguageModelChat, route: Exclude<Route, "chat">): Promise<void> {
	const probe = `upstream-probe-${route}-${SEED}`;
	const before = (await responsesStats()).requests;
	const reply = await model.sendRequest(
		[vscode.LanguageModelChatMessage.User(`${COMMAND_SIGIL}echo:${probe}`)],
		{},
		new vscode.CancellationTokenSource().token
	);
	await collectStream(reply);
	const served = (await responsesStats()).requests - before;
	const reachedChat = (await lastChatRequestText()).includes(probe);
	const native = route === "responses-native";
	assert.strictEqual(
		served,
		native ? 1 : 0,
		`the fake's /v1/responses served ${served} request(s) for one ${route} echo`
	);
	assert.strictEqual(
		reachedChat,
		!native,
		`the fake's chat completions ${reachedChat ? "received" : "never saw"} the ${route} echo`
	);
}

function fuzzSuite(target: FuzzTarget, serveEntry: (target: FuzzTarget) => Promise<void>): void {
	const responses = target.route !== "chat";
	const expectedText = responses
		? responsesExpectedText
		: (assembled: AssembledStream): string => assembled.expectedText;
	suite(target.title, () => {
		let fuzzModel: vscode.LanguageModelChat;
		const run: StreamRunner = (name, events) => runStream(fuzzModel, name, events, expectedText);

		/** The read-back of the served ids: the host exposes the target's model. */
		async function selectTargetModel(): Promise<vscode.LanguageModelChat> {
			// Single-deployment targets on purpose: responses cannot vary by routing.
			const models = await waitForHostModels(
				60000,
				(candidates) => candidates.some((m) => m.id === target.modelId),
				`host to expose ${target.modelId}`
			);
			return expectDefined(models.find((m) => m.id === target.modelId));
		}

		suiteSetup(async function () {
			this.timeout(120000);
			await ensureActivated();
			await catalogOff();
			await serveEntry(target);
			if (target.route === "chat") {
				fuzzModel = await selectTargetModel();
				return;
			}
			fuzzModel = await modelRoutedTo(selectTargetModel, "/v1/responses");
			await assertUpstream(fuzzModel, target.route);
		});

		test("replays the regression corpus", async function () {
			this.timeout(Math.max(60000, FUZZ_CORPUS.length * 5000));
			const mode = target.directMode ? "direct" : "proxy";
			for (const entry of FUZZ_CORPUS) {
				if (entry.mode !== "both" && entry.mode !== mode) {
					continue;
				}
				const events = responses ? entry.events.filter(appliesOnResponses) : entry.events;
				if (events.length === 0) {
					continue;
				}
				await fuzzIteration(run, `corpus-${entry.name}`, events, `corpus entry "${entry.name}"`, mode);
			}
		});

		test(`fuzzes ${ITERATIONS} generated streams (seed ${SEED})`, async function () {
			this.timeout(Math.max(120000, ITERATIONS * 10000));
			const mode = target.directMode ? "direct" : "proxy";
			logFuzzSeed(SEED, ITERATIONS, mode);
			const random = mulberry32(SEED ^ target.seedSalt);

			for (let iteration = 0; iteration < ITERATIONS; iteration++) {
				const events = responses
					? generateResponsesEvents(random, target.directMode)
					: generateEvents(random, target.directMode);
				await fuzzIteration(
					run,
					`fuzz-${SEED}-${iteration}`,
					events,
					`seed=${SEED} iteration=${iteration} mode=${mode}`,
					mode
				);
			}
		});

		test("cancellation mid-stream stops promptly and emits nothing afterward", async function () {
			this.timeout(60000);
			const random = mulberry32(SEED ^ 0x9e3779b9);
			const texts = Array.from({ length: 30 }, (_, i) => `slow${i} `);
			const name = `fuzz-cancel-${SEED}`;
			await registerScenario(name, {
				type: "sse-delayed",
				delayMs: 40,
				chunks: [
					chunkOf({ role: "assistant" }),
					...texts.map((text) => chunkOf({ content: text })),
					chunkOf({}, "stop"),
				],
			});

			const cancelAfter = 1 + Math.floor(random() * 5);
			const source = new vscode.CancellationTokenSource();
			const request = await fuzzModel.sendRequest(
				[vscode.LanguageModelChatMessage.User(`${COMMAND_SIGIL}play:${name}`)],
				{},
				source.token
			);
			const parts: unknown[] = [];
			const startedWaiting = Date.now();
			let partsWhenCancelled = 0;
			try {
				for await (const part of request.stream) {
					parts.push(part);
					if (parts.length === cancelAfter) {
						partsWhenCancelled = parts.length;
						source.cancel();
					}
				}
			} catch (e) {
				assert.ok(
					e instanceof vscode.CancellationError || /cancel/i.test(String(e)),
					`expected a cancellation error, got ${String(e)}`
				);
			}
			const elapsed = Date.now() - startedWaiting;
			// A stream that ended before the cancel point cancelled nothing, so the counts below would hold vacuously.
			assert.strictEqual(
				partsWhenCancelled,
				cancelAfter,
				`the stream ended after ${parts.length} parts, before the cancel`
			);
			assert.ok(parts.length < texts.length / 2, `stream must stop early: got ${parts.length} of ${texts.length}`);
			// A couple of parts may already be in flight when the cancel lands; a stream that keeps delivering
			// beyond that ignored it.
			assert.ok(
				parts.length - partsWhenCancelled <= 3,
				`stream kept emitting after cancel: ${parts.length - partsWhenCancelled} extra parts`
			);
			assert.ok(elapsed < 20000, `stream must terminate promptly after cancel, took ${elapsed}ms`);
		});
	});
}

if (!BASE_URL) {
	suite("Docker LiteLLM stream fuzzer", () => {
		test("SKIPPED: LITELLM_DOCKER_BASE_URL not set; run via `bun run test:docker`", () => {});
	});
} else {
	restoreServersSettingAfterRun();
	/** The declared fuzz target's model: created only by its entry's declared list, never listed by discovery. */
	const DECLARED_FUZZ_MODEL = "fake-declared-fuzz";
	/**
	 * The bridged Responses target's alias: a single-deployment survivor with tools on and caching off that no other
	 * target streams through (the playback alias is the chat proxy target's). Reasoning declared on, as the declared
	 * target does, since the generator emits reasoning deltas.
	 */
	const BRIDGED_RESPONSES_MODEL = "gpt-5.2-omni";
	/**
	 * The one proxy entry: it discovers the whole catalog, and its capability records send two of those models to
	 * /v1/responses, the shape a user's own entry takes. Three targets share it.
	 */
	const PROXY_ENTRY: ServerSettingEntry = {
		label: uniqueName("fuzz-proxy"),
		baseUrl: BASE_URL,
		auth: { apiKey: API_KEY },
		models: {
			capabilities: {
				[NATIVE_RESPONSES_MODEL.alias]: { endpoint: "responses" },
				[BRIDGED_RESPONSES_MODEL]: { endpoint: "responses", supports_reasoning: true },
			},
		},
	};

	const TARGETS: readonly FuzzTarget[] = [
		// Through the proxy: LiteLLM re-serializes everything, so only shapes it forwards faithfully are generated.
		{
			title: "Docker LiteLLM stream fuzzer (proxy)",
			directMode: false,
			route: "chat",
			entry: PROXY_ENTRY,
			modelId: "gpt-5.2-mini",
			seedSalt: 0,
		},
		// Directly against the fake backend (the extension treats it as a LiteLLM server via the /v1/models
		// discovery fallback): adds the shapes the proxy rejects.
		{
			title: "Docker LiteLLM stream fuzzer (direct)",
			directMode: true,
			route: "chat",
			entry: { label: uniqueName("fuzz-direct"), baseUrl: FAKE_URL, auth: { apiKey: "fake-key" } },
			modelId: "fake-mini",
			seedSalt: 0x5f375a86,
		},
		// The direct shapes through a declared model on the fake backend's no-discovery mirror: discovery cannot
		// list anything there, so every stream rides the declared-model registration and routes. Reasoning on to
		// match the direct target's fake-mini (the direct-mode generator emits reasoning deltas); everything else
		// rides the built-in floor (tools on), which is what a bare declared ID gives a model.
		{
			title: "Docker LiteLLM stream fuzzer (declared)",
			directMode: true,
			route: "chat",
			entry: {
				label: uniqueName("fuzz-declared"),
				baseUrl: `${FAKE_URL}${NO_DISCOVERY_PREFIX}`,
				auth: { apiKey: "fake-key" },
				discovery: { declared: [DECLARED_FUZZ_MODEL], expectedFailures: ["modelListing", "modelInfo"] },
				models: { capabilities: { [DECLARED_FUZZ_MODEL]: { supports_reasoning: true } } },
			},
			modelId: DECLARED_FUZZ_MODEL,
			seedSalt: 0x85ebca6b,
		},
		// Natively over /v1/responses: LiteLLM forwards this alias's requests to the fake's own route as is, so the
		// Responses decoder reads the fake's rendering of OpenAI's grammar (fakeStack/responses.ts) through a real
		// proxy. Proxy-safe shapes only: the chat chunks cross the fake's chat dispatcher before they are rendered.
		{
			title: "Docker LiteLLM stream fuzzer (responses, native)",
			directMode: false,
			route: "responses-native",
			entry: PROXY_ENTRY,
			modelId: NATIVE_RESPONSES_MODEL.alias,
			seedSalt: 0xc2b2ae35,
		},
		// Bridged: the fake speaks chat completions and LiteLLM's bridge emits its own Responses grammar, the shape
		// every deployment but the native twin takes.
		{
			title: "Docker LiteLLM stream fuzzer (responses, bridged)",
			directMode: false,
			route: "responses-bridged",
			entry: PROXY_ENTRY,
			modelId: BRIDGED_RESPONSES_MODEL,
			seedSalt: 0x27d4eb2f,
		},
	];

	/**
	 * Writes a target's entry the first time any target needs it, after the read-back that no id the entry's targets
	 * fuzz is served yet: the stack's ids are fixed, so a pre-existing copy would be indistinguishable from the entry's.
	 * A later target sharing the entry finds its model served by that write, under any Mocha filter.
	 */
	const writtenEntries = new Set<string>();
	async function serveEntry(target: FuzzTarget): Promise<void> {
		if (writtenEntries.has(target.entry.label)) {
			return;
		}
		const ids = TARGETS.filter((other) => other.entry.label === target.entry.label).map((other) => other.modelId);
		await assertIdsUnserved(ids);
		await writeServerEntry(target.entry, 60000);
		writtenEntries.add(target.entry.label);
	}

	for (const target of TARGETS) {
		fuzzSuite(target, serveEntry);
	}
}
