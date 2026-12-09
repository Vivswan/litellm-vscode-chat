/**
 * The LiteLLM session id of a request, read off the editor and the request: the window, the open folder, the chat's
 * own id when the client passes one, and the conversation the provider is about to send.
 */
import * as vscode from "vscode";
import { resolveSessionIdHeader, type SessionIdContext, type SessionIdMessage } from "../../shared/config/sessionId";
import type { SessionMemory } from "../../shared/config/sessionMemory";
import { getChatSessionIdMode } from "../../shared/config/settings";
import { mapRole } from "../../shared/conversion/messages";
import type { HeaderValue } from "../../shared/util/headers";

/**
 * The key Copilot passes its conversation id under, in the request's modelOptions, on every turn of a chat.
 *
 *   An underscore key, so it never reaches the wire (parameterResolution.ts); it is read here for the session id
 *     alone. Copilot passes it since August 2026, before VS Code 1.146, this extension's floor.
 */
const CONVERSATION_ID_OPTION = "_conversationId";

/** The editor identity the folder and window session ids are derived from. */
function sessionIdContext(): SessionIdContext {
	return {
		windowSessionId: vscode.env.sessionId,
		// The first open folder, so a multi-root workspace still resolves to one folder's session.
		folderPath: vscode.workspace.workspaceFolders?.[0]?.uri.fsPath,
	};
}

/**
 * The conversation, reduced to what the chat rule reads.
 *
 *   Taken before the wire conversion, so the conversion's own synthetic turn - the one it writes ahead of a real
 *     question when a tool result carries an image - can never be the session's source.
 */
function sessionIdMessages(messages: readonly vscode.LanguageModelChatRequestMessage[]): SessionIdMessage[] {
	return messages.map((message) => {
		let text = "";
		const data: Uint8Array[] = [];
		for (const part of message.content ?? []) {
			if (part instanceof vscode.LanguageModelTextPart) {
				text += part.value;
			} else if (part instanceof vscode.LanguageModelDataPart) {
				data.push(part.data);
			}
		}
		return { role: mapRole(message), text, data };
	});
}

/** The chat's own id the request carries, or undefined when the client passes none. */
function conversationIdOf(options: vscode.ProvideLanguageModelChatResponseOptions): string | undefined {
	const raw = options.modelOptions?.[CONVERSATION_ID_OPTION];
	return typeof raw === "string" && raw.length > 0 ? raw : undefined;
}

/**
 * The session id a chat request rides, or nothing when the setting is off or names a folder no window has open.
 *
 *   Only the `on` rule reads the request, so only under it are the conversation reduced and the chat's id looked up.
 */
export function chatSessionId(
	messages: readonly vscode.LanguageModelChatRequestMessage[],
	options: vscode.ProvideLanguageModelChatResponseOptions,
	memory: SessionMemory
): HeaderValue | undefined {
	const mode = getChatSessionIdMode();
	if (mode === "off") {
		return undefined;
	}

	const context = sessionIdContext();
	if (mode !== "on") {
		return resolveSessionIdHeader({ mode, context });
	}
	return resolveSessionIdHeader({
		mode,
		context,
		messages: sessionIdMessages(messages),
		conversationId: conversationIdOf(options),
		memory,
	});
}

/**
 * The session id a one-shot request (a commit message, a quick fix, a completion) rides, or nothing when the setting
 * is off. It has no chat to be identified by, so under `on` it rides the window's session.
 */
export function sessionIdHeader(): HeaderValue | undefined {
	const mode = getChatSessionIdMode();
	if (mode === "off") {
		return undefined;
	}

	return resolveSessionIdHeader({ mode, context: sessionIdContext() });
}
