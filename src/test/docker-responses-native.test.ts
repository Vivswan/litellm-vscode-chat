import * as assert from "node:assert";
import * as vscode from "vscode";
import { encryptedReasoningStampSchema } from "../shared/conversion/thinkingPart";
import { STACK_DEFAULTS } from "./envFile";
import { COMMAND_SIGIL } from "./fakeStack/commands";
import { NATIVE_RESPONSES_MODEL } from "./fakeStack/models";
import type { ReasoningStamp, ResponsesStats } from "./fakeStack/responses";
import { ENCRYPTED_REASONING_PREFIX } from "./fakeStack/responses";
import { logFuzzSeed, resolveDockerFuzzSeed } from "./fuzzSeed";
import { mulberry32 } from "./fuzzStream";
import { assertIdsUnserved, restoreServersSettingAfterRun, uniqueName, writeServerEntry } from "./groupApiHelpers";
import {
	catalogOff,
	collectStream,
	ensureActivated,
	extractText,
	extractThinkingParts,
	extractToolCalls,
	waitForHostModels,
} from "./hostApiHelpers";
import { expectDefined } from "./pureHelpers";

/**
 * docker-conversation.test.ts's flows once more, over gpt-5.2-mini-native: the one deployment LiteLLM forwards to the
 * fake's own /v1/responses, so the extension decodes OpenAI's event grammar here, not LiteLLM's bridge of it. The
 * closing tests prove every request took /v1/responses and that a reasoning item the fake issued came back on the
 * next turn as the extension's encrypted-reasoning replay (/_test/responses-stats).
 *
 *   the conversation generator, the tool flow, the route probe -> local copies until the shared helper lands
 *   CONVERSATION_ITERATIONS and FUZZ_SEED                     -> the same knobs as docker-conversation
 */

const BASE_URL = process.env.LITELLM_DOCKER_BASE_URL || "";
const API_KEY = process.env.LITELLM_DOCKER_API_KEY || STACK_DEFAULTS.LITELLM_MASTER_KEY;
const FAKE_URL = process.env.LITELLM_DOCKER_FAKE_URL || "";

// An explicit FUZZ_SEED reproduces exactly: one seed means one conversation walk (see src/test/fuzzSeed.ts).
const SEED = resolveDockerFuzzSeed();
const ITERATIONS = Math.max(1, Math.floor(Number(process.env.CONVERSATION_ITERATIONS)) || 10);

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

/**
 * The stamp the Responses decoder put on an empty thinking part, when the fake minted its encrypted content: the item
 * id with the encrypted_content, the pair the fake's replay counter pins.
 */
function fakeStampOf(part: unknown): ReasoningStamp[] {
	const parsed = encryptedReasoningStampSchema.safeParse((part as { metadata?: unknown }).metadata);
	if (!parsed.success || !parsed.data.encrypted_content.startsWith(ENCRYPTED_REASONING_PREFIX)) {
		return [];
	}
	return [{ id: parsed.data.id, encrypted_content: parsed.data.encrypted_content }];
}

suite("Docker LiteLLM conversations over the native Responses route", () => {
	if (!BASE_URL) {
		test("SKIPPED: LITELLM_DOCKER_BASE_URL not set; run via `bun run test:docker`", () => {});
		return;
	}
	restoreServersSettingAfterRun();

	const label = uniqueName("Docker responses native");
	const alias = NATIVE_RESPONSES_MODEL.alias;
	let model: vscode.LanguageModelChat;
	let logLinesBefore = 0;

	async function selectNativeModel(): Promise<vscode.LanguageModelChat> {
		const models = await waitForHostModels(
			60000,
			(candidates) => candidates.some((m) => m.id === alias),
			`host to expose ${alias}`
		);
		return expectDefined(models.find((m) => m.id === alias));
	}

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
	 * The host ingests a re-served model asynchronously, so the model selected right after its entry was written may
	 * still route the old way: probes with an echo until a request's logged url takes `expectedPath`, re-selecting
	 * between probes.
	 */
	async function nativeModelRoutedTo(expectedPath: string): Promise<vscode.LanguageModelChat> {
		const deadline = Date.now() + 30000;
		for (;;) {
			const candidate = await selectNativeModel();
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
				`timed out waiting for ${alias} to route to ${expectedPath}, last ${JSON.stringify(urls)}`
			);
			await new Promise((resolve) => setTimeout(resolve, 500));
		}
	}

	/** The fake's Responses counters; they only grow, so the assertions read deltas. */
	async function responsesStats(): Promise<ResponsesStats> {
		const response = await fetch(`${FAKE_URL}/_test/responses-stats`);
		assert.ok(response.ok, `GET /_test/responses-stats failed: ${response.status}`);
		return (await response.json()) as ResponsesStats;
	}

	suiteSetup(async function () {
		this.timeout(90000);
		await ensureActivated();
		await catalogOff();
		// The stack's ids are fixed, so a pre-existing copy of the native alias would be indistinguishable from this
		// entry's; fail fast.
		await assertIdsUnserved([alias]);
		// The entry's capability record names the endpoint, as docker-conversation's Responses pass does for the
		// bridged alias; what differs is the proxy's side: LiteLLM forwards this alias's requests to the fake as is.
		await writeServerEntry(
			{
				label,
				baseUrl: BASE_URL,
				auth: { apiKey: API_KEY },
				models: { capabilities: { [alias]: { endpoint: "responses" } } },
			},
			60000
		);
		model = await nativeModelRoutedTo("/v1/responses");
		logLinesBefore = (await sessionLogLines()).length;
	});

	test(`runs ${ITERATIONS} generated conversations (seed ${SEED})`, async function () {
		this.timeout(Math.max(120000, ITERATIONS * 20000));
		// The seed on the record: this label runs in nightly's unseeded leg, whose replay command carries no seed, so a
		// failing walk is replayed by hand with FUZZ_SEED=<seed>, the leg's CONVERSATION_ITERATIONS, and
		// --only docker-responses-native.
		logFuzzSeed(SEED, ITERATIONS, "conversation");
		const random = mulberry32(SEED ^ 0x2545f491);

		for (let iteration = 0; iteration < ITERATIONS; iteration++) {
			const registered = `responses-native-${SEED}-${iteration}`;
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
	});

	test("the two-turn tool flow pairs the call and its result across turns", async function () {
		this.timeout(60000);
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
	});

	test("the reasoning item the fake issued comes back on the next turn as the encrypted replay, the exact item", async function () {
		this.timeout(60000);
		const start = await responsesStats();
		const opener = `${COMMAND_SIGIL}think:2`;
		const thinkTurn = await sendTurns([vscode.LanguageModelChatMessage.User(opener)]);
		assert.strictEqual(extractText(thinkTurn), "Finished thinking in 2 steps.");
		const thinkingParts = extractThinkingParts(thinkTurn);
		const stamps = thinkingParts.flatMap(fakeStampOf);
		assert.strictEqual(stamps.length, 1, "the fake's one stamped reasoning item reaches the host as a thinking part");
		const stamp = expectDefined(stamps[0]);
		const issued = await responsesStats();
		assert.strictEqual(issued.encryptedReasoningIssued, start.encryptedReasoningIssued + 1, "the think turn issued it");

		// The host hands history back with the parts it received, thinking parts included; this plays the host. The
		// baseline is read right before the request, so the delta below is this one request's.
		const before = await responsesStats();
		const replayTurn = await sendTurns([
			vscode.LanguageModelChatMessage.User(opener),
			{
				role: vscode.LanguageModelChatMessageRole.Assistant,
				content: [...thinkingParts, new vscode.LanguageModelTextPart(extractText(thinkTurn))],
				name: undefined,
			} as vscode.LanguageModelChatMessage,
			vscode.LanguageModelChatMessage.User(`${COMMAND_SIGIL}echo:after the replay`),
		]);
		assert.strictEqual(extractText(replayTurn), "after the replay");

		const after = await responsesStats();
		assert.deepStrictEqual(after.lastReplayed, [stamp], "the echo turn carried the opener's item back, id and stamp");
		assert.strictEqual(after.encryptedReasoningReplayed, before.encryptedReasoningReplayed + 1);
		assert.strictEqual(after.encryptedReasoningForeign, before.encryptedReasoningForeign, "no foreign stamp arrived");
	});

	test("every request of this suite went to /v1/responses", async () => {
		const urls = requestUrlsAfter(await sessionLogLines(), logLinesBefore);
		assert.ok(urls.length > 0, "the suite must have logged its requests");
		const strays = urls.filter((url) => !url.endsWith("/v1/responses"));
		assert.deepStrictEqual(strays, [], "every request must take /v1/responses");
	});
});
