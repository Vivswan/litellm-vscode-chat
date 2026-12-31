/**
 * The host's LanguageModelChatApiType is a proposed enum (`{ ChatCompletions: 1, Responses: 2, Messages: 3 }`), read at
 * module load behind a guard because hosts may expose proposed members through throwing getters. These pin the probe's
 * classification of each host shape and the one line per session the served-model decorator logs about it.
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
		getEntryModelParameters: () => undefined,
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
		test("a host exposing the proposal's enum classifies as exposed and carries the member's number, whatever it is", () => {
			assert.deepStrictEqual(probeApiType({ LanguageModelChatApiType: PROPOSAL_ENUM }), {
				state: "exposed",
				responses: 2,
			});
			assert.deepStrictEqual(probeApiType({ LanguageModelChatApiType: { Responses: 7 } }), {
				state: "exposed",
				responses: 7,
			});
		});

		const absent: { name: string; host: object }[] = [
			{ name: "a host without the member", host: {} },
			{ name: "an enum without a numeric Responses member", host: { LanguageModelChatApiType: { Responses: "2" } } },
		];
		for (const { name, host } of absent) {
			test(`${name} classifies as absent`, () => {
				assert.deepStrictEqual(probeApiType(host), { state: "absent" });
			});
		}

		test("a throwing getter classifies as read-failed and none of the host's error text survives into the log", () => {
			// The line reaches the public issue report, so a path or a message the host put in its error must not.
			const host = {};
			Object.defineProperty(host, "LanguageModelChatApiType", {
				get() {
					throw new Error("proposed API unavailable at /home/synthetic-user/host.js");
				},
			});
			const probe = probeApiType(host);
			assert.deepStrictEqual(probe, { state: "read-failed" });
			const rendered = JSON.stringify(probe);
			assert.ok(!rendered.includes("synthetic-user") && !rendered.includes("unavailable"), rendered);
		});
	});

	test("each served-model decorator logs the probe once, at its first serve pass, through its own sink", () => {
		// The expected classification is read off the same host the module read at load: a stub exposes no proposed
		// enum, the real extension host may.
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
