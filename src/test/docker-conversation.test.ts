import * as assert from "node:assert";
import * as vscode from "vscode";
import { STACK_DEFAULTS } from "./envFile";
import { COMMAND_SIGIL } from "./fakeStack/commands";
import { PLAYBACK_MODEL } from "./fakeStack/models";
import { logFuzzSeed, resolveDockerFuzzSeed } from "./fuzzSeed";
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
	extractToolCalls,
	waitForHostModels,
} from "./hostApiHelpers";
import { expectDefined } from "./pureHelpers";

/**
 * Conversations run against gpt-5.2-mini, a single deployment so responses cannot vary by routing, and assert on
 * extracted content only because LiteLLM stamps its own created on every chunk.
 *
 *   its oracle is relational, and a directed docker test covers it -> %deployment excluded
 *   CONVERSATION_ITERATIONS (default 10) -> own knob
 *   own knob -> nightly's FUZZ_ITERATIONS=500 cannot multiply multi-round-trip conversations into the job budget
 *   FUZZ_SEED=<seed> -> reproduces a run (shared with the stream fuzzer, always logged)
 */

const BASE_URL = process.env.LITELLM_DOCKER_BASE_URL || "";
const API_KEY = process.env.LITELLM_DOCKER_API_KEY || STACK_DEFAULTS.LITELLM_MASTER_KEY;
const FAKE_URL = process.env.LITELLM_DOCKER_FAKE_URL || "";

// An explicit FUZZ_SEED reproduces exactly: one seed means one conversation walk (see src/test/fuzzSeed.ts).
const SEED = resolveDockerFuzzSeed();
const ITERATIONS = Math.max(1, Math.floor(Number(process.env.CONVERSATION_ITERATIONS)) || 10);

/** Deterministic PRNG, same family as the stream fuzzer. */
function mulberry32(seed: number): () => number {
	let state = seed >>> 0;
	return () => {
		state = (state + 0x6d2b79f5) >>> 0;
		let t = state;
		t = Math.imul(t ^ (t >>> 15), t | 1);
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

const ECHO_WORDS = ["harbor", "signal", "meadow", "circuit", "lantern", "granite", "willow", "beacon"];
const TOOL = {
	name: "get_weather",
	description: "Get the weather",
	inputSchema: { type: "object", properties: { location: { type: "string" } } },
};

interface TurnPlan {
	command: string;
	/** Assert the turn's extracted content; returns the assistant text to append to history. */
	check(parts: unknown[]): string;
}

function makeTurn(random: () => number, iteration: number, turnIndex: number, registered: string): TurnPlan {
	const roll = random();
	if (roll < 0.3) {
		const word = expectDefined(ECHO_WORDS[Math.floor(random() * ECHO_WORDS.length)]);
		const text = `${word} ${iteration}-${turnIndex}`;
		return {
			command: `${COMMAND_SIGIL}echo:${text}`,
			check(parts) {
				assert.strictEqual(extractText(parts), text, "echo must round-trip verbatim");
				return text;
			},
		};
	}
	if (roll < 0.55) {
		const words = 5 + Math.floor(random() * 40);
		const seed = Math.floor(random() * 100000);
		return {
			command: `${COMMAND_SIGIL}text:${words}:${seed}`,
			check(parts) {
				const text = extractText(parts);
				assert.strictEqual(text.trim().split(/\s+/).length, words, `${COMMAND_SIGIL}text must produce exactly n words`);
				return text;
			},
		};
	}
	if (roll < 0.75) {
		const steps = 1 + Math.floor(random() * 5);
		return {
			command: `${COMMAND_SIGIL}think:${steps}`,
			check(parts) {
				const text = extractText(parts);
				assert.strictEqual(text, `Finished thinking in ${steps} steps.`, "the closing text is fixed");
				return text;
			},
		};
	}
	return {
		command: `${COMMAND_SIGIL}play:${registered}`,
		check(parts) {
			const text = extractText(parts);
			assert.strictEqual(text, `custom body for ${registered}`, "the registered scenario plays verbatim");
			return text;
		},
	};
}

suite("Docker LiteLLM multi-turn conversations", () => {
	if (!BASE_URL) {
		test("SKIPPED: LITELLM_DOCKER_BASE_URL not set; run via `bun run test:docker`", () => {});
		return;
	}
	restoreServersSettingAfterRun();

	const label = uniqueName("Docker conversations");
	let model: vscode.LanguageModelChat;

	async function selectPlaybackModel(): Promise<vscode.LanguageModelChat> {
		const models = await waitForHostModels(
			60000,
			(candidates) => candidates.some((m) => m.id === PLAYBACK_MODEL.alias),
			`host to expose ${PLAYBACK_MODEL.alias}`
		);
		return expectDefined(models.find((m) => m.id === PLAYBACK_MODEL.alias));
	}

	/** Write the entry under the suite's label (replacing the previous one) and re-resolve the host's playback model. */
	async function serveEntry(entry: Omit<ServerSettingEntry, "label" | "baseUrl" | "auth">): Promise<void> {
		await writeServerEntry({ label, baseUrl: BASE_URL, auth: { apiKey: API_KEY }, ...entry }, 60000);
		model = await selectPlaybackModel();
	}

	suiteSetup(async function () {
		this.timeout(90000);
		await ensureActivated();
		await catalogOff();
		// The stack's ids are fixed, so a pre-existing copy of the playback model would be indistinguishable from this
		// entry's; fail fast.
		await assertIdsUnserved([PLAYBACK_MODEL.alias]);
		await serveEntry({});
	});

	async function sendTurns(
		history: vscode.LanguageModelChatMessage[],
		options: vscode.LanguageModelChatRequestOptions = {}
	): Promise<unknown[]> {
		const response = await model.sendRequest(history, options, new vscode.CancellationTokenSource().token);
		return collectStream(response);
	}

	/** The issue-report lines the extension logged so far, through the lossless test tee. */
	async function sessionLogLines(): Promise<string[]> {
		const batch = (await vscode.commands.executeCommand("litellm._test.getSessionLogs", 0)) as {
			lines: string[];
			dropped: number;
		};
		assert.strictEqual(batch.dropped, 0, "the session log tee must not have evicted lines");
		return batch.lines;
	}

	/** The urls the "Sending chat request" log lines after `from` name: the one trace of the path each request took. */
	function requestUrlsAfter(lines: readonly string[], from: number): string[] {
		const marker = "Sending chat request: ";
		return lines
			.slice(from)
			.filter((line) => line.includes(marker))
			.map((line) => {
				const payload = JSON.parse(line.slice(line.indexOf(marker) + marker.length)) as { url?: unknown };
				if (typeof payload.url !== "string") {
					throw new Error(`a request log line must carry its url: ${line}`);
				}
				return payload.url;
			});
	}

	/**
	 * The host ingests a re-served model asynchronously, so the model selected right after its entry was rewritten may
	 * still route the old way: probes with an echo until a request's logged url takes `expectedPath`, re-selecting
	 * between probes.
	 */
	async function playbackModelRoutedTo(expectedPath: string): Promise<vscode.LanguageModelChat> {
		const deadline = Date.now() + 30000;
		for (;;) {
			const candidate = await selectPlaybackModel();
			const before = (await sessionLogLines()).length;
			const probe = await candidate.sendRequest(
				[vscode.LanguageModelChatMessage.User(`${COMMAND_SIGIL}echo:route-probe`)],
				{},
				new vscode.CancellationTokenSource().token
			);
			await collectStream(probe);
			const urls = requestUrlsAfter(await sessionLogLines(), before);
			if (urls.length > 0 && urls.every((url) => url.endsWith(expectedPath))) {
				return candidate;
			}
			assert.ok(
				Date.now() < deadline,
				`timed out waiting for ${PLAYBACK_MODEL.alias} to route to ${expectedPath}, last ${JSON.stringify(urls)}`
			);
			await new Promise((resolve) => setTimeout(resolve, 500));
		}
	}

	async function runGeneratedConversations(): Promise<void> {
		// scripts/ci/nightly-fuzz-leg.ts parses this line (parseLastFuzzSeedLine) for the replay command.
		logFuzzSeed(SEED, ITERATIONS, "conversation");
		const random = mulberry32(SEED ^ 0x2545f491);

		for (let iteration = 0; iteration < ITERATIONS; iteration++) {
			const registered = `conversation-${SEED}-${iteration}`;
			const registration = await fetch(`${FAKE_URL}/_test/custom-scenario`, {
				method: "PUT",
				body: JSON.stringify({
					name: registered,
					config: {
						type: "sse",
						chunks: [
							{ choices: [{ index: 0, delta: { role: "assistant", content: `custom body for ${registered}` } }] },
							{ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] },
						],
					},
				}),
			});
			assert.ok(registration.ok, `custom-scenario registration failed: ${registration.status}`);

			const history: vscode.LanguageModelChatMessage[] = [];
			const turnCount = 1 + Math.floor(random() * 4);
			for (let turn = 0; turn < turnCount; turn++) {
				const plan = makeTurn(random, iteration, turn, registered);
				history.push(vscode.LanguageModelChatMessage.User(plan.command));
				const parts = await sendTurns(history);
				const assistantText = plan.check(parts);
				history.push(vscode.LanguageModelChatMessage.Assistant(assistantText));
			}
		}
	}

	async function runToolFlow(): Promise<void> {
		const random = mulberry32(SEED ^ 0x9e3779b9);
		const location = expectDefined(ECHO_WORDS[Math.floor(random() * ECHO_WORDS.length)]);
		const command = `${COMMAND_SIGIL}tool:get_weather {"location":"${location}"}`;

		const callTurn = await sendTurns([vscode.LanguageModelChatMessage.User(command)], { tools: [TOOL] });
		const calls = extractToolCalls(callTurn);
		assert.strictEqual(calls.length, 1);
		const call = expectDefined(calls[0]);
		assert.strictEqual(call.name, "get_weather");
		assert.deepStrictEqual(call.input, { location });

		const result = `sunny in ${location}`;
		const summaryTurn = await sendTurns(
			[
				vscode.LanguageModelChatMessage.User(command),
				new vscode.LanguageModelChatMessage(vscode.LanguageModelChatMessageRole.Assistant, [
					new vscode.LanguageModelToolCallPart(call.callId, "get_weather", { location }),
				]),
				new vscode.LanguageModelChatMessage(vscode.LanguageModelChatMessageRole.User, [
					new vscode.LanguageModelToolResultPart(call.callId, [new vscode.LanguageModelTextPart(result)]),
				]),
			],
			{ tools: [TOOL] }
		);
		assert.strictEqual(extractText(summaryTurn), `tool get_weather returned: ${result}`);
	}

	/** The pass's tests, closed by the route check: the proxy forwards a chat body either way, so only the log tells. */
	function conversationTests(expectedPath: string): void {
		let logLinesBefore = 0;

		suiteSetup(async () => {
			logLinesBefore = (await sessionLogLines()).length;
		});

		test(`runs ${ITERATIONS} generated conversations (seed ${SEED})`, async function () {
			this.timeout(Math.max(120000, ITERATIONS * 20000));
			await runGeneratedConversations();
		});

		test("the two-turn tool flow pairs the call and its result across turns", async function () {
			this.timeout(60000);
			await runToolFlow();
		});

		test(`every request of this pass went to ${expectedPath}`, async () => {
			const urls = requestUrlsAfter(await sessionLogLines(), logLinesBefore);
			assert.ok(urls.length > 0, "the pass must have logged its requests");
			const strays = urls.filter((url) => !url.endsWith(expectedPath));
			assert.deepStrictEqual(strays, [], `every request must take ${expectedPath}`);
		});
	}

	suite("over chat completions", () => {
		conversationTests("/v1/chat/completions");
	});

	suite("over the Responses API", () => {
		suiteSetup(async function () {
			this.timeout(90000);
			// The same entry with the playback model's endpoint capability flipped; LiteLLM bridges each Responses
			// request onto the fake upstream's chat completions (use_chat_completions_api in the stack config).
			await serveEntry({ models: { capabilities: { [PLAYBACK_MODEL.alias]: { endpoint: "responses" } } } });
			model = await playbackModelRoutedTo("/v1/responses");
		});

		conversationTests("/v1/responses");
	});
});
