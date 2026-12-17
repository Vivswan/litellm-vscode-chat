/**
 * The VS Code build a CI job's host suites run on, resolved once per job. @vscode/test-electron asks the update
 * service once per label whether the cached Insiders build is still the latest, with no local fallback (stable has
 * one); four nights in five weeks (#651, #691, #696, #741) went red at that question with the build already on disk.
 *
 *   test-electron answers                                  -> that build, cached or freshly downloaded
 *   it fails, a complete Insiders build is still on disk   -> that build, under a warning
 *   it fails, nothing is on disk                           -> its failure (nothing to run on)
 */
import { existsSync } from "node:fs";
import path from "node:path";
import type { DownloadOptions } from "@vscode/test-electron";
// The directory-to-executable mapping is the library's and not exported; the macOS half moved in VS Code 1.110, so
// it is read from the library rather than copied.
import { insidersDownloadDirToExecutablePath, systemDefaultPlatform } from "@vscode/test-electron/out/util.js";

/** The marker test-electron writes last into a build's directory; a directory without it is a torn download. */
const COMPLETE_MARKER = "is-complete";

export interface ResolveInputs {
	/** test-electron's lookup and download; rejects when the update service did not answer. */
	readonly download: () => Promise<string>;

	/** The cached build's executable when a complete one is on disk; undefined otherwise. */
	readonly cachedExecutable: () => string | undefined;

	/** Carries the fallback to the job log. */
	readonly warn: (message: string) => void;
}

/** Where the executable came from: test-electron, or the cached Insiders build after test-electron failed. */
export interface Resolution {
	readonly executable: string;
	readonly source: "test-electron" | "cached-insiders";
}

/** Name, code, and message: Node's connect failures arrive as an AggregateError with an empty message. */
function errorText(error: unknown): string {
	if (!(error instanceof Error)) {
		return String(error);
	}

	const code = "code" in error && typeof error.code === "string" ? ` [${error.code}]` : "";
	const message = error.message === "" ? "" : `: ${error.message}`;
	return `${error.name}${code}${message}`;
}

/**
 * The complete Insiders build under `cachePath`, if any. Only `insiders` needs this: test-electron falls back to the
 * cached directories itself for stable and for the inferred default, and a pinned stable version or commit with a
 * cached directory never asks the service.
 */
export function cachedInsidersExecutable(
	cachePath: string,
	version: string | undefined,
	platform: DownloadOptions["platform"] = systemDefaultPlatform
): string | undefined {
	if (version !== "insiders") {
		return undefined;
	}

	const dir = path.join(cachePath, `vscode-${platform}-insiders`);
	if (!existsSync(path.join(dir, COMPLETE_MARKER))) {
		return undefined;
	}

	const executable = insidersDownloadDirToExecutablePath(dir, platform);
	return existsSync(executable) ? executable : undefined;
}

/** The executable to run; rejects with test-electron's failure when no cached Insiders build can stand in. */
export async function resolveBuild(inputs: ResolveInputs): Promise<Resolution> {
	try {
		return { executable: await inputs.download(), source: "test-electron" };
	} catch (error) {
		const cached = inputs.cachedExecutable();
		if (cached === undefined) {
			throw error;
		}

		inputs.warn(`VS Code build lookup failed (${errorText(error)}); running the cached Insiders build at ${cached}`);
		return { executable: cached, source: "cached-insiders" };
	}
}
