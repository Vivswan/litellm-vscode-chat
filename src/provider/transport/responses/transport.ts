import { convertResponsesInput } from "../../../shared/conversion/responsesInput";
import { estimateResponsesInputTokens, estimateToolTokens } from "../../../shared/conversion/tokenEstimation";
import { convertTools, toResponsesTools } from "../../../shared/conversion/tools";
import { requestParamsFromModelConfiguration } from "../../catalog/modelConfiguration";
import { RESPONSES_PATH, responsesUrl } from "../clients";
import type { EndpointTransport, PreparedRequest, PrepareInput } from "../endpointTransport";
import { hostToolNameOf } from "../endpointTransport";
import { ResponsesStreamProcessor } from "./processor";
import { buildResponsesRequestBody } from "./request";

/**
 * No prompt-cache markers ride a Responses body: applyPromptCacheBreakpoints is a pass over the chat message shape,
 * and the stateless replay carries its context as encrypted reasoning instead (request.ts). PrepareInput's
 * promptCachingEnabled therefore goes unread here; the chat transport is its one consumer.
 */
function prepare(input: PrepareInput): PreparedRequest {
	const { messages, options, metadata, log, additionalSchemaKeywords, modelParams, forcedParams, maxTokens } = input;
	const items = convertResponsesInput(messages, {
		log,
		imageInput: metadata.imageInput,
		audioInput: metadata.supportsAudioInput,
	});
	const converted = convertTools(options, additionalSchemaKeywords);
	const toolConfig = converted === undefined ? undefined : toResponsesTools(converted);

	const body = buildResponsesRequestBody({
		rawModelId: metadata.rawModelId,
		input: items,
		maxOutputTokens: maxTokens,
		modelParams,
		forcedParams,
		toolConfig,
		modelConfiguration: requestParamsFromModelConfiguration(options.modelConfiguration),
		modelOptions: options.modelOptions as Record<string, unknown> | undefined,
	});

	// Priced over the very input list and tool array the body carries, the chat transport's rule.
	return {
		body,
		inputTokenCount: estimateResponsesInputTokens(items),
		toolTokenCount: estimateToolTokens(toolConfig?.tools),
		decoderFacts: { hostToolName: hostToolNameOf(converted) },
	};
}

/** The Responses API: the route a model's endpoint capability names when its server serves it there. */
export const responsesTransport: EndpointTransport = {
	path: RESPONSES_PATH,
	requestUrl: responsesUrl,
	prepare,
	createDecoder: (toolCallIds, log, progress, facts) =>
		new ResponsesStreamProcessor(toolCallIds, log, progress, undefined, undefined, facts),
};
