/**
 * The probe carve-out pin: a dashboard "Test model" probe sends one request on the user's click even while its feature
 * is disabled, so any enable-setting copy claiming "nothing is sent until enabled" must carve out that button for every
 * feature that carries a probe.
 *
 *   This bit the commitGeneration probe once (the probe landed, the copy kept the absolute claim)
 *     -> the rule is pinned fail-closed twice over
 *
 *   the probe list              -> read from the render fixture by TypeScript's parser (a commented-out id is trivia)
 *   the render fixture          -> pinned equal to the production probe registry by features.test.ts
 *   every withholding claim     -> must mention the button in every locale
 *   every claim-bearing feature -> must still MAKE the claim in every locale
 *   a dropped or reworded claim -> fails by name instead of passing silently
 *
 *   a claim regex that misses a translator's rephrasing -> turns the cell vacuous, which happened to three zh sentences
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";
import ts from "typescript";
import { SETTING_PROSE } from "../../../../../scripts/docs/settingsReferenceProse";
import type { SettingId } from "../../../../shared/config/settingSpec";
import { REPO_ROOT } from "../../../util/repoRoot";
import { parsedSource } from "../../syntaxWalk";

/**
 * The string elements of the first `featureProbes: [...]` array literal in a parsed module, or undefined when no
 * such property is assigned anywhere in it.
 */
function declaredProbes(node: ts.Node): string[] | undefined {
	if (
		ts.isPropertyAssignment(node) &&
		ts.isIdentifier(node.name) &&
		node.name.text === "featureProbes" &&
		ts.isArrayLiteralExpression(node.initializer)
	) {
		return node.initializer.elements.filter(ts.isStringLiteralLike).map((element) => element.text);
	}
	return ts.forEachChild(node, declaredProbes);
}

/** The shipped probe set, from the fixture features.test.ts pins to production. */
function probeFeatures(): string[] {
	const declared = declaredProbes(parsedSource(path.join(REPO_ROOT, "scripts", "dev", "renderFixtures", "shared.ts")));
	expect(declared, "the render fixture declares a featureProbes list").toBeDefined();
	return declared ?? [];
}

interface LocaleShapes {
	readonly nlsFile: string;
	readonly proseKey: "en" | "zhCn" | "zhTw";
	readonly claim: RegExp;
	readonly carveOut: RegExp;
}

const LOCALES: readonly LocaleShapes[] = [
	{
		nlsFile: "package.nls.json",
		proseKey: "en",
		claim: /no requests? (?:is|are) sent|nothing is sent|no review is sent/,
		carveOut: /Test model/,
	},
	{
		nlsFile: "package.nls.zh-cn.json",
		proseKey: "zhCn",
		claim: /不会?(?:发送|发出)任何(?:评审)?请求/,
		carveOut: /测试模型/,
	},
	{
		nlsFile: "package.nls.zh-tw.json",
		proseKey: "zhTw",
		claim: /不會?(?:送出|傳送|發送)任何(?:審查)?(?:請求|要求)/,
		carveOut: /測試模型/,
	},
];

/**
 * The per-cell rule, fail-closed on vacuity: every probe-carrying feature must still make the withholding claim in
 * this locale (a translation that drops the claim, or rewords it past the recognizer, fails here by name), and the
 * text that claims must carve out the Test model button.
 */
function assertCell(cell: string, locale: LocaleShapes, text: string): void {
	expect(
		locale.claim.test(text),
		`${cell} must carry the withholding claim (nothing is sent until enabled) in this locale`
	).toBe(true);
	expect(
		locale.carveOut.test(text),
		`${cell} claims nothing is sent until enabled but does not carve out the Test model button`
	).toBe(true);
}

describe("dashboard probe carve-out copy", () => {
	test("the fixture reader skips a quoted id inside a comment, which a text match counted as a probe (#706)", () => {
		const fixture = ts.createSourceFile(
			"fixture.ts",
			`export const state = {
	featureProbes: [
		"consultTool", // "quickFix" used to sit here
		/* "inlineCompletions", */
		"reviewComments",
	],
};`,
			ts.ScriptTarget.Latest
		);
		expect(declaredProbes(fixture)).toEqual(["consultTool", "reviewComments"]);
	});

	test("every probe-carrying feature's enable description keeps the claim and its carve-out, per locale", () => {
		const features = probeFeatures();
		expect(features.length).toBeGreaterThan(0);
		for (const locale of LOCALES) {
			const nls = JSON.parse(readFileSync(path.join(REPO_ROOT, locale.nlsFile), "utf8")) as Record<string, string>;
			for (const feature of features) {
				const description = nls[`litellm.config.${feature}.enabled.description`];
				expect(description, `${locale.nlsFile} describes ${feature}.enabled`).toBeDefined();
				if (description !== undefined) {
					assertCell(`${locale.nlsFile}: ${feature}.enabled`, locale, description);
				}
			}
		}
	});

	test("the settings-reference prose carries the same claim and carve-out per probe-carrying feature, per locale", () => {
		for (const feature of probeFeatures()) {
			const prose = SETTING_PROSE[`${feature}.enabled` as SettingId];
			expect(prose, `settingsReferenceProse declares ${feature}.enabled`).toBeDefined();
			if (prose === undefined) {
				continue;
			}
			// Per locale, not per block: an English carve-out must not satisfy the rule for a Chinese claim that lost
			// its own.
			for (const locale of LOCALES) {
				assertCell(`settingsReferenceProse (${locale.proseKey}): ${feature}.enabled`, locale, prose[locale.proseKey]);
			}
		}
	});
});
