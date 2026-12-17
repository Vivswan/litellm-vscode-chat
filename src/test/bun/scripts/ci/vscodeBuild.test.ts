import { describe, test } from "bun:test";
import * as assert from "node:assert";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { insidersDownloadDirToExecutablePath } from "@vscode/test-electron/out/util.js";
import { cachedInsidersExecutable, type ResolveInputs, resolveBuild } from "../../../../../scripts/ci/vscodeBuild";

/**
 * Four nightly reds (#651, #691, #696, #741) came from one update-service question, asked per label, with the Insiders
 * build already on disk. What would drift silently: a failed lookup propagating past a complete cached build, the
 * cached build running while the service was answering, or a warning that names no cause (the observed error carries
 * its code in an empty message).
 */
describe("resolveBuild", () => {
	const FRESH = "/fresh/code-insiders";
	const CACHED = "/cached/code-insiders";

	/** The connect failure as Node raised it on the runner: an empty message, the cause in the code. */
	const connectFailure = Object.assign(new AggregateError([], ""), { code: "ETIMEDOUT" });

	/** A service that answers, or fails as observed, over a cache holding `cached`. */
	function harness(answers: boolean, cached: string | undefined) {
		const warnings: string[] = [];
		const inputs: ResolveInputs = {
			download: () => (answers ? Promise.resolve(FRESH) : Promise.reject(connectFailure)),
			cachedExecutable: () => cached,
			warn: (message) => {
				warnings.push(message);
			},
		};
		return { inputs, warnings };
	}

	test("the service answers: that build, no warning", async () => {
		const { inputs, warnings } = harness(true, CACHED);

		assert.deepStrictEqual(await resolveBuild(inputs), { executable: FRESH, source: "test-electron" });
		assert.deepStrictEqual(warnings, []);
	});

	test("the lookup fails with a build cached: the cached build, under a warning naming the failure's code", async () => {
		const { inputs, warnings } = harness(false, CACHED);

		assert.deepStrictEqual(await resolveBuild(inputs), { executable: CACHED, source: "cached-insiders" });
		assert.strictEqual(warnings.length, 1);
		assert.ok(warnings[0]?.includes("ETIMEDOUT"), `the warning names the failure's code: ${warnings[0]}`);
	});

	test("the lookup fails with nothing cached: the failure propagates", async () => {
		const { inputs, warnings } = harness(false, undefined);

		await assert.rejects(resolveBuild(inputs), (error: unknown) => error === connectFailure);
		assert.deepStrictEqual(warnings, []);
	});
});

describe("cachedInsidersExecutable", () => {
	const platform = "linux-x64";

	/** One Insiders build directory under `cachePath` holding the named files; "executable" is the library's path for it. */
	function buildWith(cachePath: string, files: readonly string[]): string {
		const dir = path.join(cachePath, `vscode-${platform}-insiders`);
		const executable = insidersDownloadDirToExecutablePath(dir, platform);

		for (const file of files) {
			const target = file === "executable" ? executable : path.join(dir, file);
			fs.mkdirSync(path.dirname(target), { recursive: true });
			fs.writeFileSync(target, "");
		}

		return executable;
	}

	const cases = [
		{
			name: "a complete build with its executable is the fallback",
			files: ["is-complete", "executable"],
			version: "insiders",
			found: true,
		},
		{
			name: "a build without the completion marker is a torn download, never the fallback",
			files: ["executable"],
			version: "insiders",
			found: false,
		},
		{
			name: "a marker without the executable is no fallback",
			files: ["is-complete"],
			version: "insiders",
			found: false,
		},
		{
			name: "stable has test-electron's own fallback, so the cached Insiders build is never its answer",
			files: ["is-complete", "executable"],
			version: "stable",
			found: false,
		},
	];

	for (const c of cases) {
		test(c.name, () => {
			using cache = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "vscode-build-"));
			const executable = buildWith(cache.path, c.files);

			assert.strictEqual(cachedInsidersExecutable(cache.path, c.version, platform), c.found ? executable : undefined);
		});
	}
});
