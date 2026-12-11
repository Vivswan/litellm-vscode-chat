import * as assert from "node:assert";
import * as vscode from "vscode";
import { encryptedReasoningStampSchema } from "../shared/conversion/thinkingPart";
import { conversationFlowTests, sendTurn } from "./conversationFlows";
import { STACK_DEFAULTS } from "./envFile";
import { COMMAND_SIGIL } from "./fakeStack/commands";
import { NATIVE_RESPONSES_MODEL } from "./fakeStack/models";
import type { ReasoningStamp, ResponsesStats } from "./fakeStack/responses";
import { ENCRYPTED_REASONING_PREFIX } from "./fakeStack/responses";
import { assertIdsUnserved, restoreServersSettingAfterRun, uniqueName, writeServerEntry } from "./groupApiHelpers";
import {
	catalogOff,
	ensureActivated,
	extractText,
	extractThinkingParts,
	modelRoutedTo,
	waitForHostModels,
} from "./hostApiHelpers";
import { expectDefined } from "./pureHelpers";

/**
 * docker-conversation.test.ts's flows once more, over gpt-5.2-mini-native: the one deployment LiteLLM forwards to the
 * fake's own /v1/responses, so the extension decodes OpenAI's event grammar here, not LiteLLM's bridge of it. The
 * suite's own test proves that a reasoning item the fake issued came back on the next turn as the extension's
 * encrypted-reasoning replay (/_test/responses-stats); the shared route check proves every request took /v1/responses.
 */

const BASE_URL = process.env.LITELLM_DOCKER_BASE_URL || "";
const API_KEY = process.env.LITELLM_DOCKER_API_KEY || STACK_DEFAULTS.LITELLM_MASTER_KEY;
const FAKE_URL = process.env.LITELLM_DOCKER_FAKE_URL || "";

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

	async function selectNativeModel(): Promise<vscode.LanguageModelChat> {
		const models = await waitForHostModels(
			60000,
			(candidates) => candidates.some((m) => m.id === alias),
			`host to expose ${alias}`
		);
		return expectDefined(models.find((m) => m.id === alias));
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
		model = await modelRoutedTo(selectNativeModel, "/v1/responses");
	});

	test("the reasoning item the fake issued comes back on the next turn as the encrypted replay, the exact item", async function () {
		this.timeout(60000);
		const start = await responsesStats();
		const opener = `${COMMAND_SIGIL}think:2`;
		const thinkTurn = await sendTurn(model, [vscode.LanguageModelChatMessage.User(opener)]);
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
		const replayTurn = await sendTurn(model, [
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

	// Registered after the replay test, so the shared route check closes the suite and covers that test's requests too.
	conversationFlowTests({ model: () => model, scenarioPrefix: "responses-native", expectedPath: "/v1/responses" });
});
