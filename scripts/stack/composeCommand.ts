// scripts/stack/composeCommand.ts
//
// The compose file lives in docker/, but the project directory stays the repo root so .env resolution and the compose
// file's relative bind mounts keep resolving from there.

import { type SpawnSyncReturns, spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";

const COMPOSE_FILE_ARGS = ["-f", "docker/docker-compose.yml", "--project-directory", "."];

/** What every compose child inherits: the caller's environment plus the bun pin, which the compose file reads as
 * `${BUN_VERSION}` for the fake backend's image, so the tag has no second copy. */
export function composeEnvironment(): NodeJS.ProcessEnv {
	return { ...process.env, BUN_VERSION: readFileSync(".bun-version", "utf8").trim() };
}

function probes(candidate: string[]): boolean {
	const [command, ...args] = candidate;
	if (!command) {
		return false;
	}
	const result = spawnSync(command, [...args, "version"], { stdio: "ignore" });
	return result.status === 0;
}

//   every compose call in a run (up, logs, down) must use the same runtime -> Resolved once per process
let resolved: readonly string[] | undefined;

/**
 * COMPOSE_CMD split into argv words the way a POSIX shell splits them: whitespace separates, single or double quotes
 * group (a quoted binary path may contain spaces), no escape sequences - a backslash is a literal character (Windows
 * paths), so a space inside a word needs quotes, not a backslash. Undefined means an unclosed quote.
 */
export function splitCommandWords(command: string): string[] | undefined {
	const words: string[] = [];
	let current = "";
	let inWord = false;
	let quote: '"' | "'" | undefined;
	for (const char of command) {
		if (quote !== undefined) {
			if (char === quote) {
				quote = undefined;
			} else {
				current += char;
			}
		} else if (char === '"' || char === "'") {
			quote = char;
			inWord = true;
		} else if (/\s/.test(char)) {
			if (inWord) {
				words.push(current);
				current = "";
				inWord = false;
			}
		} else {
			current += char;
			inWord = true;
		}
	}
	if (quote !== undefined) {
		return undefined;
	}
	if (inWord) {
		words.push(current);
	}
	return words;
}

export function resolveComposeCommand(): string[] {
	if (resolved !== undefined) {
		return [...resolved];
	}
	const override = process.env.COMPOSE_CMD?.trim();
	if (override) {
		const words = splitCommandWords(override);
		if (words === undefined || words[0] === undefined || words[0] === "") {
			console.error(`COMPOSE_CMD is not a runnable command (unclosed quote or empty): ${override}`);
			process.exit(1);
		}
		resolved = [...words, ...COMPOSE_FILE_ARGS];
		return [...resolved];
	}
	for (const candidate of [
		["docker", "compose"],
		["podman", "compose"],
	]) {
		if (probes(candidate)) {
			resolved = [...candidate, ...COMPOSE_FILE_ARGS];
			return [...resolved];
		}
	}
	console.error(
		"No compose runtime found. Install Docker or Podman, or set COMPOSE_CMD to your compose command (for example COMPOSE_CMD='podman-compose')."
	);
	process.exit(1);
}

type ComposeStdout = "inherit" | "pipe" | number;

/**
 * The one compose spawn: the resolved argv runs directly, never re-parsed by a shell, so a quoted COMPOSE_CMD means
 * the same thing on every path. stdout is the console, a pipe, or an open file descriptor.
 */
function spawnCompose(args: string[], stdout: ComposeStdout): SpawnSyncReturns<Buffer> | undefined {
	const [command, ...base] = resolveComposeCommand();
	if (!command) {
		return undefined;
	}
	const result = spawnSync(command, [...base, ...args], {
		stdio: ["inherit", stdout, "inherit"],
		env: composeEnvironment(),
	});
	if (result.error) {
		// An unprobed COMPOSE_CMD override can name a missing binary; spawnSync reports that as `error` with no status,
		// which must not die silently.
		console.error(`[compose] could not run "${command}": ${result.error.message}`);
	}
	return result;
}

/**
 * Runs compose and returns its exit status. A descriptor as `stdout` streams the output straight into that file: a
 * piped spawnSync stops at its 1 MiB buffer, far short of a long run's service log.
 */
export function runCompose(args: string[], stdout: "inherit" | number = "inherit"): number {
	return spawnCompose(args, stdout)?.status ?? 1;
}

/** Compose's stdout on success, undefined on any failure; for short answers such as `config --services`. */
export function readCompose(args: string[]): string | undefined {
	const result = spawnCompose(args, "pipe");
	return result?.status === 0 ? result.stdout.toString() : undefined;
}
