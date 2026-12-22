/**
 * The repository's copies of the bun pin, moved to `.bun-version`: the `@types/bun` release in package.json, the
 * devcontainer's bun feature, and bun.lock through `bun install`. The pin itself is the platform's. The CLI
 * (follow-bun-pin.ts) is `bun run toolchain:follow`, by hand or as the sync's after-sync command once the registration
 * declares it; `src/test/bun/toolchainPins.test.ts` is the check. A refusal writes nothing: both rewrites are computed
 * before any write, and a failure anywhere after puts back every file the run touched, the lockfile included.
 */
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { serializeManifest } from "./manifest/write";

export const PIN_PATH = ".bun-version";
export const MANIFEST_PATH = "package.json";
export const DEVCONTAINER_PATH = ".devcontainer/devcontainer.json";
export const LOCKFILE_PATH = "bun.lock";

/** An exact major.minor.patch release, the one shape the pin and its copies take. */
export const RELEASE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;

interface Manifest {
	readonly devDependencies?: Record<string, string>;
}

interface Devcontainer {
	readonly features?: Record<string, { readonly version?: string }>;
}

interface Lockfile {
	readonly workspaces?: Record<string, { readonly devDependencies?: Record<string, string> }>;
	readonly packages?: Record<string, readonly unknown[]>;
}

export interface Followed {
	/** The pin every copy now reads. */
	readonly pinned: string;

	/** The paths moved, checkout-relative, in the order written; empty when every copy already agreed. */
	readonly changed: readonly string[];
}

/** Refreshes the lockfile and node_modules under `root`; throws when it cannot. */
export type Installer = (root: string) => void;

/** The pin as `.bun-version` spells it, refused unless it is an exact release. */
export function readPin(root: string): string {
	const pinned = fs.readFileSync(path.join(root, PIN_PATH), "utf8").trim();
	if (!RELEASE.test(pinned)) {
		throw new Error(`${PIN_PATH}: "${pinned}" is not an exact major.minor.patch release`);
	}
	return pinned;
}

/** package.json with `@types/bun` at the pin, or null when it already is. */
export function followedManifest(text: string, pinned: string): string | null {
	const manifest = JSON.parse(text) as Manifest;
	const devDependencies = manifest.devDependencies;
	if (devDependencies?.["@types/bun"] === undefined) {
		throw new Error(`${MANIFEST_PATH}: no @types/bun devDependency to move`);
	}
	if (devDependencies["@types/bun"] === pinned) {
		return null;
	}
	devDependencies["@types/bun"] = pinned;
	return serializeManifest(manifest);
}

/** The version the bun feature declares, read as JSONC, so a comment anywhere in the file is not a value. */
function bunFeatureVersion(devcontainer: Devcontainer): string {
	const feature = Object.entries(devcontainer.features ?? {}).find(([id]) => /\/bun:\d+$/.test(id));
	if (feature === undefined || feature[1].version === undefined) {
		throw new Error(`${DEVCONTAINER_PATH}: no bun feature with a "version" to move`);
	}
	return feature[1].version;
}

/**
 * devcontainer.json with the bun feature at the pin, or null when it already is. The file is JSONC and keeps its
 * comments, so the one value is replaced in place: each quoted spelling of the feature's current version is tried in
 * turn, wherever it sits, and the first whose result JSONC reads back with the feature at the pin is the live one,
 * not a comment's or another feature's.
 */
export function followedDevcontainer(text: string, pinned: string): string | null {
	const version = bunFeatureVersion(Bun.JSONC.parse(text) as Devcontainer);
	if (version === pinned) {
		return null;
	}

	const quoted = `"${version}"`;
	for (let at = text.indexOf(quoted); at !== -1; at = text.indexOf(quoted, at + 1)) {
		const next = `${text.slice(0, at)}"${pinned}"${text.slice(at + quoted.length)}`;
		if (bunFeatureVersion(Bun.JSONC.parse(next) as Devcontainer) === pinned) {
			return next;
		}
	}
	throw new Error(`${DEVCONTAINER_PATH}: the bun feature's version could not be moved in place`);
}

/**
 * Whether bun.lock both declares (the root workspace's entry) and resolves (the package's) `@types/bun` at the pin;
 * no lockfile, a missing entry, or an unreadable one does not.
 */
function lockfileAt(text: string | null, pinned: string): boolean {
	if (text === null) {
		return false;
	}
	try {
		const lockfile = Bun.JSONC.parse(text) as Lockfile;
		return (
			lockfile.workspaces?.[""]?.devDependencies?.["@types/bun"] === pinned &&
			lockfile.packages?.["@types/bun"]?.[0] === `@types/bun@${pinned}`
		);
	} catch {
		return false;
	}
}

/**
 * `bun install` under the bun running this script, its output on stderr so stdout stays the path list. HUSKY=0: the
 * install is for the lockfile and node_modules, and husky's prepare would otherwise put hooks into a clone that commits
 * without them (the platform's sync).
 */
function bunInstall(root: string): void {
	const result = spawnSync(process.execPath, ["install"], {
		cwd: root,
		env: { ...process.env, HUSKY: "0" },
		stdio: ["ignore", 2, 2],
	});
	if (result.error !== undefined || result.status !== 0) {
		throw new Error(`bun install failed: ${result.error?.message ?? `exit ${result.status ?? result.signal}`}`);
	}
}

/** Puts each named file back as it was (removed again when it did not exist); the files that would not go back. */
function restored(
	root: string,
	originals: Readonly<Record<string, string | null>>,
	relatives: readonly string[]
): string[] {
	const failures: string[] = [];
	for (const relative of relatives) {
		const original = originals[relative] ?? null;
		try {
			if (original === null) {
				fs.rmSync(path.join(root, relative), { force: true });
			} else {
				fs.writeFileSync(path.join(root, relative), original);
			}
		} catch (error) {
			failures.push(`${relative} (${error instanceof Error ? error.message : String(error)})`);
		}
	}
	return failures;
}

/**
 * Moves every copy under `root` to the pin: both rewrites, then both writes, then the install whenever package.json
 * moved or the lockfile does not resolve `@types/bun` at the pin, so a run cut short anywhere is finished by the next.
 */
export function followBunPin(root: string, install: Installer = bunInstall): Followed {
	const pinned = readPin(root);
	const at = (relative: string): string => path.join(root, relative);
	const readIfPresent = (relative: string): string | null =>
		fs.existsSync(at(relative)) ? fs.readFileSync(at(relative), "utf8") : null;
	const originals: Record<string, string | null> = {
		[MANIFEST_PATH]: fs.readFileSync(at(MANIFEST_PATH), "utf8"),
		[DEVCONTAINER_PATH]: fs.readFileSync(at(DEVCONTAINER_PATH), "utf8"),
		[LOCKFILE_PATH]: readIfPresent(LOCKFILE_PATH),
	};
	const next: Record<string, string | null> = {
		[MANIFEST_PATH]: followedManifest(originals[MANIFEST_PATH] ?? "", pinned),
		[DEVCONTAINER_PATH]: followedDevcontainer(originals[DEVCONTAINER_PATH] ?? "", pinned),
	};
	const installing = next[MANIFEST_PATH] !== null || !lockfileAt(originals[LOCKFILE_PATH] ?? null, pinned);

	// Every file this run may touch, in write order, so a failure puts back exactly those.
	const touched: string[] = [];
	const changed: string[] = [];
	try {
		for (const [relative, text] of Object.entries(next)) {
			if (text !== null) {
				touched.push(relative);
				fs.writeFileSync(at(relative), text);
				changed.push(relative);
			}
		}
		if (installing) {
			touched.push(LOCKFILE_PATH);
			install(root);
			// The postcondition is the trigger's own reading: an install that left the lockfile behind the pin is a failure.
			const lockfile = readIfPresent(LOCKFILE_PATH);
			if (!lockfileAt(lockfile, pinned)) {
				throw new Error(`bun install left ${LOCKFILE_PATH} without @types/bun@${pinned}`);
			}
			if (lockfile !== originals[LOCKFILE_PATH]) {
				changed.push(LOCKFILE_PATH);
			}
		}
		return { pinned, changed };
	} catch (error) {
		// A refusal writes nothing: what the run touched goes back, so the next run moves the copies and installs again.
		const message = error instanceof Error ? error.message : String(error);
		const failures = restored(root, originals, touched);
		throw new Error(failures.length === 0 ? message : `${message}; and putting back ${failures.join(", ")} failed`);
	}
}
