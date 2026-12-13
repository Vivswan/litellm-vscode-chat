/**
 * One nightly fuzz leg (nightly-fuzz.yml): runs the family's suites under `timeout --kill-after`, tees the log, and on
 * failure writes .fuzz-failures/<leg>/report.md with the exact replay command, which the report job merges into the
 * fuzz-nightly tracking issue. Exits with the suites' own status. The timeout wrapper, not the job's timeout-minutes,
 * is what ends a hang: a job cancelled at its timeout never reaches the report.
 *
 *   unit    FUZZ_SEED and FUZZ_RUNS through `bun run test`, 15m budget
 *   docker  seeded rows: FUZZ_SEED plus --only over SEEDED_FUZZ_LABELS; the unseeded row: their skip flags, 45m budget
 */
import { spawn } from "node:child_process";
import { once } from "node:events";
import { closeSync, copyFileSync, mkdirSync, openSync, readFileSync, writeFileSync, writeSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { nightlyDockerArgs } from "../../src/test/dockerTestLabels";
import { STACK_LOG_DIR_ENV } from "../stack/stackLogs";
import { dockerReport, unitReport } from "./nightlyFuzzReport";

function env(name: string): string {
	const value = process.env[name];
	if (value === undefined) {
		throw new Error(`${name} is unset`);
	}
	return value;
}

/** Each chunk goes to the step log and the file as it arrives: the file is the report's attachment. */
async function runLogged(
	argv: readonly string[],
	extraEnv: Readonly<Record<string, string>>,
	logPath: string
): Promise<number> {
	const log = openSync(logPath, "w");
	const [command, ...args] = argv;
	const child = spawn(command as string, args, {
		env: { ...process.env, ...extraEnv },
		stdio: ["inherit", "pipe", "pipe"],
	});
	const tee = (chunk: Buffer): void => {
		process.stdout.write(chunk);
		writeSync(log, chunk);
	};
	child.stdout?.on("data", tee);
	child.stderr?.on("data", tee);
	const [code, signal] = (await once(child, "close")) as [number | null, NodeJS.Signals | null];
	closeSync(log);
	// The shell's status for a signal-ended command, so the step still reports what ended the run.
	return code ?? 128 + (signal === null ? 0 : os.constants.signals[signal]);
}

/** The leg's slice of the failure artifact (nightly-fuzz.yml uploads .fuzz-failures/). */
const failureDir = (leg: string): string => path.join(".fuzz-failures", leg);

function writeReport(leg: string, logPath: string, markdown: string): void {
	const dir = failureDir(leg);
	mkdirSync(dir, { recursive: true });
	copyFileSync(logPath, path.join(dir, path.basename(logPath)));
	writeFileSync(path.join(dir, "report.md"), markdown);
}

async function unitLeg(): Promise<number> {
	const leg = env("LEG");
	const seed = env("SEED");
	const iterations = env("ITERATIONS");
	const logPath = "nightly-unit.log";
	console.log(`leg ${leg}: seed ${seed}, ${iterations} runs`);
	const status = await runLogged(
		["timeout", "--kill-after=60", "15m", "xvfb-run", "-a", "bun", "run", "test"],
		{ FUZZ_SEED: seed, FUZZ_RUNS: iterations },
		logPath
	);
	if (status !== 0) {
		writeReport(leg, logPath, await unitReport(leg, seed, iterations));
	}
	return status;
}

async function dockerLeg(): Promise<number> {
	const leg = env("LEG");
	const seed = env("SEED");
	const seeded = env("SEEDED") === "true";
	// One explicit seed for every suite in a seeded leg (resolveDockerFuzzSeed replays it exactly), so one seed
	// reproduces the whole leg and legs never overlap.
	const args = nightlyDockerArgs(seeded);
	const logPath = "nightly-docker.log";
	console.log(`leg ${leg}: test:docker ${args.join(" ")}${seeded ? `, seed ${seed}` : ""}`);
	const status = await runLogged(
		["timeout", "--kill-after=60", "45m", "xvfb-run", "-a", "bun", "run", "test:docker", ...args],
		{ [STACK_LOG_DIR_ENV]: path.resolve(failureDir(leg)), ...(seeded ? { FUZZ_SEED: seed } : {}) },
		logPath
	);
	if (status === 0) {
		return 0;
	}
	writeReport(
		leg,
		logPath,
		await dockerReport({
			leg,
			command: `bun run test:docker ${args.join(" ")}`,
			budgets:
				`FUZZ_ITERATIONS=${env("FUZZ_ITERATIONS")} ` +
				`CONVERSATION_ITERATIONS=${env("CONVERSATION_ITERATIONS")} MONKEY_ITERATIONS=${env("MONKEY_ITERATIONS")}`,
			seed: seeded ? seed : null,
			log: readFileSync(logPath, "utf8"),
		})
	);
	return status;
}

const family = process.argv[2];
const run = family === "unit" ? unitLeg : family === "docker" ? dockerLeg : undefined;
if (run === undefined) {
	console.error(`usage: bun scripts/ci/nightly-fuzz-leg.ts unit|docker (got "${family}")`);
	process.exit(2);
}
run().then(
	(status) => {
		process.exitCode = status;
	},
	(error: unknown) => {
		console.error(error);
		process.exitCode = 1;
	}
);
