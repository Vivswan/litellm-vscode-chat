/**
 * The host's LanguageModelChatApiType is a proposed enum (`{ ChatCompletions: 1, Responses: 2, Messages: 3 }`), read at
 * module load behind a guard because hosts may expose proposed members through throwing getters. These pin the probe's
 * reading of each host shape and the one line per session the first serve pass logs about it.
 */
import * as assert from "node:assert";
import * as vscode from "vscode";
import { logApiTypeProbeOnce, probeApiType, resetApiTypeLogOnce } from "../../../provider/catalog/apiType";
import { applyCapabilityOverrides } from "../../../provider/catalog/capabilityOverrides";
import { EMPTY_CATALOG_LOOKUP } from "../../../shared/config/capabilityResolution";
import { ModelResolutionTable } from "../../../shared/config/resolutionTable";
import { fixedHeaderValue } from "../../../shared/util/headers";

/** The proposal's enum as TypeScript emits it: the members plus their reverse mappings. */
const PROPOSAL_ENUM = {
	1: "ChatCompletions",
	2: "Responses",
	3: "Messages",
	ChatCompletions: 1,
	Responses: 2,
	Messages: 3,
};

type LogLine = { message: string; data?: unknown };

function recorder(): { lines: LogLine[]; log: (message: string, data?: unknown) => void } {
	const lines: LogLine[] = [];
	return { lines, log: (message, data) => lines.push({ message, data }) };
}

suite("provider/catalog/apiType", () => {
	setup(() => resetApiTypeLogOnce());
	teardown(() => resetApiTypeLogOnce());

	suite("probeApiType", () => {
		test("a host exposing the proposal's enum reads as exposed, whatever number it assigned the member", () => {
			assert.deepStrictEqual(probeApiType({ LanguageModelChatApiType: PROPOSAL_ENUM }), { exposed: true });
			assert.deepStrictEqual(probeApiType({ LanguageModelChatApiType: { Responses: 7 } }), { exposed: true });
		});

		const unexposed: { name: string; host: object }[] = [
			{ name: "a host without the member", host: {} },
			{ name: "an enum without a numeric Responses member", host: { LanguageModelChatApiType: { Responses: "2" } } },
		];
		for (const { name, host } of unexposed) {
			test(`${name} reads as not exposed, with no error`, () => {
				assert.deepStrictEqual(probeApiType(host), { exposed: false });
			});
		}

		test("a throwing getter reads as not exposed and keeps the error text for the log", () => {
			const host = {};
			Object.defineProperty(host, "LanguageModelChatApiType", {
				get() {
					throw new Error("proposed API not enabled");
				},
			});
			const probe = probeApiType(host);
			assert.strictEqual(probe.exposed, false);
			assert.ok(probe.error?.includes("proposed API not enabled"), `the getter's error must survive: ${probe.error}`);
		});
	});

	suite("logApiTypeProbeOnce", () => {
		test("one line per session carrying the exposure flag, re-armed only by the reset hook", () => {
			const { lines, log } = recorder();
			logApiTypeProbeOnce(log, { exposed: true });
			logApiTypeProbeOnce(log, { exposed: true });
			assert.deepStrictEqual(lines, [{ message: "LanguageModelChatApiType probe", data: { exposed: true } }]);

			resetApiTypeLogOnce();
			logApiTypeProbeOnce(log, { exposed: false });
			assert.deepStrictEqual(lines[1], { message: "LanguageModelChatApiType probe", data: { exposed: false } });
		});

		test("a probe that threw carries the getter's error beside the flag", () => {
			const { lines, log } = recorder();
			logApiTypeProbeOnce(log, { exposed: false, error: "Error: proposed API not enabled" });
			assert.deepStrictEqual(lines, [
				{
					message: "LanguageModelChatApiType probe",
					data: { exposed: false, error: "Error: proposed API not enabled" },
				},
			]);
		});

		test("the serve pass logs the module-load probe once, even with nothing to serve", () => {
			// The expected flag is read off the same host the module read at load: a stub exposes no proposed enum, the
			// real extension host may.
			const expected = probeApiType(vscode);
			const { lines, log } = recorder();
			const server = { id: "srv1", label: "Default", baseUrl: "http://litellm.test", apiKey: fixedHeaderValue("k") };
			const opts = {
				globalCapabilities: {},
				entryCapabilities: undefined,
				catalog: EMPTY_CATALOG_LOOKUP,
				resolution: new ModelResolutionTable(),
				log,
				logAdvisory: () => {},
			};
			assert.deepStrictEqual(applyCapabilityOverrides([], server, opts), []);
			assert.deepStrictEqual(applyCapabilityOverrides([], server, opts), []);
			assert.deepStrictEqual(lines, [
				{
					message: "LanguageModelChatApiType probe",
					data: { exposed: expected.exposed, ...(expected.error !== undefined ? { error: expected.error } : {}) },
				},
			]);
		});
	});
});
