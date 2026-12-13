/**
 * The failure reports scripts/ci/nightly-fuzz-leg.ts writes (nightly-fuzz.yml uploads them, the report job files them
 * into the fuzz-nightly issue), apart from the leg script so a test can import them: the leg script runs at import.
 */
import type { PhrasingContent, RootContent } from "mdast";
import { parseLastCorpusMarker, parseLastFuzzSeedLine } from "../../src/test/fuzzSeed";

const text = (value: string): PhrasingContent => ({ type: "text", value });
const code = (value: string): PhrasingContent => ({ type: "inlineCode", value });
const heading = (value: string): RootContent => ({ type: "heading", depth: 1, children: [text(value)] });
const paragraph = (...children: PhrasingContent[]): RootContent => ({ type: "paragraph", children });
const replay = (command: string): RootContent[] => [
	paragraph(text("Replay:")),
	{ type: "code", lang: "bash", value: command },
];

/** The serializer is ESM-only and this project is CommonJS-checked, so it loads on demand. */
async function markdown(children: RootContent[]): Promise<string> {
	const { toMarkdown } = await import("mdast-util-to-markdown");
	return toMarkdown({ type: "root", children });
}

/** The unit leg's report: fast-check's shrunk counterexample is in the attached log. */
export function unitReport(leg: string, seed: string, iterations: string): Promise<string> {
	return markdown([
		heading(`Unit property suites failed (leg ${leg}, seed ${seed})`),
		...replay(`FUZZ_SEED=${seed} FUZZ_RUNS=${iterations} bun run test`),
		paragraph(
			text(
				"fast-check prints the shrunk counterexample in the attached log. Pin it as an example test next to the " +
					"failing property, or in src/test/fuzzCorpus.ts when it is a "
			),
			code("FuzzEvent[]"),
			text(" stream.")
		),
		paragraph(
			code("bun run test"),
			text(
				" also runs the unseeded webview, activation-production, and capture host-fidelity suites. If the log " +
					"blames one of those, the seed guidance above does not apply."
			)
		),
	]);
}

/**
 * The docker leg's report, read from the leg's log: the LAST seed line names the suite that logged last and the seed
 * the replay carries, and the LAST corpus marker names the file a shrunk case is pinned in. Without a marker nothing
 * is pinned, whatever the seed line says: issue #735's report told the reader to pin an event list no suite had
 * produced.
 */
export function dockerReport(report: {
	/** The matrix leg, as the workflow names it. */
	leg: string;

	/** `bun run test:docker` with the leg's label selection. */
	command: string;

	/** The iteration budgets, as FUZZ_ITERATIONS=... CONVERSATION_ITERATIONS=... MONKEY_ITERATIONS=... */
	budgets: string;

	/** The seeded row's SEED, or null on the unseeded row. */
	seed: string | null;

	/** The leg's nightly-docker.log. */
	log: string;
}): Promise<string> {
	const { leg, command, budgets, seed, log } = report;
	const last = parseLastFuzzSeedLine(log);
	const corpus = parseLastCorpusMarker(log);
	const replaySeed = last?.seed ?? seed;
	const replayBlock = replay(replaySeed === null ? command : `FUZZ_SEED=${replaySeed} ${budgets} ${command}`);
	const logged =
		last === null
			? "No suite logged its seed line."
			: `The last suite to log its seed line ran in mode ${last.mode ?? "unknown"}.`;
	const footer = paragraph(
		text("Stack logs: one timestamped "),
		code("<service>.log"),
		text(" per compose service beside this report. One missing failed to capture, see "),
		code("nightly-docker.log"),
		text(".")
	);

	if (seed === null) {
		const suites =
			last === null
				? `${logged} See the attached log for the failing suite.`
				: `${logged} The command replays it. See the attached log for the failing suite.`;
		return markdown([
			heading(`Docker leg ${leg} failed (unseeded suites)`),
			...replayBlock,
			paragraph(text(suites)),
			footer,
		]);
	}

	if (corpus !== null) {
		return markdown([
			heading(`Docker leg ${leg} failed with a shrunk case for src/test/${corpus} (seed ${replaySeed})`),
			...replayBlock,
			paragraph(
				text(
					`The log holds a minimal failing corpus entry. Pin a new case in src/test/${corpus} so it replays on every ` +
						"run. A corpus replay that failed is already pinned there. The command reproduces the failure under " +
						"the same seed with the leg's label selection, a truncated entry included. Narrow "
				),
				code("--only"),
				text(" to the failing suite's label to skip the rest.")
			),
			footer,
		]);
	}

	return markdown([
		heading(`Docker leg ${leg} failed with nothing to pin (seed ${replaySeed})`),
		...replayBlock,
		paragraph(
			text(`No suite shrank a failing case to a corpus entry, so there is nothing to pin. ${logged} The attached `),
			code("nightly-docker.log"),
			text(" is the next place to look.")
		),
		footer,
	]);
}
