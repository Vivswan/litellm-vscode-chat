import { describe, test } from "bun:test";
import * as assert from "node:assert";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
	DEVCONTAINER_PATH,
	followBunPin,
	followedDevcontainer,
	followedManifest,
	LOCKFILE_PATH,
	MANIFEST_PATH,
	PIN_PATH,
} from "../../../../../scripts/dev/followBunPin";
import { REPO_ROOT } from "../../../util/repoRoot";
import { CHILD_PROCESS_TIMEOUT_MS } from "../../childProcessTimeout";

/**
 * The follow script's two rewrites against the shipped files' own shapes (a renamed devcontainer feature or a moved
 * @types/bun entry would leave the script matching nothing), the move with its install and rollback over an injected
 * installer, and the CLI contract a caller stages a commit from: silent when every copy agrees, the changed paths on
 * stdout otherwise, and a refusal that names the file and writes nothing.
 */
const read = (relative: string): string => fs.readFileSync(path.join(REPO_ROOT, relative), "utf8");

/** The lines `after` changed, with the line count held: a rewrite that reflows the file is a different change. */
function changedLines(before: string, after: string): string[] {
	const was = before.split("\n");
	const now = after.split("\n");
	assert.strictEqual(now.length, was.length, "the rewrite keeps every line");
	return now.filter((line, index) => line !== was[index]);
}

describe("follow-bun-pin rewrites", () => {
	test("package.json moves @types/bun alone, and the moved text is at rest", () => {
		const text = read(MANIFEST_PATH);
		const next = followedManifest(text, "9.8.7");
		assert.ok(next);
		assert.deepStrictEqual(changedLines(text, next), ['\t\t"@types/bun": "9.8.7",']);
		assert.strictEqual(followedManifest(next, "9.8.7"), null);
	});

	test("devcontainer.json moves the live bun feature's version alone, comments kept", () => {
		const text = read(DEVCONTAINER_PATH);
		const next = followedDevcontainer(text, "9.8.7");
		assert.ok(next);
		assert.deepStrictEqual(changedLines(text, next), ['\t\t\t"version": "9.8.7"']);
		assert.strictEqual(followedDevcontainer(next, "9.8.7"), null);
	});

	test("comments around the live version, a commented-out copy, and another feature at the same version never take the move", () => {
		const text = [
			"{",
			'\t"features": {',
			'\t\t// "ghcr.io/devcontainers-extra/features/bun:1": { "version": "1.0.0" },',
			'\t\t"ghcr.io/devcontainers/features/node:1": { "version": "1.0.0" },',
			'\t\t"ghcr.io/devcontainers-extra/features/bun:1": {',
			'\t\t\t// "version": "1.0.0",',
			'\t\t\t"version": /* the pin */ "1.0.0"',
			"\t\t}",
			"\t}",
			"}",
			"",
		].join("\n");
		const next = followedDevcontainer(text, "1.2.3");
		assert.ok(next);
		assert.deepStrictEqual(changedLines(text, next), ['\t\t\t"version": /* the pin */ "1.2.3"']);
	});

	test("a file without the copy is refused, naming the file", () => {
		assert.throws(
			() => followedManifest('{\n\t"devDependencies": {}\n}\n', "1.2.3"),
			/^Error: package\.json: no @types\/bun devDependency to move$/
		);
		assert.throws(
			() => followedDevcontainer('{ "features": {} }\n', "1.2.3"),
			/^Error: \.devcontainer\/devcontainer\.json: no bun feature with a "version" to move$/
		);
	});
});

/** A lockfile as bun writes it (JSONC with trailing commas), resolving `@types/bun` at `version`. */
const lockfile = (version: string): string =>
	[
		"{",
		'  "lockfileVersion": 2,',
		'  "workspaces": {',
		'    "": {',
		'      "name": "fixture",',
		'      "devDependencies": {',
		`        "@types/bun": "${version}",`,
		"      },",
		"    },",
		"  },",
		'  "packages": {',
		`    "@types/bun": ["@types/bun@${version}", "", { "dependencies": { "bun-types": "${version}" } }, "sha512-fixture"],`,
		"  }",
		"}",
		"",
	].join("\n");

interface Fixture {
	readonly pin: string;
	readonly manifest: string;
	readonly devcontainer: string | null;
	readonly lockfile?: string;
}

/** A checkout holding the pin and its copies: package.json, the devcontainer, and the lockfile when given. */
function fixture(dir: string, copies: Fixture): void {
	fs.writeFileSync(path.join(dir, PIN_PATH), `${copies.pin}\n`);
	fs.writeFileSync(
		path.join(dir, MANIFEST_PATH),
		`{\n\t"devDependencies": {\n\t\t"@types/bun": "${copies.manifest}"\n\t}\n}\n`
	);
	fs.mkdirSync(path.join(dir, ".devcontainer"));
	const feature =
		copies.devcontainer === null
			? ""
			: `\n\t\t"ghcr.io/devcontainers-extra/features/bun:1": {\n\t\t\t"version": "${copies.devcontainer}"\n\t\t}\n\t`;
	fs.writeFileSync(path.join(dir, DEVCONTAINER_PATH), `{\n\t// the feature\n\t"features": {${feature}}\n}\n`);
	if (copies.lockfile !== undefined) {
		fs.writeFileSync(path.join(dir, LOCKFILE_PATH), lockfile(copies.lockfile));
	}
}

/** Every file of the checkout, an absent one as null, so a rollback is checked byte for byte. */
function snapshot(dir: string): Record<string, string | null> {
	return Object.fromEntries(
		[PIN_PATH, MANIFEST_PATH, DEVCONTAINER_PATH, LOCKFILE_PATH].map((relative) => {
			const file = path.join(dir, relative);
			return [relative, fs.existsSync(file) ? fs.readFileSync(file, "utf8") : null];
		})
	);
}

/** An installer that writes the lockfile at the version package.json declares, as bun would, counting its calls. */
function fakeInstaller(): { install: (root: string) => void; calls: number } {
	const installer = {
		calls: 0,
		install: (root: string): void => {
			installer.calls += 1;
			const manifest = JSON.parse(fs.readFileSync(path.join(root, MANIFEST_PATH), "utf8")) as {
				devDependencies: Record<string, string>;
			};
			fs.writeFileSync(path.join(root, LOCKFILE_PATH), lockfile(manifest.devDependencies["@types/bun"] ?? ""));
		},
	};
	return installer;
}

// The deadline on each: the audit in childProcessTimeoutCoverage.test.ts reads the call graph, where followBunPin reaches
// the real installer's spawn, whatever the test injects.
describe("followBunPin with the installer injected", () => {
	test(
		"both copies and the lockfile move, in the order written",
		() => {
			using dir = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "follow-bun-pin-"));
			fixture(dir.path, { pin: "1.2.3", manifest: "1.0.0", devcontainer: "1.0.0", lockfile: "1.0.0" });
			const before = snapshot(dir.path);
			const installer = fakeInstaller();
			assert.deepStrictEqual(followBunPin(dir.path, installer.install), {
				pinned: "1.2.3",
				changed: [MANIFEST_PATH, DEVCONTAINER_PATH, LOCKFILE_PATH],
			});
			assert.strictEqual(installer.calls, 1);
			// The installer read the manifest already at the pin: every copy carries it, byte for byte as expected.
			assert.deepStrictEqual(snapshot(dir.path), {
				...before,
				[MANIFEST_PATH]: before[MANIFEST_PATH]?.replace('"@types/bun": "1.0.0"', '"@types/bun": "1.2.3"'),
				[DEVCONTAINER_PATH]: before[DEVCONTAINER_PATH]?.replace('"version": "1.0.0"', '"version": "1.2.3"'),
				[LOCKFILE_PATH]: lockfile("1.2.3"),
			});
		},
		CHILD_PROCESS_TIMEOUT_MS
	);

	test(
		"a lockfile behind the pin installs even when package.json already follows",
		() => {
			using dir = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "follow-bun-pin-"));
			fixture(dir.path, { pin: "1.2.3", manifest: "1.2.3", devcontainer: "1.2.3", lockfile: "1.0.0" });
			const installer = fakeInstaller();
			assert.deepStrictEqual(followBunPin(dir.path, installer.install), { pinned: "1.2.3", changed: [LOCKFILE_PATH] });
			assert.strictEqual(installer.calls, 1);
		},
		CHILD_PROCESS_TIMEOUT_MS
	);

	test(
		"a failed install puts every file back, lockfile included, and the next run does the whole move",
		() => {
			using dir = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "follow-bun-pin-"));
			fixture(dir.path, { pin: "1.2.3", manifest: "1.0.0", devcontainer: "1.0.0", lockfile: "1.0.0" });
			const before = snapshot(dir.path);
			const failing = (root: string): void => {
				// As bun does when a lifecycle script fails: the lockfile is saved first.
				fs.writeFileSync(path.join(root, LOCKFILE_PATH), lockfile("1.2.3"));
				throw new Error("bun install failed: exit 1");
			};
			assert.throws(() => followBunPin(dir.path, failing), /^Error: bun install failed: exit 1$/);
			assert.deepStrictEqual(snapshot(dir.path), before);

			const installer = fakeInstaller();
			assert.deepStrictEqual(followBunPin(dir.path, installer.install).changed, [
				MANIFEST_PATH,
				DEVCONTAINER_PATH,
				LOCKFILE_PATH,
			]);
		},
		CHILD_PROCESS_TIMEOUT_MS
	);

	test(
		"a checkout with no lockfile gets one and reports it; an install that leaves none at the pin is refused and both copies undone",
		() => {
			using dir = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "follow-bun-pin-"));
			fixture(dir.path, { pin: "1.2.3", manifest: "1.0.0", devcontainer: "1.0.0" });
			const before = snapshot(dir.path);
			const refused = /^Error: bun install left bun\.lock without @types\/bun@1\.2\.3$/;
			assert.throws(() => followBunPin(dir.path, () => undefined), refused);
			const stale = (root: string): void => fs.writeFileSync(path.join(root, LOCKFILE_PATH), lockfile("1.0.0"));
			assert.throws(() => followBunPin(dir.path, stale), refused);
			assert.deepStrictEqual(snapshot(dir.path), before);
			assert.deepStrictEqual(followBunPin(dir.path, fakeInstaller().install).changed, [
				MANIFEST_PATH,
				DEVCONTAINER_PATH,
				LOCKFILE_PATH,
			]);
		},
		CHILD_PROCESS_TIMEOUT_MS
	);
});

/** The CLI over `dir` as its checkout, with any arguments given: it reads the current directory and takes no flags. */
function runCli(dir: string, ...args: string[]): { exitCode: number | null; stdout: string; stderr: string } {
	const result = Bun.spawnSync({
		cmd: ["bun", path.join(REPO_ROOT, "scripts", "dev", "follow-bun-pin.ts"), ...args],
		cwd: dir,
		stdout: "pipe",
		stderr: "pipe",
	});
	return { exitCode: result.exitCode, stdout: result.stdout.toString(), stderr: result.stderr.toString() };
}

/** The CLI's own installer never runs here: every fixture is at the pin, or refused before the install. */
describe("follow-bun-pin CLI", () => {
	test(
		"every copy at the pin: nothing on stdout, exit 0, nothing written",
		() => {
			using dir = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "follow-bun-pin-"));
			fixture(dir.path, { pin: "1.2.3", manifest: "1.2.3", devcontainer: "1.2.3", lockfile: "1.2.3" });
			const before = snapshot(dir.path);
			const run = runCli(dir.path);
			assert.strictEqual(run.exitCode, 0, run.stderr);
			assert.strictEqual(run.stdout, "");
			assert.deepStrictEqual(snapshot(dir.path), before);
		},
		CHILD_PROCESS_TIMEOUT_MS
	);

	test(
		"a devcontainer behind the pin is moved and named on stdout, the rest untouched",
		() => {
			using dir = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "follow-bun-pin-"));
			fixture(dir.path, { pin: "1.2.3", manifest: "1.2.3", devcontainer: "1.0.0", lockfile: "1.2.3" });
			const before = snapshot(dir.path);
			const run = runCli(dir.path);
			assert.strictEqual(run.exitCode, 0, run.stderr);
			assert.strictEqual(run.stdout, `${DEVCONTAINER_PATH}\n`);
			assert.deepStrictEqual(snapshot(dir.path), {
				...before,
				[DEVCONTAINER_PATH]: before[DEVCONTAINER_PATH]?.replace('"version": "1.0.0"', '"version": "1.2.3"'),
			});
		},
		CHILD_PROCESS_TIMEOUT_MS
	);

	test(
		"a refusal writes nothing: a stale package.json stays when the devcontainer has no bun feature",
		() => {
			using dir = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "follow-bun-pin-"));
			fixture(dir.path, { pin: "1.2.3", manifest: "1.0.0", devcontainer: null, lockfile: "1.0.0" });
			const before = snapshot(dir.path);
			const run = runCli(dir.path);
			assert.strictEqual(run.exitCode, 1);
			assert.match(run.stderr, /^\.devcontainer\/devcontainer\.json: no bun feature with a "version" to move\n/);
			assert.strictEqual(run.stdout, "");
			assert.deepStrictEqual(snapshot(dir.path), before);
		},
		CHILD_PROCESS_TIMEOUT_MS
	);

	test(
		"a pin that is not a release is refused before anything is written",
		() => {
			using dir = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "follow-bun-pin-"));
			fixture(dir.path, { pin: "latest", manifest: "1.2.3", devcontainer: "1.2.3", lockfile: "1.2.3" });
			const before = snapshot(dir.path);
			const run = runCli(dir.path);
			assert.strictEqual(run.exitCode, 1);
			assert.match(run.stderr, /^\.bun-version: "latest" is not an exact major\.minor\.patch release\n/);
			assert.strictEqual(run.stdout, "");
			assert.deepStrictEqual(snapshot(dir.path), before);
		},
		CHILD_PROCESS_TIMEOUT_MS
	);

	test(
		"an argument is refused: the CLI runs on the current checkout alone",
		() => {
			using dir = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "follow-bun-pin-"));
			fixture(dir.path, { pin: "1.2.3", manifest: "1.0.0", devcontainer: "1.0.0", lockfile: "1.0.0" });
			const before = snapshot(dir.path);
			const run = runCli(dir.path, "--root", dir.path);
			assert.strictEqual(run.exitCode, 1);
			assert.match(run.stderr, /^toolchain:follow takes no arguments \(got --root /);
			assert.strictEqual(run.stdout, "");
			assert.deepStrictEqual(snapshot(dir.path), before);
		},
		CHILD_PROCESS_TIMEOUT_MS
	);
});
