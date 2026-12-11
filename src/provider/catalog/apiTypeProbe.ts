import * as vscode from "vscode";
import { errorMessageText } from "../../shared/logger";
import { isRecord } from "../../shared/util/json";

interface ApiTypeProbe {
	/** Whether the host exposes the proposed enum with a numeric Responses member. */
	readonly exposed: boolean;
	/** What a throwing getter threw, for the log. */
	readonly error?: string;
}

/**
 * LanguageModelChatApiType is a proposed enum, `{ ChatCompletions: 1, Responses: 2, Messages: 3 }` at runtime and
 * absent from the stable typings, and hosts may expose proposed members behind throwing getters, so the read is
 * guarded. No model info declares the capability, since the host refuses the declaration from an extension without
 * the proposal; the probe only records whether the host exposes the enum, for the issue report.
 */
export function probeApiType(host: object): ApiTypeProbe {
	try {
		const apiTypes: unknown = Reflect.get(host, "LanguageModelChatApiType");
		return { exposed: isRecord(apiTypes) && typeof apiTypes.Responses === "number" };
	} catch (e) {
		return { exposed: false, error: errorMessageText(e) };
	}
}

/** Probed once at module load; the served-model decorator logs it at the session's first serve pass. */
export const hostApiTypeProbe: ApiTypeProbe = probeApiType(vscode);
