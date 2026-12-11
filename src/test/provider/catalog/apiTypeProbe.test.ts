/**
 * The host's LanguageModelChatApiType is a proposed enum (`{ ChatCompletions: 1, Responses: 2, Messages: 3 }`), read at
 * module load behind a guard because hosts may expose proposed members through throwing getters. These pin the probe's
 * reading of each host shape and the one line per session the served-model decorator logs about it.
 */
import * as assert from "node:assert";
import { mock } from "node:test";
import * as vscode from "vscode";
import { probeApiType } from "../../../provider/catalog/apiTypeProbe";
import { ServedModelDecorator } from "../../../provider/catalog/servedModels";
import { EMPTY_CATALOG_LOOKUP } from "../../../shared/config/capabilityResolution";
import { ModelResolutionTable } from "../../../shared/config/resolutionTable";

/** The proposal's enum as TypeScript emits it: the members plus their reverse mappings. */
const PROPOSAL_ENUM = {
	1: "ChatCompletions",
	2: "Responses",
	3: "Messages",
	ChatCompletions: 1,
	Responses: 2,
	Messages: 3,
};

const SERVER = { id: "srv1", label: "Default", baseUrl: "http://litellm.test" };

const NOTHING_SERVED = { infos: [], discoveredRawIds: [] };

/** A decorator over its own recorded sink, as the provider builds one per session. */
function recordingDecorator() {
	const log = mock.fn<(message: string, data?: unknown) => void>();
	const decorator = new ServedModelDecorator({
		getEntryModelCapabilities: () => undefined,
		getEntryDeclaredModels: () => undefined,
		getCatalogLookup: () => EMPTY_CATALOG_LOOKUP,
		resolution: new ModelResolutionTable(),
		log,
		logAdvisory: () => {},
	});
	return { decorator, logged: () => log.mock.calls.map((call) => call.arguments) };
}

suite("provider/catalog/apiTypeProbe", () => {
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

	test("each served-model decorator logs the module-load probe once, at its first serve pass, through its own sink", () => {
		// The expected flag is read off the same host the module read at load: a stub exposes no proposed enum, the
		// real extension host may.
		const expected = ["LanguageModelChatApiType probe", probeApiType(vscode)];

		const first = recordingDecorator();
		assert.deepStrictEqual(first.logged(), [], "construction logs nothing");
		first.decorator.decorate(NOTHING_SERVED, SERVER, undefined);
		assert.deepStrictEqual(first.logged(), [expected], "the first pass logs");
		first.decorator.decorate(NOTHING_SERVED, SERVER, undefined);
		assert.deepStrictEqual(first.logged(), [expected], "the second pass adds nothing");

		const second = recordingDecorator();
		second.decorator.decorate(NOTHING_SERVED, SERVER, undefined);
		assert.deepStrictEqual(second.logged(), [expected], "a second decorator, a new session, carries its own line");
	});
});
