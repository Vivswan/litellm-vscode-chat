import { describe, test } from "bun:test";
import * as assert from "node:assert";
import { dockerReport } from "../../../../../scripts/ci/nightlyFuzzReport";
import { nightlyDockerArgs } from "../../../dockerTestLabels";
import { corpusEntryMarker, fuzzSeedLine } from "../../../fuzzSeed";

const BUDGETS = "FUZZ_ITERATIONS=5 CONVERSATION_ITERATIONS=5 MONKEY_ITERATIONS=5";
const command = (seeded: boolean): string => `bun run test:docker ${nightlyDockerArgs(seeded).join(" ")}`;
const fenced = (replay: string): string => `\`\`\`bash\n${replay}\n\`\`\``;

const report = (seed: string | null, log: string, leg = "docker-seeded-2"): Promise<string> =>
	dockerReport({ leg, command: command(seed !== null), budgets: BUDGETS, seed, log });

const SEEDED_REPLAY = fenced(`FUZZ_SEED=4242 ${BUDGETS} ${command(true)}`);

describe("nightly fuzz leg report", () => {
	// Issue #735: a leg whose VS Code download failed reported "mode unknown" and told the reader to pin a corpus
	// entry no suite had produced.
	test("a log with no seed line and no corpus marker has nothing to pin and points at the log", async () => {
		const text = await report(
			"4242",
			"Running the stream fuzzer...\nError: Failed to download and unzip VS Code 1.150.0\n"
		);
		assert.match(text, /^# Docker leg docker-seeded-2 failed with nothing to pin \(seed 4242\)\n/);
		assert.ok(text.includes(SEEDED_REPLAY), "the replay command carries SEED and the budgets");
		assert.match(text, /nothing to pin\. No suite logged its seed line\./);
		assert.match(text, /`nightly-docker\.log` is the next place to look/);
		assert.doesNotMatch(text, /[Cc]orpus\.ts|mode unknown/);
	});

	// A suite that logged its seed and failed outside a fuzz loop shrinks nothing, and the report assigns no cause.
	test("a seed line without a corpus marker names the last suite and still pins nothing", async () => {
		const text = await report("4242", `${fuzzSeedLine(4242, 5, "conversation")}\n1 failing\n`);
		assert.match(text, /^# Docker leg docker-seeded-2 failed with nothing to pin \(seed 4242\)\n/);
		assert.match(text, /ran in mode conversation\./);
		assert.doesNotMatch(text, /[Cc]orpus\.ts/);
	});

	// The pin instruction names the file the fuzzer's own failure report names.
	test("a corpus marker names the file to pin in, with or without a seed line", async () => {
		const walk = [fuzzSeedLine(4242, 5, "monkey"), "1 failing", corpusEntryMarker("monkeyCorpus.ts"), "{}", ""];
		const walkText = await report("4242", walk.join("\n"));
		assert.match(
			walkText,
			/^# Docker leg docker-seeded-2 failed with a shrunk case for src\/test\/monkeyCorpus\.ts \(seed 4242\)\n/
		);
		assert.ok(walkText.includes(SEEDED_REPLAY));
		assert.match(walkText, /Pin a new case in src\/test\/monkeyCorpus\.ts so it replays/);

		// The corpus replay runs before the stream fuzzer logs its seed, so a regression there has a marker and no
		// seed line.
		const replayed = await report("4242", ["1 failing", corpusEntryMarker("fuzzCorpus.ts"), "{}", ""].join("\n"));
		assert.match(
			replayed,
			/^# Docker leg docker-seeded-2 failed with a shrunk case for src\/test\/fuzzCorpus\.ts \(seed 4242\)\n/
		);
	});

	// The unseeded row's native Responses walks draw a seed too; a replay without it would draw a fresh one.
	test("the unseeded row replays a logged seed and carries none otherwise", async () => {
		const plain = await report(null, "1 failing\n", "docker-unseeded");
		assert.match(plain, /^# Docker leg docker-unseeded failed \(unseeded suites\)\n/);
		assert.ok(plain.includes(fenced(command(false))), "the replay is the bare unseeded command");
		assert.match(plain, /No suite logged its seed line\. See the attached log/);

		const text = await report(null, `${fuzzSeedLine(777, 5, "conversation")}\n1 failing\n`, "docker-unseeded");
		assert.ok(
			text.includes(fenced(`FUZZ_SEED=777 ${BUDGETS} ${command(false)}`)),
			"the replay carries the logged seed"
		);
		assert.match(text, /ran in mode conversation\. The command replays it/);
	});
});
