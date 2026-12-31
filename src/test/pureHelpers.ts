/**
 * Test helpers with no dependency on the vscode module or the extension host, so they load under both runners: the bun
 * tree (src/test/bun) and the Mocha extension-host suites. Helpers that need vscode, msw, or the provider runtime stay
 * in testUtils.ts.
 */
import * as assert from "node:assert";
import type { PreAttachModelInfo } from "../provider/catalog/groupModels";
import { deriveListingRowConstraints, deriveTokenConstraints } from "../provider/catalog/modelCatalog";
import type { LiteLLMProvider, ModelShape } from "../provider/catalog/schemas";
import { Logger } from "../shared/logger";
import type { Timer } from "../shared/util/timer";

/** A timer that never fires: whatever it would have done waits for another trigger or never happens. */
export const NEVER_TIMER: Timer = { set: () => () => {} };

/** A timer that fires inside set(), the synchronous case the Timer contract allows. */
export const IMMEDIATE_TIMER: Timer = {
	set: (callback) => {
		callback();
		return () => {};
	},
};

/** One arm of a FakeTimer; a fired tick counts as cancelled, so pending() lists only what can still fire. */
export interface ScheduledTick {
	callback: () => void;
	ms: number;
	cancelled: boolean;
}

/** A timer the test fires by hand, recording every arm with its delay and whether it was cancelled or fired. */
export class FakeTimer implements Timer {
	readonly scheduled: ScheduledTick[] = [];

	set(callback: () => void, ms: number): () => void {
		const entry = { callback, ms, cancelled: false };
		this.scheduled.push(entry);
		return () => {
			entry.cancelled = true;
		};
	}

	pending(): ScheduledTick[] {
		return this.scheduled.filter((entry) => !entry.cancelled);
	}

	/** Fire one tick, which is then spent; a cancelled or spent tick never fires, as a cleared timeout never does. */
	fire(tick: ScheduledTick): void {
		if (tick.cancelled) {
			return;
		}
		tick.cancelled = true;
		tick.callback();
	}

	/** Fire every currently pending tick (ticks scheduled by the firing are left pending). */
	firePending(): void {
		for (const tick of this.pending()) {
			this.fire(tick);
		}
	}
}

/**
 * Stands in for the host's LanguageModelDataPart where no VS Code runs: the constructor for bytes, the text factory
 * for the usage trailer. It is passed uncast wherever a DataPartCtor is expected, so a drift from the host's shape
 * fails typecheck.
 */
export class FakeDataPart {
	constructor(
		public data: Uint8Array,
		public mimeType: string
	) {}

	static text(value: string, mime: string): FakeDataPart {
		return new FakeDataPart(new TextEncoder().encode(value), mime);
	}
}

export function deploymentShape(provider: LiteLLMProvider): ModelShape {
	return { kind: "deployment", provider, limits: deriveTokenConstraints(provider) };
}

/** A provider-less listing entry stating no limits, with the floor fallbacks normalizeModelItem derives for it. */
export function bareShape(): ModelShape {
	return { kind: "bare", limits: deriveListingRowConstraints({}) };
}

/** A Logger over a recording sink: `lines` collects info lines and `ERROR: `-prefixed error lines. */
export function makeLogger(): { logger: Logger; lines: string[] } {
	const lines: string[] = [];
	const logger = new Logger({
		info: (message: string) => lines.push(message),
		error: (message: string) => lines.push(`ERROR: ${message}`),
	});
	return { logger, lines };
}

/**
 * assert.ok(haystack.includes(needle)) with the literal out of the guard position: CodeQL's
 * js/incomplete-url-substring-sanitization flags URL-ish string literals passed to includes() as if they were URL
 * validation, which test assertions on rendered output trip constantly. Tests stay scanned (policy: never exclude test
 * paths); the assertion shape just is not the vulnerable pattern.
 *
 *   Use these -> for any needle that resembles a host or URL
 */
export function assertContains(haystack: string, needle: string, message?: string): void {
	assert.ok(haystack.includes(needle), message ?? `expected text to contain ${JSON.stringify(needle)}: ${haystack}`);
}

export function assertOmits(haystack: string, needle: string, message?: string): void {
	assert.ok(!haystack.includes(needle), message ?? `expected text to omit ${JSON.stringify(needle)}: ${haystack}`);
}

export function assertShows(text: string, needle: string, context: string): void {
	assert.ok(text.includes(needle), `${context}, got ${text}`);
}

/** Prefix assert with the literal out of the guard position; same CodeQL rationale as assertContains. */
export function assertStartsWith(haystack: string, prefix: string, message?: string): void {
	assert.ok(
		haystack.startsWith(prefix),
		message ?? `expected text to start with ${JSON.stringify(prefix)}: ${haystack}`
	);
}

/** Suffix assert with the literal out of the guard position; same CodeQL rationale as assertContains. */
export function assertEndsWith(haystack: string, suffix: string, message?: string): void {
	assert.ok(haystack.endsWith(suffix), message ?? `expected text to end with ${JSON.stringify(suffix)}: ${haystack}`);
}

export function expectDefined<T>(value: T | undefined, message = "expected value to be defined"): T {
	assert.ok(value !== undefined, message);
	return value;
}

export function toHeaderMap(headersInit: RequestInit["headers"] | undefined): Record<string, string> {
	if (!headersInit) {
		return {};
	}
	const mapped: Record<string, string> = {};
	new Headers(headersInit).forEach((value, key) => {
		mapped[key] = value;
	});
	return mapped;
}

export type FetchMock = (url: string | URL | Request, init?: RequestInit) => Promise<Response>;

/**
 * Most suites mock the network through msw; this is the escape hatch for what msw cannot express: observing the
 * AbortSignal wired into fetch, erroring a body stream on abort, and fabricating specific error cause chains.
 */
export async function withFetch<T>(mock: FetchMock, fn: () => Promise<T>): Promise<T> {
	const originalFetch = global.fetch;
	global.fetch = mock as unknown as typeof fetch;
	try {
		return await fn();
	} finally {
		global.fetch = originalFetch;
	}
}

export function makeModelInfo(overrides: Partial<PreAttachModelInfo> = {}): PreAttachModelInfo {
	// The default raw-ID stamp follows the overridden exposed id: group mints register raw IDs, so the two agree for
	// every non-synthetic entry.
	const id = overrides.id ?? "test-model";
	return {
		id,
		name: "test-model",
		family: "litellm",
		version: "1.0.0",
		maxInputTokens: 100000,
		maxOutputTokens: 8000,
		capabilities: {},
		litellm: {
			rawModelId: id,
			supportsPromptCaching: false,
			defaultMaxTokens: 4096,
			serverDeclared: { kind: "discovered", values: {}, defaultMaxTokens: 4096 },
		},
		...overrides,
	};
}

/**
 * A /v1/model/info discovery payload registering "test-model" with the same token limits as `makeModelInfo()`. Prompt
 * caching is not advertised.
 */
export const DEFAULT_DISCOVERY_PAYLOAD = {
	data: [
		{
			model_name: "test-model",
			model_info: {
				id: "test-model",
				supports_function_calling: true,
				max_input_tokens: 100000,
				max_output_tokens: 8000,
			},
		},
	],
};
