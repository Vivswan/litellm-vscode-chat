/**
 * What this window remembers for the chat rule: which opening questions belong to which session, learned from the
 * requests that carry their chat's own id, so a request without one is filed under the chat it came from.
 *
 *   Copilot passes every turn of a chat its conversation id, the compaction it runs in the background included, and
 *     a session hashed from that id survives compaction (#698). The summarization request its /compact command and
 *     its fallback make carries no id and opens with the chat's question, or with its summary, so the memory files it
 *     where that question was last seen.
 *
 *   Only the id a question would hash to is kept, never its text. The first of several opening questions is not
 *     learned: the id-less summarization request renders the history without the standalone environment turn that
 *     opens Copilot's ordinary requests, so what it opens with is never a request's first of several.
 */
import type { HeaderValue } from "../util/headers";

/** How many questions keep their session; the oldest goes first. */
const QUESTION_CAPACITY = 256;

export class SessionMemory {
	/** The session each question's id was last seen under; oldest first. */
	private readonly sessions = new Map<HeaderValue, HeaderValue>();

	/** Files the opening's questions, all but the first of several, under the session their request rode. */
	learn(session: HeaderValue, questions: readonly HeaderValue[]): void {
		for (const question of questions.length > 1 ? questions.slice(1) : questions) {
			this.sessions.delete(question);
			this.sessions.set(question, session);
		}

		for (const oldest of this.sessions.keys()) {
			if (this.sessions.size <= QUESTION_CAPACITY) {
				break;
			}
			this.sessions.delete(oldest);
		}
	}

	/** The session of the first of the opening's questions seen before, or undefined when none was. */
	recall(questions: readonly HeaderValue[]): HeaderValue | undefined {
		for (const question of questions) {
			const session = this.sessions.get(question);
			if (session !== undefined) {
				return session;
			}
		}
		return undefined;
	}
}
