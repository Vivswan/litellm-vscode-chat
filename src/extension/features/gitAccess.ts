import * as path from "node:path";
import * as vscode from "vscode";
import { isRecord } from "../../shared/util/json";
import type { API, GitExtension, Repository } from "./gitApi";

/**
 * The features' shared entry into the built-in Git extension. At the features/ root like gitApi.d.ts and
 * featureChatSend.ts, because features may not import each other (Biome-enforced) and every git-backed feature needs
 * the same two things: the API handle, and the repository one invocation targets.
 *
 *   Copy per feature -> what this exists to prevent
 */

/** Undefined when it is unavailable or disabled (git.enabled: false). */
export async function resolveGitApi(): Promise<API | undefined> {
	const extension = vscode.extensions.getExtension<GitExtension>("vscode.git");
	if (extension === undefined) {
		return undefined;
	}
	const gitExtension = extension.isActive ? extension.exports : await extension.activate();
	return gitExtension.enabled ? gitExtension.getAPI(1) : undefined;
}

/** The quick pick's own strings; each command names itself, so no localized text lives in this module. */
export interface RepositoryPickTexts {
	readonly title: string;
	readonly placeHolder: string;
}

/**
 * The root of the SourceControl a menu button passed, or undefined for anything else. The palette passes nothing, and
 * a keybinding's `args` can carry any JSON (#757). Only a real Uri that formats is read: the host revives a `$mid`
 * marker in those args into a Uri without checking its parts, and such a Uri throws when formatted.
 */
function argumentRoot(commandArg: unknown): string | undefined {
	if (!isRecord(commandArg) || !(commandArg.rootUri instanceof vscode.Uri)) {
		return undefined;
	}
	try {
		return commandArg.rootUri.toString();
	} catch {
		return undefined;
	}
}

/**
 * The repository the invocation targets: a menu button passes its SourceControl (matched by rootUri), the palette and
 * any other argument get the single open repository or a picker. Undefined when there is none; "dismissed" when the
 * user backed out of the picker (silence, not advice, is the right answer).
 */
export async function pickRepository(
	git: API,
	commandArg: unknown,
	texts: RepositoryPickTexts
): Promise<Repository | "dismissed" | undefined> {
	const argRoot = argumentRoot(commandArg);
	if (argRoot !== undefined) {
		const matched = git.repositories.find((repo) => repo.rootUri.toString() === argRoot);
		if (matched !== undefined) {
			return matched;
		}
	}
	if (git.repositories.length <= 1) {
		return git.repositories[0];
	}
	const picked = await vscode.window.showQuickPick(
		git.repositories.map((repo) => ({ label: repo.rootUri.fsPath, repo })),
		{ title: texts.title, placeHolder: texts.placeHolder }
	);
	return picked?.repo ?? "dismissed";
}

/**
 * The ONE sanctioned asRelativePath call under features/, pinned by documentLabelGuard.test.ts, because the raw
 * call hands back the absolute filesystem path, home directory included, for a file outside every workspace
 * folder. gitPaths.ts's repositoryRelativePath is the path git is asked about, never a model-facing label.
 */
export function documentLabel(uri: vscode.Uri): string {
	const relative = vscode.workspace.asRelativePath(uri);
	if (relative !== uri.fsPath && relative !== uri.path) {
		return relative;
	}

	// asRelativePath hands an uncontained URI back as its fsPath, whatever its scheme, in the host platform's
	// separators. A backslash is a legal character in a POSIX file name (#705), so only the host platform's separator
	// may split the name. Node's basename strips a trailing separator, so a folder URI still names the folder. An
	// empty basename, a bare root for one, labels as the path itself.
	const name = path.basename(relative);
	return name === "" ? relative : name;
}
