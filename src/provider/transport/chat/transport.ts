import { convertMessages } from "../../../shared/conversion/messages";
import { applyPromptCacheBreakpoints } from "../../../shared/conversion/promptCache";
import { estimateToolTokens, estimateWireMessagesTokens } from "../../../shared/conversion/tokenEstimation";
import { convertTools } from "../../../shared/conversion/tools";
import { isRecord } from "../../../shared/util/json";
import { requestParamsFromModelConfiguration } from "../../catalog/modelConfiguration";
import { CHAT_COMPLETIONS_PATH, chatCompletionsUrl } from "../clients";
import type { EndpointTransport, PreparedRequest, PrepareInput } from "../endpointTransport";
import { hostToolNameOf } from "../endpointTransport";
import { StreamProcessor } from "./processor";
import { buildRequestBody } from "./request";

function prepare(input: PrepareInput): PreparedRequest {
	const {
		messages,
		options,
		metadata,
		log,
		promptCachingEnabled,
		additionalSchemaKeywords,
		modelParams,
		forcedParams,
		maxTokens,
	} = input;
	const converted = convertMessages(messages, {
		log,
		imageInput: metadata.imageInput,
		audioInput: metadata.supportsAudioInput,
		replayReasoningContent: metadata.replayReasoningContent,
	});
	const toolConfig = convertTools(options, additionalSchemaKeywords);
	const { messages: openaiMessages, tools: cachedTools } =
		promptCachingEnabled && metadata.supportsPromptCaching
			? applyPromptCacheBreakpoints({ messages: converted, tools: toolConfig?.tools })
			: { messages: converted, tools: toolConfig?.tools };

	const body = buildRequestBody({
		rawModelId: metadata.rawModelId,
		openaiMessages,
		maxTokens,
		modelParams,
		forcedParams,
		toolConfig: toolConfig && { tools: cachedTools ?? toolConfig.tools, tool_choice: toolConfig.tool_choice },
		modelConfiguration: requestParamsFromModelConfiguration(options.modelConfiguration),
		modelOptions: options.modelOptions as Record<string, unknown> | undefined,
	});

	// The user-set audio.format parameter (when a modality-audio request declares one) is the only statement of the
	// clip encoding.
	const audio = body.audio;
	const audioFormat = isRecord(audio) && typeof audio.format === "string" ? audio.format : undefined;

	// Price the very message array the request sends, never a second conversion of the same input; cache_control
	// markers are token-neutral. Tools price unmarked: a marker would be JSON.stringified as content.
	return {
		body,
		inputTokenCount: estimateWireMessagesTokens(openaiMessages),
		toolTokenCount: estimateToolTokens(toolConfig?.tools),
		decoderFacts: { audioFormat, hostToolName: hostToolNameOf(toolConfig) },
	};
}

/** Chat completions: the route every model took before the endpoint capability existed. */
export const chatTransport: EndpointTransport = {
	path: CHAT_COMPLETIONS_PATH,
	requestUrl: chatCompletionsUrl,
	prepare,
	createDecoder: (toolCallIds, log, progress, facts) =>
		new StreamProcessor(toolCallIds, log, progress, undefined, undefined, facts),
};
