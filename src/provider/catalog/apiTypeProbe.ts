import * as vscode from "vscode";
import { isRecord } from "../../shared/util/json";

/**
 * What the probe found, in the fixed vocabulary the issue report may carry: the member's number rides only the exposed
 * state, and a failed read keeps nothing of what the host threw.
 */
type ApiTypeProbe =
	| { readonly state: "exposed"; readonly responses: number }
	| { readonly state: "absent" }
	| { readonly state: "read-failed" };

/**
 * LanguageModelChatApiType is a proposed enum, `{ ChatCompletions: 1, Responses: 2, Messages: 3 }` at runtime and
 * absent from the stable typings, and hosts may expose proposed members behind throwing getters, so the read is
 * guarded. No model info declares the capability, since the host refuses the declaration from an extension without
 * the proposal; the probe only classifies what the host exposes, for the issue report.
 */
export function probeApiType(host: object): ApiTypeProbe {
	try {
		const apiTypes: unknown = Reflect.get(host, "LanguageModelChatApiType");
		const responses = isRecord(apiTypes) ? apiTypes.Responses : undefined;
		return typeof responses === "number" ? { state: "exposed", responses } : { state: "absent" };
	} catch {
		return { state: "read-failed" };
	}
}

/** Probed once at module load; the served-model decorator logs it at the session's first serve pass. */
export const hostApiTypeProbe: ApiTypeProbe = probeApiType(vscode);
