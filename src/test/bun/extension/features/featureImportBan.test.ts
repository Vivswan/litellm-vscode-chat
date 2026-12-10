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
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import ts from "typescript";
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
 * Every module a file names, through TypeScript's own pre-processor: static, side-effect, re-export, literal dynamic
 * and require specifiers, plus the type-only declarations and inline import types tsc erases, because a root file
 * reaching into a feature for a type is a bridge too. A computed specifier names no module and is no bridge here.
 */
function namedModules(file: string): string[] {
	return ts.preProcessFile(readFileSync(file, "utf8"), true, true).importedFiles.map((ref) => ref.fileName);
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
		// Declaration files count too: a type reached through one is a bridge like any other.
		const rootFiles = entries
			.filter((entry) => entry.isFile() && entry.name.endsWith(".ts"))
			.map((entry) => entry.name)
			.sort();
		expect(rootFiles.length).toBeGreaterThan(1);
		// A bridge is judged by where the specifier lands, not by its spelling: "./agentTools/wiring" and
		// "../features/agentTools/wiring" are the same module.
		const importsFeatureDir = (file: string): boolean =>
			namedModules(path.join(featuresDir, file)).some((module) => {
				if (!module.startsWith(".")) {
					return false;
				}
				const target = path.resolve(featuresDir, module);
				return featureDirs.some((dir) => {
					const root = path.join(featuresDir, dir);
					// A bare "./<dir>" resolves to a sibling file of that name before the directory index, as tsc does.
					return (target === root && !existsSync(`${root}.ts`)) || target.startsWith(`${root}${path.sep}`);
				});
			});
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
