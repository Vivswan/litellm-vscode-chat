import type * as vscode from "vscode";
import type { ConversationFlow } from "./conversationFlows";
import { conversationFlowTests } from "./conversationFlows";
import { STACK_DEFAULTS } from "./envFile";
import { PLAYBACK_MODEL } from "./fakeStack/models";
import {
	assertIdsUnserved,
	restoreServersSettingAfterRun,
	type ServerSettingEntry,
	uniqueName,
	writeServerEntry,
} from "./groupApiHelpers";
import { catalogOff, ensureActivated, modelRoutedTo, waitForHostModels } from "./hostApiHelpers";
import { expectDefined } from "./pureHelpers";

/**
 * Conversations run against gpt-5.2-mini, a single deployment so responses cannot vary by routing, and assert on
 * extracted content only because LiteLLM stamps its own created on every chunk. The flows themselves and their knobs
 * (CONVERSATION_ITERATIONS, FUZZ_SEED) live in conversationFlows.ts, shared with the native Responses leg.
 */

const BASE_URL = process.env.LITELLM_DOCKER_BASE_URL || "";
const API_KEY = process.env.LITELLM_DOCKER_API_KEY || STACK_DEFAULTS.LITELLM_MASTER_KEY;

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

	/** Both passes play the same model under the same scenario names; only the route they must take differs. */
	function flow(expectedPath: string): ConversationFlow {
		return { model: () => model, scenarioPrefix: "conversation", expectedPath };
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

	suite("over chat completions", () => {
		conversationFlowTests(flow("/v1/chat/completions"));
	});

	suite("over the Responses API", () => {
		suiteSetup(async function () {
			this.timeout(90000);
			// The same entry with the playback model's endpoint capability flipped; LiteLLM bridges each Responses
			// request onto the fake upstream's chat completions (use_chat_completions_api in the stack config).
			await serveEntry({ models: { capabilities: { [PLAYBACK_MODEL.alias]: { endpoint: "responses" } } } });
			model = await modelRoutedTo(selectPlaybackModel, "/v1/responses");
		});

		conversationFlowTests(flow("/v1/responses"));
	});
});
