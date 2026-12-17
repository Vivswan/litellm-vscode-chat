/**
 * Resolves the VS Code build the host suites run on and exports its executable as VSCODE_TEST_EXECUTABLE, which
 * .vscode-test.mjs hands to every label so none asks the update service for itself. The vscode-test-cache action runs
 * it right after the cache restore; vscodeBuild.ts holds the cached-build fallback and says why.
 *
 *   VSCODE_TEST_VERSION   stable, insiders, or a version, as .vscode-test.mjs reads it; empty lets test-electron
 *                         infer the build from engines.vscode, as it does for the suites
 */
import path from "node:path";
import { downloadAndUnzipVSCode } from "@vscode/test-electron";
import { exportVariable } from "./githubActions";
import { cachedInsidersExecutable, resolveBuild } from "./vscodeBuild";

async function main(): Promise<void> {
	const version = process.env.VSCODE_TEST_VERSION || undefined;
	// The cache path is test-electron's own default, spelled out so the fallback reads the directory the download
	// writes. The extension path is what test-cli passes, so the inferred build reads this extension's engines.vscode.
	const extensionDevelopmentPath = process.cwd();
	const cachePath = path.join(extensionDevelopmentPath, ".vscode-test");

	const resolution = await resolveBuild({
		download: () => downloadAndUnzipVSCode({ version, cachePath, extensionDevelopmentPath }),
		cachedExecutable: () => cachedInsidersExecutable(cachePath, version),
		warn: (message) => console.log(`::warning::${message}`),
	});

	exportVariable("VSCODE_TEST_EXECUTABLE", resolution.executable);
	console.log(`VSCODE_TEST_EXECUTABLE=${resolution.executable} (${resolution.source})`);
}

main().catch((error: unknown) => {
	console.error(error);
	process.exitCode = 1;
});
