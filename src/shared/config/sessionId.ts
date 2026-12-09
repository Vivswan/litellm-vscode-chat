/**
 * The LiteLLM session id a request carries: what it is derived from, and the hash that keeps the source on the
 * machine.
 *
 *   Node-only, unlike its neighbours in this folder: it hashes, and the webview bundle must not pull node:crypto in.
 *     The vocabulary it judges modes by lives in settingSpec.ts, which the webview may import.
 *
 * No vscode, no configuration, no editor state of its own: the caller hands over the mode, the window and folder
 * identity, the conversation when the request has one, and the chat's own id when the client passes one, and gets
 * back the header value or nothing. The caller may hand over a memory too; resolving a request that carries the chat's
 * id writes to it, which is what files a later request without the id.
 */
import { createHash } from "node:crypto";
import { fixedHeaderValue, type HeaderValue } from "../util/headers";
import type { SessionMemory } from "./sessionMemory";
import type { SessionIdMode } from "./settingSpec";

/**
 * The one header the session id rides. LiteLLM reads it on every route the extension uses and writes it to the spend
 * log's session column, so the requests that share a value group together in the proxy's session view.
 *
 *   Not the trace header: an x-litellm-trace-id on a server entry displaces this id from the request's session, and
 *     whether the spend log row still shows it then depends on the proxy's correlation settings.
 */
export const SESSION_ID_HEADER_NAME = "x-litellm-session-id";

/** The hash's readable prefix, so a session id in the proxy's UI says what kind of session it is. */
const CHAT_SESSION_PREFIX = "vscode-chat-";
const FOLDER_SESSION_PREFIX = "vscode-folder-";
const WINDOW_SESSION_PREFIX = "vscode-window-";

/** The hash's width: 12 hex characters, short enough to read in a UI and long enough not to collide in one proxy. */
const SESSION_HASH_LENGTH = 12;

/** The editor identity a session id is derived from. */
export interface SessionIdContext {
	/**
	 * vscode.env.sessionId: one per VS Code window, a new one every time it opens. With telemetry disabled VS Code
	 * hands every window the same placeholder, so those windows share one session; the value is hashed like every
	 * other, never sent as is.
	 */
	readonly windowSessionId: string;
	/** The open folder's path; undefined when the window has no folder. */
	readonly folderPath?: string | undefined;
}

/**
 * One turn of the conversation, reduced to what the chat rule reads: its role, its text, and the media it carries.
 *
 *   The reduction happens in the caller's tree, because telling a text part from a data part needs the host's own
 *     classes; no vscode type reaches this module.
 */
export interface SessionIdMessage {
	readonly role: "user" | "assistant" | "system";
	/** The turn's text parts, joined; empty when it carries none. */
	readonly text: string;
	/** The media the turn carries; empty when it carries none. */
	readonly data: readonly Uint8Array[];
}

export interface SessionIdInput {
	/** What the session id is derived from; "off" resolves to no header at all. */
	readonly mode: SessionIdMode;
	readonly context: SessionIdContext;
	/**
	 * The conversation, as the provider receives it: before the wire conversion, so no synthetic turn can be picked.
	 * Absent for a one-shot request, which has none.
	 */
	readonly messages?: readonly SessionIdMessage[] | undefined;
	/**
	 * The chat's own id, when the client passes one: Copilot's conversation id, the same for every turn of a chat,
	 * its compactions included, and across restarts. Absent for a one-shot request and for a client that passes none.
	 */
	readonly conversationId?: string | undefined;
	/**
	 * What this window remembers for the chat rule. Under `on`, a request with a conversation id teaches it which
	 * opening questions belong to that session, and a request without one is filed by them: Copilot's /compact
	 * summarization request, which opens with the chat's question or its summary and carries no id. Absent, the
	 * conversation alone decides.
	 */
	readonly memory?: SessionMemory | undefined;
}

/** What a hash is fed: text or bytes, each behind a tag of its kind so a question can never spell an image. */
type HashPart = string | Uint8Array;

/** Each part goes in behind its byte length, so no two part sequences can spell the same byte stream. */
function sessionHash(prefix: string, parts: readonly HashPart[]): HeaderValue {
	const hash = createHash("sha256");
	for (const part of parts) {
		hash.update(`${Buffer.byteLength(part)}:`);
		hash.update(part);
	}
	return fixedHeaderValue(`${prefix}${hash.digest("hex").slice(0, SESSION_HASH_LENGTH)}`);
}

/** The window's own session: the one a chat with nothing to hash rides too. */
function windowSession(context: SessionIdContext): HeaderValue {
	return sessionHash(WINDOW_SESSION_PREFIX, [context.windowSessionId]);
}

/**
 * The user turns before the assistant's first answer: what tells one chat from another. A chat with no such turn is
 * its first user turn, wherever it is.
 */
function chatOpening(messages: readonly SessionIdMessage[]): readonly SessionIdMessage[] {
	const firstAnswer = messages.findIndex((message) => message.role === "assistant");
	const before = firstAnswer === -1 ? messages : messages.slice(0, firstAnswer);
	const turns = before.filter((message) => message.role === "user");
	if (turns.length > 0) {
		return turns;
	}

	const firstUserTurn = messages.find((message) => message.role === "user");
	return firstUserTurn === undefined ? [] : [firstUserTurn];
}

/** The opening's questions in order, each turn carrying text as the id a chat opening with it alone would ride. */
function openingQuestions(context: SessionIdContext, opening: readonly SessionIdMessage[]): HeaderValue[] {
	return opening
		.filter((turn) => turn.text.length > 0)
		.map((turn) => sessionHash(CHAT_SESSION_PREFIX, [context.windowSessionId, "text", turn.text]));
}

/**
 * The id of a chat that opens with an image and no question: its first turn's media, hashed. Undefined when that turn
 * carries neither text nor media, and the chat rides the window's session.
 */
function openingImageId(context: SessionIdContext, opening: readonly SessionIdMessage[]): HeaderValue | undefined {
	const firstTurn = opening[0];
	if (firstTurn === undefined || firstTurn.data.length === 0) {
		return undefined;
	}
	return sessionHash(CHAT_SESSION_PREFIX, [context.windowSessionId, "bytes", ...firstTurn.data]);
}

/**
 * The session id header value for a request, or undefined when the request carries none.
 *
 *   off     -> nothing: the request goes out byte for byte as it does with no session id at all
 *   on      -> the chat's own id, hashed, when the client passes one; else the session the memory filed the opening's
 *              questions under; else the chat's own content, hashed with the window id so two windows asking the same
 *              thing stay apart; a chat with nothing to hash yet, or a one-shot request, rides the window's session
 *   folder  -> the folder's path, hashed; no folder open means no folder to group by, so nothing rides along
 *   window  -> the window's own id, hashed
 */
export function resolveSessionIdHeader(input: SessionIdInput): HeaderValue | undefined {
	const { mode, context } = input;
	switch (mode) {
		case "off":
			return undefined;
		case "window":
			return windowSession(context);
		case "folder": {
			const path = context.folderPath;
			return path === undefined ? undefined : sessionHash(FOLDER_SESSION_PREFIX, [path]);
		}
		case "on": {
			const opening = chatOpening(input.messages ?? []);
			const questions = openingQuestions(context, opening);
			if (input.conversationId !== undefined) {
				// The id names the chat on its own, so the window id stays out: the session outlives the window.
				const session = sessionHash(CHAT_SESSION_PREFIX, ["conversation", input.conversationId]);
				// The first of several opening turns is Copilot's environment turn, shared by every chat and never what
				// its id-less /compact summarization request opens with. Dropped as a turn, before the text filter:
				// dropped as a question, an image-only turn after it would leave it the opening's one question, and learned.
				input.memory?.learn(session, openingQuestions(context, opening.length > 1 ? opening.slice(1) : opening));
				return session;
			}

			const recalled = input.memory?.recall(questions);
			if (recalled !== undefined) {
				return recalled;
			}

			// What a chat is identified by: its last opening question, so the id cannot move while the chat is being
			// answered; with no question, the opening image.
			return questions[questions.length - 1] ?? openingImageId(context, opening) ?? windowSession(context);
		}
	}
}
