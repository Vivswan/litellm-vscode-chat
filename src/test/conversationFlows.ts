/**
 * The conversation flows both docker suites run, each over the model it serves: the generated multi-turn walks, the
 * two-turn tool flow, and the route check that closes them. A suite keeps its own setup (the entry, the route probe)
 * and its route-specific assertions, so a branch or assertion added here reaches both legs.
 *
 *   CONVERSATION_ITERATIONS (default 10) -> own knob: nightly's FUZZ_ITERATIONS=500 cannot multiply multi-round-trip
 *                                           conversations into the job budget
 *   FUZZ_SEED=<seed>                     -> reproduces a walk (shared with the stream fuzzer, always logged)
 *   %deployment                          -> excluded: its oracle is relational, and a directed docker test covers it
 */

import * as assert from "node:assert";
import * as vscode from "vscode";
import { COMMAND_SIGIL } from "./fakeStack/commands";
import { logFuzzSeed, resolveDockerFuzzSeed } from "./fuzzSeed";
import { mulberry32 } from "./fuzzStream";
import { collectStream, extractText, extractToolCalls, requestUrlsAfter, sessionLogLines } from "./hostApiHelpers";
import { expectDefined } from "./pureHelpers";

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

/** What a suite serves the flows: which model answers, how its scenarios are named, and the path its requests take. */
export interface ConversationFlow {
	/** Read per turn: the suite's setup resolves the model after these tests are registered. */
	model(): vscode.LanguageModelChat;
	/** Names the custom scenario each walk registers, `${scenarioPrefix}-${seed}-${iteration}`. */
	scenarioPrefix: string;
	/** The path every request of the flows takes, as the "Sending chat request" log lines record it. */
	expectedPath: string;
}

interface TurnPlan {
	command: string;
	/** Assert the turn's extracted content; returns the assistant text to append to history. */
	check(parts: unknown[]): string;
}

/** One turn through the model: the history sent once, every streamed part collected. */
export async function sendTurn(
	model: vscode.LanguageModelChat,
	history: vscode.LanguageModelChatMessage[],
	options: vscode.LanguageModelChatRequestOptions = {}
): Promise<unknown[]> {
	const response = await model.sendRequest(history, options, new vscode.CancellationTokenSource().token);
	return collectStream(response);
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

async function runGeneratedConversations(flow: ConversationFlow): Promise<void> {
	// scripts/ci/nightly-fuzz-leg.ts parses this line (parseLastFuzzSeedLine) for the replay command. The seed is on
	// the record in nightly's unseeded leg too, whose replay command carries none: a failing walk is replayed by hand
	// with FUZZ_SEED=<seed>, the leg's CONVERSATION_ITERATIONS, and --only <the suite's label>.
	logFuzzSeed(SEED, ITERATIONS, "conversation");
	const random = mulberry32(SEED ^ 0x2545f491);

	for (let iteration = 0; iteration < ITERATIONS; iteration++) {
		const registered = `${flow.scenarioPrefix}-${SEED}-${iteration}`;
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
			const parts = await sendTurn(flow.model(), history);
			const assistantText = plan.check(parts);
			history.push(vscode.LanguageModelChatMessage.Assistant(assistantText));
		}
	}
}

async function runToolFlow(flow: ConversationFlow): Promise<void> {
	const random = mulberry32(SEED ^ 0x9e3779b9);
	const location = expectDefined(ECHO_WORDS[Math.floor(random() * ECHO_WORDS.length)]);
	const command = `${COMMAND_SIGIL}tool:get_weather {"location":"${location}"}`;

	const callTurn = await sendTurn(flow.model(), [vscode.LanguageModelChatMessage.User(command)], { tools: [TOOL] });
	const calls = extractToolCalls(callTurn);
	assert.strictEqual(calls.length, 1);
	const call = expectDefined(calls[0]);
	assert.strictEqual(call.name, "get_weather");
	assert.deepStrictEqual(call.input, { location });

	const result = `sunny in ${location}`;
	const summaryTurn = await sendTurn(
		flow.model(),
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

/**
 * Registers the flows' tests in the calling suite: the walks, the tool flow, then the route check. The check reads the
 * "Sending chat request" log lines the extension wrote since this function's own setup ran, so every caller pins its
 * expectedPath against the URL the extension chose, not against what the fake received.
 *
 *   hooks run in registration order     -> a suite registers its setup first, and the route probe's requests stay out
 *   a test registered before this call  -> runs before the check and is covered by it
 */
export function conversationFlowTests(flow: ConversationFlow): void {
	let logLinesBefore = 0;

	suiteSetup(async () => {
		logLinesBefore = (await sessionLogLines()).length;
	});

	test(`runs ${ITERATIONS} generated conversations (seed ${SEED})`, async function () {
		this.timeout(Math.max(120000, ITERATIONS * 20000));
		await runGeneratedConversations(flow);
	});

	test("the two-turn tool flow carries the call's result back as the next turn's summary", async function () {
		this.timeout(60000);
		await runToolFlow(flow);
	});

	test(`every request of this pass went to ${flow.expectedPath}`, async () => {
		const urls = requestUrlsAfter(await sessionLogLines(), logLinesBefore);
		assert.ok(urls.length > 0, "the pass must have logged its requests");
		const strays = urls.filter((url) => !url.endsWith(flow.expectedPath));
		assert.deepStrictEqual(strays, [], `every request must take ${flow.expectedPath}`);
	});
}
