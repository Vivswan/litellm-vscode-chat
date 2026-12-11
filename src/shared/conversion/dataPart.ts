import * as vscode from "vscode";

/** The host's LanguageModelDataPart class: the constructor for bytes, the text factory for the usage trailer. */
export interface DataPartCtor {
	new (data: Uint8Array, mimeType: string): vscode.LanguageModelDataPart;
	text(value: string, mime: string): vscode.LanguageModelDataPart;
}

export interface DataPartProbe {
	ctor: DataPartCtor | undefined;
	error?: string;
}

/**
 * Every host at or above the engines.vscode floor ships the text factory with the class, so a class without it is an
 * unknown host, refused whole rather than served through the constructor alone.
 */
function isDataPartCtor(value: unknown): value is DataPartCtor {
	return typeof value === "function" && "text" in value && typeof value.text === "function";
}

/**
 * LanguageModelDataPart is probed the same way as LanguageModelThinkingPart: older hosts may lack the class, and hosts
 * have been observed exposing part classes behind throwing getters, so the property read itself is guarded and its
 * absence turns the media feature off instead of crashing the stream.
 */
export function probeDataPartCtor(host: object): DataPartProbe {
	try {
		const ctor: unknown = Reflect.get(host, "LanguageModelDataPart");
		return { ctor: isDataPartCtor(ctor) ? ctor : undefined };
	} catch (e) {
		return { ctor: undefined, error: String(e) };
	}
}

// Probed once at module load; every StreamProcessor shares this result.
const probe = probeDataPartCtor(vscode);

export const dataPartCtor: DataPartCtor | undefined = probe.ctor;

const dataPartProbeError: string | undefined = probe.error;

let loggedMissingDataPartSupport = false;
let loggedProbeError = false;

export function logMissingDataPartSupportOnce(log: (message: string) => void): void {
	if (loggedMissingDataPartSupport) {
		return;
	}
	loggedMissingDataPartSupport = true;
	log("Host does not support data parts; generated media will not be displayed");
}

export function logDataPartProbeErrorOnce(
	log: (message: string, data?: unknown) => void,
	error: string | undefined = dataPartProbeError
): void {
	if (loggedProbeError || error === undefined) {
		return;
	}
	loggedProbeError = true;
	log("LanguageModelDataPart probe failed", { error });
}

/** Test hook: lets the once-per-session data-part logs fire again. */
export function resetDataPartLogOnce(): void {
	loggedMissingDataPartSupport = false;
	loggedProbeError = false;
}
