/**
 * Helpers for suites that drive the extension through the real VS Code LM API (vscode.lm.selectChatModels /
 * model.sendRequest): the host-fidelity suite and the docker-stack suites.
 */

import * as assert from "node:assert";
import { setTimeout as sleep } from "node:timers/promises";
import * as vscode from "vscode";
import { OPENROUTER_MODELS_URL } from "../shared/config/openRouterCatalog";
import { type BooleanSettingId, CONFIG_SECTION } from "../shared/config/settingSpec";
import { COMMAND_SIGIL } from "./fakeStack/commands";

export const OPENROUTER_CATALOG_SETTING_ID = "models.openRouterCatalog" satisfies BooleanSettingId;

/**
 * The host ingests refreshed model lists asynchronously and offers no completion signal, so polling
 * vscode.lm.selectChatModels is the only way to observe propagation.
 */
export async function waitForHostModels(
	timeoutMs: number,
	acceptModels: (models: vscode.LanguageModelChat[]) => boolean,
	expectedDescription: string
): Promise<vscode.LanguageModelChat[]> {
	const deadline = Date.now() + timeoutMs;
	let lastIds: string[] = [];

	while (Date.now() < deadline) {
		const models = await vscode.lm.selectChatModels({ vendor: "litellm" });
		lastIds = models.map((model) => model.id);
		if (acceptModels(models)) {
			return models;
		}
		await sleep(200);
	}

	throw new Error(
		`Timeout (${timeoutMs}ms) waiting for ${expectedDescription}. Last model IDs: ${
			lastIds.length > 0 ? lastIds.join(", ") : "(none)"
		}`
	);
}

/** The LanguageModelThinkingPart class, when the host exposes it (proposed API, possibly behind a throwing getter). */
export function getThinkingPartClass(): (new (...args: never[]) => object) | undefined {
	try {
		const ctor: unknown = Reflect.get(vscode, "LanguageModelThinkingPart");
		return typeof ctor === "function" ? (ctor as new (...args: never[]) => object) : undefined;
	} catch {
		return undefined;
	}
}

export function extractThinkingParts(parts: unknown[]): Array<{ value?: string }> {
	const thinkingPartClass = getThinkingPartClass();
	if (!thinkingPartClass) {
		return [];
	}
	return parts.filter((p) => p instanceof thinkingPartClass) as Array<{ value?: string }>;
}

export async function collectStream(response: vscode.LanguageModelChatResponse): Promise<unknown[]> {
	const parts: unknown[] = [];
	for await (const part of response.stream) {
		parts.push(part);
	}
	return parts;
}

export function extractText(parts: unknown[]): string {
	return parts
		.filter((p) => p instanceof vscode.LanguageModelTextPart)
		.map((p) => (p as vscode.LanguageModelTextPart).value)
		.join("");
}

export function extractToolCalls(parts: unknown[]): vscode.LanguageModelToolCallPart[] {
	return parts.filter((p) => p instanceof vscode.LanguageModelToolCallPart) as vscode.LanguageModelToolCallPart[];
}

export async function ensureActivated(): Promise<void> {
	const ext = vscode.extensions.getExtension("vivswan.litellm-vscode-chat");
	assert.ok(ext, "Extension not found; check publisher.name in package.json");
	if (!ext.isActive) {
		await ext.activate();
	}
}

/**
 * The docker and host-fidelity suites assert what the SERVER declares, but the fake stack's realistic model names
 * suffix-match real OpenRouter catalog entries whenever a catalog artifact is present, and that artifact legitimately
 * differs between checkouts, CI, and the packaged VSIX. Call this from suiteSetup beside ensureActivated; a suite that
 * wants catalog behavior must opt back in and seed its own snapshot.
 */
export async function catalogOff(): Promise<void> {
	await vscode.workspace
		.getConfiguration(CONFIG_SECTION)
		.update(OPENROUTER_CATALOG_SETTING_ID, false, vscode.ConfigurationTarget.Global);
}

/**
 * The catalog store arms a refresh 60 seconds after activation and the extension host shares the runner's fetch, so a
 * slow suite would otherwise race a live snapshot against its controlled catalog state.
 */
export function blockCatalogNetwork(): vscode.Disposable {
	const realFetch = globalThis.fetch;
	globalThis.fetch = ((input: string | URL | Request, init?: RequestInit) => {
		const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
		if (url === OPENROUTER_MODELS_URL) {
			return Promise.resolve(new Response("catalog network is blocked by the test suite", { status: 503 }));
		}
		return realFetch(input, init);
	}) as typeof globalThis.fetch;
	return {
		dispose: () => {
			globalThis.fetch = realFetch;
		},
	};
}

/**
 * Every issue-report log line of this session, through the test tee, which carries every error snapshot's public
 * rendering too. The read asserts the tee dropped nothing, so a line absent from it was never logged.
 */
export async function sessionLogLines(): Promise<string[]> {
	const batch = (await vscode.commands.executeCommand("litellm._test.getSessionLogs", 0)) as {
		lines: string[];
		dropped: number;
	};
	assert.strictEqual(batch.dropped, 0, "the session log tee must not have evicted lines");
	return batch.lines;
}

/** The urls the "Sending chat request" log lines after `from` name: the one trace of the path each request took. */
export function requestUrlsAfter(lines: readonly string[], from: number): string[] {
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
 * The host ingests a re-served model asynchronously, so a model selected right after its entry was rewritten may still
 * route the old way: probes with an echo until a request's logged url takes `expectedPath`, re-selecting between probes.
 */
export async function modelRoutedTo(
	select: () => Promise<vscode.LanguageModelChat>,
	expectedPath: string
): Promise<vscode.LanguageModelChat> {
	const deadline = Date.now() + 30000;
	for (;;) {
		const candidate = await select();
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
			`timed out waiting for a model routed to ${expectedPath}, last ${JSON.stringify(urls)}`
		);
		await sleep(500);
	}
}
