/**
 * `bun run toolchain:follow`: moves the repository's copies of the bun pin to `.bun-version` in the current checkout
 * (followBunPin.ts). stdout is the paths changed, one per line, and nothing when every copy already agrees, so a
 * caller can stage exactly what moved; progress goes to stderr.
 */
import { followBunPin } from "./followBunPin";

function main(): void {
	const flags = process.argv.slice(2);
	if (flags.length > 0) {
		throw new Error(`toolchain:follow takes no arguments (got ${flags.join(" ")}); it runs on the current checkout`);
	}

	const { pinned, changed } = followBunPin(process.cwd());
	for (const relative of changed) {
		console.log(relative);
	}
	console.error(
		changed.length === 0
			? `toolchain: every copy of the bun pin already reads ${pinned}`
			: `toolchain: moved ${changed.join(", ")} to bun ${pinned}`
	);
}

try {
	main();
} catch (error) {
	// The message first: a CI failure's opening stderr line should be the actionable text, not a code frame.
	console.error(error instanceof Error ? error.message : error);
	process.exitCode = 1;
}
