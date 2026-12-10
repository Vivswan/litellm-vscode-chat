import * as vscode from "vscode";
import { z } from "zod";

/**
 * The metadata the Responses stream decoder stamps on a thinking part, and the one shape the history parser in
 * messages.ts reads back as the "encrypted" kind: the contract between the two. The item id rides inside the opaque
 * metadata, never on the part, because the host merges thinking parts and mints ids of its own.
 */
export const encryptedReasoningStampSchema = z.object({
	type: z.literal("reasoning"),
	id: z.string().min(1),
	encrypted_content: z.string().min(1),
});

export type EncryptedReasoningStamp = z.infer<typeof encryptedReasoningStampSchema>;

export type ThinkingPartCtor = new (text: string, id?: string, metadata?: unknown) => vscode.LanguageModelResponsePart;

export interface ThinkingPartProbe {
	ctor: ThinkingPartCtor | undefined;
	error?: string;
}

/**
 * LanguageModelThinkingPart is a proposed API class: present at runtime on current hosts but absent from the stable
 * typings, and hosts may expose proposed classes behind throwing getters, so the property read itself is guarded.
 */
export function probeThinkingPartCtor(host: object): ThinkingPartProbe {
	try {
		const ctor: unknown = Reflect.get(host, "LanguageModelThinkingPart");
		return { ctor: typeof ctor === "function" ? (ctor as ThinkingPartCtor) : undefined };
	} catch (e) {
		return { ctor: undefined, error: String(e) };
	}
}

// Probed once at module load; the streaming path and the history-replay path share this result.
const probe = probeThinkingPartCtor(vscode);

export const thinkingPartCtor: ThinkingPartCtor | undefined = probe.ctor;

const thinkingPartProbeError: string | undefined = probe.error;

let loggedMissingThinkingSupport = false;
let loggedProbeError = false;

/**
 * The reasoning output itself is dropped rather than emitted as text: text parts round-trip into chat history and
 * would pollute the replayed conversation.
 */
export function logMissingThinkingPartSupportOnce(log: (message: string) => void): void {
	if (loggedMissingThinkingSupport) {
		return;
	}
	loggedMissingThinkingSupport = true;
	log("Host does not support thinking parts; reasoning output will not be displayed");
}

export function logThinkingPartProbeErrorOnce(
	log: (message: string, data?: unknown) => void,
	error: string | undefined = thinkingPartProbeError
): void {
	if (loggedProbeError || error === undefined) {
		return;
	}
	loggedProbeError = true;
	log("LanguageModelThinkingPart probe failed", { error });
}

/** Test hook: lets the once-per-session thinking logs fire again. */
export function resetThinkingPartLogOnce(): void {
	loggedMissingThinkingSupport = false;
	loggedProbeError = false;
}
