import * as vscode from "vscode";
import { errorMessageText } from "../../shared/logger";
import { isRecord } from "../../shared/util/json";

export interface ApiTypeProbe {
	/** Whether the host exposes the proposed enum with a numeric Responses member. */
	readonly exposed: boolean;
	/** What a throwing getter threw, for the log. */
	readonly error?: string;
}

/**
 * LanguageModelChatApiType is a proposed enum, `{ ChatCompletions: 1, Responses: 2, Messages: 3 }` at runtime and
 * absent from the stable typings, and hosts may expose proposed members behind throwing getters, so the read is
 * guarded. Copilot replays a Responses model's encrypted reasoning across user turns only for a model whose
 * `capabilities.apiType` names the member, and the host refuses that declaration from an extension without the
 * languageModelCapabilities proposal, which a Marketplace install never holds. So no model info declares it; the
 * probe only records whether the host exposes the enum, for the issue report.
 */
export function probeApiType(host: object): ApiTypeProbe {
	try {
		const apiTypes: unknown = Reflect.get(host, "LanguageModelChatApiType");
		return { exposed: isRecord(apiTypes) && typeof apiTypes.Responses === "number" };
	} catch (e) {
		return { exposed: false, error: errorMessageText(e) };
	}
}

// Probed once at module load; the first serve pass of the session logs it.
const hostProbe = probeApiType(vscode);

let logged = false;

/** One line per session, classification only: whether the host exposes the enum, with the getter's error when the read threw. */
export function logApiTypeProbeOnce(
	log: (message: string, data?: unknown) => void,
	probe: ApiTypeProbe = hostProbe
): void {
	if (logged) {
		return;
	}
	logged = true;
	log("LanguageModelChatApiType probe", {
		exposed: probe.exposed,
		...(probe.error !== undefined ? { error: probe.error } : {}),
	});
}

/** Test hook: lets the once-per-session line fire again. */
export function resetApiTypeLogOnce(): void {
	logged = false;
}
