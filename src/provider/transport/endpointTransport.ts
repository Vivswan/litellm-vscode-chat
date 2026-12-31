/**
 * The seam between send() and the LiteLLM endpoints a model's chat request can take. A transport owns the body it
 * builds and the stream it decodes; send() owns every shared step: validation, the limits, parameter resolution, auth,
 * headers, the session id, the timeout, the request itself, and error mapping. This module imports neither transport,
 * so the table that picks one by the model's endpoint lives with its one consumer, chatClient.ts, and no cycle forms.
 */

import type * as vscode from "vscode";
import type { ConvertedTools } from "../../shared/conversion/tools";
import type { ParsedModelMetadata } from "../catalog/groupModels";
import type { RequestFacts, ToolCallIdSource } from "./streaming/partEmitter";

type LogFn = (message: string, data?: unknown) => void;

/** The host's request plus what the shared steps resolved before the body is built. */
export interface PrepareInput {
	readonly messages: readonly vscode.LanguageModelChatRequestMessage[];
	readonly options: vscode.ProvideLanguageModelChatResponseOptions;
	readonly metadata: ParsedModelMetadata;
	readonly log: LogFn;
	/** The chat.promptCaching setting; a transport whose wire has no cache markers never reads it. */
	readonly promptCachingEnabled: boolean;
	readonly additionalSchemaKeywords: readonly string[];
	/** The configured-parameters merge and its forced subset, as ModelResolutionTable.resolveParameters answers. */
	readonly modelParams: Record<string, unknown>;
	readonly forcedParams: Readonly<Record<string, unknown>>;
	/** The picker's choice as a wire record for this model's endpoint (pickerParameters); undefined when nothing is picked. */
	readonly pickerParams: Readonly<Record<string, unknown>> | undefined;
	/** The output cap resolveMaxTokens decided; each transport spells it under its endpoint's field name. */
	readonly maxTokens: number;
}

export interface PreparedRequest {
	readonly body: Record<string, unknown>;
	/** Priced over the very arrays the body carries, so the token-limit check judges exactly what is sent. */
	readonly inputTokenCount: number;
	readonly toolTokenCount: number;
	readonly decoderFacts: RequestFacts;
}

interface StreamDecoder {
	processStreamingResponse(body: ReadableStream<Uint8Array>, token: vscode.CancellationToken): Promise<void>;
}

export interface EndpointTransport {
	/** What client.post() takes: the endpoint's path under the API root. */
	readonly path: string;
	/** The log line's url, through clients.ts, so the logged request can never drift from the real one. */
	requestUrl(baseUrl: string, apiVersion: string | undefined): string;
	prepare(input: PrepareInput): PreparedRequest;
	createDecoder(
		toolCallIds: ToolCallIdSource,
		log: LogFn,
		progress: vscode.Progress<vscode.LanguageModelResponsePart>,
		facts: RequestFacts
	): StreamDecoder;
}

/** The decoder's lookup for a returned call: the host's name for a wire name the request defined, else the name as is. */
export function hostToolNameOf(converted: ConvertedTools | undefined): (wireName: string) => string {
	return (wireName) => converted?.hostNames.get(wireName) ?? wireName;
}
