import { describe, test } from "bun:test";
import * as assert from "node:assert";
import * as fs from "node:fs";
import * as path from "node:path";
import { RELEASE, readPin } from "../../../scripts/dev/followBunPin";
import { composeEnvironment } from "../../../scripts/stack/composeCommand";
import { REPO_ROOT } from "../util/repoRoot";

/**
 * The platform-managed `.bun-version` is the one bun pin; every copy of it - the repo-owned workflows' and composite
 * actions' setup-bun steps,
 * the @types/bun stubs, the devcontainer's bun feature, the pin the stack scripts hand compose, and the bun running
 * this suite - must agree, or local, CI, and the fake stack transpile the same source differently. `bun run
 * toolchain:follow` (scripts/dev/follow-bun-pin.ts) moves the copies. A workflow the platform manages runs the
 * platform's own scripts on the platform's pin, so it is not a copy.
 */

interface WorkflowStep {
	uses?: unknown;
	with?: Record<string, unknown>;
}

function read(relative: string): string {
	return fs.readFileSync(path.join(REPO_ROOT, relative), "utf8");
}

function majorMinor(version: string): string {
	const match = RELEASE.exec(version);
	assert.ok(match, `"${version}" is not an exact major.minor.patch release`);
	return `${match[1]}.${match[2]}`;
}

const MANAGED_HEADER = "# This file is managed by Vivswan/repo-platform.";

/** The setup-bun steps of a repo-owned composite action under .github/actions: a hook the fleet runs sets up bun like a workflow does. */
function actionSetupBunSteps(dir: string): { at: string; step: WorkflowStep }[] {
	const relative = `.github/actions/${dir}/action.yml`;
	if (!fs.existsSync(path.join(REPO_ROOT, relative))) {
		return [];
	}
	const action = Bun.YAML.parse(read(relative)) as { runs?: { steps?: WorkflowStep[] } };
	return (action.runs?.steps ?? []).flatMap((step, index) =>
		typeof step.uses === "string" && step.uses.startsWith("oven-sh/setup-bun@")
			? [{ at: `${relative} runs.steps[${index}]`, step }]
			: []
	);
}

function setupBunSteps(file: string): { at: string; step: WorkflowStep }[] {
	const source = read(`.github/workflows/${file}`);
	if (source.startsWith(MANAGED_HEADER)) {
		return [];
	}
	const workflow = Bun.YAML.parse(source) as {
		jobs?: Record<string, { steps?: WorkflowStep[] }>;
	};
	const found: { at: string; step: WorkflowStep }[] = [];
	for (const [job, { steps }] of Object.entries(workflow.jobs ?? {})) {
		for (const [index, step] of (steps ?? []).entries()) {
			if (typeof step.uses === "string" && step.uses.startsWith("oven-sh/setup-bun@")) {
				found.push({ at: `.github/workflows/${file} jobs.${job}.steps[${index}]`, step });
			}
		}
	}
	return found;
}

describe("toolchain pins", () => {
	const pinned = readPin(REPO_ROOT);

	test("the running bun, @types/bun, the pin compose is handed, the devcontainer, and every repo-owned setup-bun step name the .bun-version release", () => {
		const pkg = JSON.parse(read("package.json")) as { devDependencies: Record<string, string> };
		const installedTypes = JSON.parse(read("node_modules/@types/bun/package.json")) as { version: string };
		const declaredTypes = pkg.devDependencies["@types/bun"] ?? "";

		const disagreements: string[] = [];
		if (Bun.version !== pinned) {
			disagreements.push(`running bun: ${Bun.version} (want ${pinned})`);
		}
		// @types/bun releases follow bun's major.minor; a patch offset is a stub release, not a toolchain change.
		if (!RELEASE.test(declaredTypes) || majorMinor(declaredTypes) !== majorMinor(pinned)) {
			disagreements.push(
				`package.json devDependencies @types/bun: "${declaredTypes}" (want ${majorMinor(pinned)}.x; run: bun run toolchain:follow)`
			);
		}
		if (majorMinor(installedTypes.version) !== majorMinor(pinned)) {
			disagreements.push(
				`node_modules/@types/bun: "${installedTypes.version}" (want ${majorMinor(pinned)}.x; run bun install)`
			);
		}

		// Compose reads the tag as ${BUN_VERSION}, which the stack scripts export from .bun-version: no literal to move.
		assert.match(
			read("docker/docker-compose.yml"),
			/^\s+image: docker\.io\/oven\/bun:\$\{BUN_VERSION:\?[^}]*\}-alpine$/m,
			"docker/docker-compose.yml runs the fake backend on a docker.io/oven/bun image whose tag is the BUN_VERSION variable"
		);
		const exported = composeEnvironment().BUN_VERSION;
		if (exported !== pinned) {
			disagreements.push(`scripts/stack/composeCommand.ts exports BUN_VERSION: "${exported}" (want "${pinned}")`);
		}
		const { features } = Bun.JSONC.parse(read(".devcontainer/devcontainer.json")) as {
			features?: Record<string, { version?: string }>;
		};
		const bunFeature = Object.entries(features ?? {}).find(([id]) => /\/bun:\d+$/.test(id));
		assert.ok(bunFeature, ".devcontainer/devcontainer.json declares a bun feature");
		if (bunFeature[1].version !== pinned) {
			disagreements.push(
				`.devcontainer/devcontainer.json ${bunFeature[0]} version: "${bunFeature[1].version}" (want "${pinned}"; run: bun run toolchain:follow)`
			);
		}

		const workflows = fs.readdirSync(path.join(REPO_ROOT, ".github/workflows")).filter((file) => /\.ya?ml$/.test(file));
		const actions = fs.readdirSync(path.join(REPO_ROOT, ".github/actions"));
		const steps = [...workflows.sort().flatMap(setupBunSteps), ...actions.sort().flatMap(actionSetupBunSteps)];
		assert.ok(steps.length > 0, "no setup-bun step found under .github/workflows or .github/actions");
		for (const { at, step } of steps) {
			const inputs = Object.entries(step.with ?? {}).filter(([key]) => key.startsWith("bun-version"));
			const [only] = inputs;
			if (inputs.length !== 1 || only?.[0] !== "bun-version-file" || only[1] !== ".bun-version") {
				const shown =
					inputs.map(([key, value]) => `${key}: ${JSON.stringify(value)}`).join(", ") || "(no version input)";
				disagreements.push(`${at}: ${shown} (want bun-version-file: .bun-version)`);
			}
		}

		assert.deepStrictEqual(disagreements, [], `bun pins disagree with .bun-version (${pinned})`);
	});
});
