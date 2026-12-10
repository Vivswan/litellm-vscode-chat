/**
 * Biome's noRestrictedImports matches import SPECIFIERS, so a generic features-wide override cannot except "the
 * importing file's own tree"; the ban is per-feature by necessity. What must not be per-feature is REMEMBERING it: this
 * guard derives the required overrides from the directory listing itself, so a new feature directory fails here until
 * its own ban names every sibling and every existing ban names it.
 *
 *   features                         -> may not import each other
 *   the next feature directory lands -> the ban must not fail OPEN
 */
import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import ts from "typescript";
import { namedModules } from "../../../runtimeImportGraph";
import { REPO_ROOT } from "../../../util/repoRoot";

interface BiomeOverride {
	readonly includes?: readonly string[];
	readonly linter?: {
		readonly rules?: {
			readonly style?: {
				readonly noRestrictedImports?: {
					readonly level?: string;
					readonly options?: { readonly patterns?: readonly { readonly group?: readonly string[] }[] };
				};
			};
		};
	};
}

/**
 * The repository's compiler options, so a specifier lands where they send it: a sibling `agentTools.d.ts` ahead of
 * `agentTools/index.ts`, a trailing slash to the index. A config that fails to load throws rather than letting the
 * guard run on defaults.
 */
const compilerOptions = ((): ts.CompilerOptions => {
	const read = ts.readConfigFile(path.join(REPO_ROOT, "tsconfig.json"), ts.sys.readFile);
	const parsed = ts.parseJsonConfigFileContent(read.config, ts.sys, REPO_ROOT);
	const errors = [...(read.error === undefined ? [] : [read.error]), ...parsed.errors];
	if (errors.length > 0) {
		throw new Error(errors.map((error) => ts.flattenDiagnosticMessageText(error.messageText, "\n")).join("\n"));
	}
	return parsed.options;
})();

/**
 * Where every literal specifier of a file lands, through TypeScript's own resolver; type-only forms count, because a
 * root file reaching into a feature for a type is a bridge too. A computed specifier names no module and is no bridge
 * here, and an unresolvable one lands nowhere.
 */
function resolvedImports(file: string): string[] {
	return namedModules(file, readFileSync(file, "utf8")).flatMap((spec) => {
		const resolved = ts.resolveModuleName(spec, file, compilerOptions, ts.sys).resolvedModule?.resolvedFileName;
		return resolved === undefined ? [] : [resolved];
	});
}

/** Whether `file` sits below `dir`, by path arithmetic, so the resolver's forward slashes and a Windows drive agree. */
function isInside(dir: string, file: string): boolean {
	const relative = path.relative(dir, path.resolve(file));
	if (relative === "" || path.isAbsolute(relative)) {
		return false;
	}
	// The first segment, not a prefix: a file named "..helper.ts" is inside, "../x" is not.
	return relative.split(path.sep)[0] !== "..";
}

describe("extension/features cross-feature import ban", () => {
	test("every feature directory carries a biome override banning every sibling", () => {
		const featuresDir = path.join(REPO_ROOT, "src", "extension", "features");
		const features = readdirSync(featuresDir, { withFileTypes: true })
			.filter((entry) => entry.isDirectory())
			.map((entry) => entry.name)
			.sort();
		expect(features.length).toBeGreaterThan(1);
		const biome = Bun.JSONC.parse(readFileSync(path.join(REPO_ROOT, "biome.local.jsonc"), "utf8")) as {
			overrides?: readonly BiomeOverride[];
		};
		const overrides = biome.overrides ?? [];
		for (const feature of features) {
			const override = overrides.find(
				(candidate) =>
					candidate.includes?.length === 1 && candidate.includes[0] === `src/extension/features/${feature}/**`
			);
			expect(override, `biome.local.jsonc has no override for src/extension/features/${feature}/**`).toBeDefined();
			// The right groups under a disabled rule ban nothing: the level is part of the guard, not an assumption.
			expect(
				override?.linter?.rules?.style?.noRestrictedImports?.level,
				`${feature}'s override must enforce at level "error"`
			).toBe("error");
			const groups = (override?.linter?.rules?.style?.noRestrictedImports?.options?.patterns ?? []).flatMap(
				(pattern) => pattern.group ?? []
			);
			for (const sibling of features) {
				if (sibling === feature) {
					// A ban naming the feature's OWN directory would break its internal imports; the guard refuses that
					// misconfiguration too.
					expect(groups, `${feature}'s override bans its own tree`).not.toContain(`**/${sibling}/**`);
					continue;
				}
				expect(groups, `${feature}'s override does not ban imports from ${sibling}`).toContain(`**/${sibling}/**`);
			}
		}
	});

	test("no features/-root file bridges into a feature directory", () => {
		// The features/ root sits outside every per-feature biome override, so a root file CAN import from a feature
		// tree, and one once did: a bridge teaching a second feature's commands to the first. That reachability must
		// not become a habit: everything outside features/<feature>/ reaches a feature only through its wiring module,
		// so a bridge fails here until it is a deliberate, named decision.
		const featuresDir = path.join(REPO_ROOT, "src", "extension", "features");
		const entries = readdirSync(featuresDir, { withFileTypes: true });
		const featureDirs = entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name);
		// Every TypeScript flavor the compiler accepts, declaration files included: a type reached through one is a
		// bridge like any other.
		const rootFiles = entries
			.filter((entry) => entry.isFile() && /\.[cm]?tsx?$/.test(entry.name))
			.map((entry) => entry.name)
			.sort();
		expect(rootFiles.length).toBeGreaterThan(1);
		// A bridge is judged by where the specifier lands under the repository's compiler options, not by its spelling:
		// "./agentTools/wiring" and "../features/agentTools/wiring" are one module, and a bare "./agentTools" is the
		// sibling file when one exists.
		const importsFeatureDir = (file: string): boolean =>
			resolvedImports(path.join(featuresDir, file)).some((target) =>
				featureDirs.some((dir) => isInside(path.join(featuresDir, dir), target))
			);
		const bridges = rootFiles.filter(importsFeatureDir);
		expect(bridges).toEqual([]);
	});

	test("outside the features tree, only a feature's wiring module is imported from its directory", () => {
		// The documented convention: everything outside features/<feature>/ reaches a feature only through its wiring
		// module. Biome cannot express this (the per-feature overrides govern the feature trees themselves), so this
		// leg walks every shipped source file outside the features tree and fails on any import reaching
		// features/<dir>/<module> where the module is not the wiring seam.
		const srcDir = path.join(REPO_ROOT, "src");
		const featuresDir = path.join(srcDir, "extension", "features");
		const featureDirs = readdirSync(featuresDir, { withFileTypes: true })
			.filter((entry) => entry.isDirectory())
			.map((entry) => entry.name);
		const walk = (dir: string): string[] =>
			readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
				const full = path.join(dir, entry.name);
				if (entry.isDirectory()) {
					return full === featuresDir || full.startsWith(path.join(srcDir, "test")) ? [] : walk(full);
				}
				return /\.(ts|tsx)$/.test(entry.name) ? [full] : [];
			});
		const deepImport = new RegExp(`from\\s+"[^"]*/features/(${featureDirs.join("|")})/(?!wiring")[^"]+"`);
		const offenders = walk(srcDir).filter((file) => deepImport.test(readFileSync(file, "utf8")));
		expect(offenders.map((file) => path.relative(REPO_ROOT, file))).toEqual([]);
	});
});
