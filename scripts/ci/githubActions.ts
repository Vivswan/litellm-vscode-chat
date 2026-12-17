import { appendFileSync } from "node:fs";

/** Outside Actions there is no file to write to, so a CI-only script fails here rather than later. */
function appendLine(fileVariable: "GITHUB_ENV" | "GITHUB_OUTPUT", name: string, value: string): void {
	const file = process.env[fileVariable];
	if (!file) {
		throw new Error(`${fileVariable} is unset; cannot record ${name}=${value}`);
	}
	appendFileSync(file, `${name}=${value}\n`);
}

/** A step output. */
export function setOutput(name: string, value: string): void {
	appendLine("GITHUB_OUTPUT", name, value);
}

/** An environment variable for the job's later steps. */
export function exportVariable(name: string, value: string): void {
	appendLine("GITHUB_ENV", name, value);
}
