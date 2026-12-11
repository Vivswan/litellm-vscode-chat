import type { ResponseIncludable, ResponseInputItem } from "openai/resources/responses/responses";
import { parameterSkipReason } from "../../../shared/config/parameterResolution";
import type { ResponsesToolConfig } from "../../../shared/conversion/tools";
import type { ModelConfigurationRequestParams } from "../../catalog/modelConfiguration";

export interface ResponsesRequestBodyParams {
	rawModelId: string;
	input: readonly ResponseInputItem[];
	/** The output cap the caller already resolved (resolveMaxTokens); no source's max_tokens is read here. */
	maxOutputTokens: number;
	modelParams: Record<string, unknown>;
	/** The `_force`d configured parameters; applied above every other pass-through source. */
	forcedParams?: Readonly<Record<string, unknown>> | undefined;
	/** Tools and tool_choice as one unit (see ResponsesToolConfig); absent means the request carries neither. */
	toolConfig: ResponsesToolConfig | undefined;
	/** Wire params resolved from the host's modelConfiguration, i.e. the user's model-picker choices. */
	modelConfiguration?: ModelConfigurationRequestParams | undefined;
	modelOptions?: Record<string, unknown> | undefined;
}

/**
 * The picker's reasoning_effort in the Responses spelling, a summary asked for so the host can show the thinking. Only
 * the picker is respelled: user records and runtime options reach LiteLLM unchanged.
 */
export function responsesParamsFromModelConfiguration(
	params: ModelConfigurationRequestParams
): Record<string, unknown> {
	if (params.reasoning_effort === undefined) {
		return {};
	}
	return { reasoning: { effort: params.reasoning_effort, summary: "auto" } };
}

/**
 * User-set sources apply in ascending precedence: modelParameters config, then the model-picker configuration, then
 * runtime modelOptions, then the config records' `_force`d fields (which is what "forced" means: not even runtime
 * options override them).
 */
export function buildResponsesRequestBody(params: ResponsesRequestBodyParams): Record<string, unknown> {
	const {
		rawModelId,
		input,
		maxOutputTokens,
		modelParams,
		forcedParams,
		toolConfig,
		modelConfiguration,
		modelOptions,
	} = params;

	// store: false opts out of retention for later retrieval, so the encrypted reasoning rides the reply for the next
	// turn's replay.
	const body: Record<string, unknown> = {
		model: rawModelId,
		input,
		stream: true,
		max_output_tokens: maxOutputTokens,
		store: false,
		include: ["reasoning.encrypted_content"] satisfies ResponseIncludable[],
	};

	// parameterSkipReason owns the drop rules: the Responses endpoint's provider-owned keys (max_tokens included; the
	// caller resolved the cap into maxOutputTokens) and underscore-prefixed internal keys never pass through, on any
	// source.
	const passThrough = (source: Readonly<Record<string, unknown>>) => {
		for (const [key, value] of Object.entries(source)) {
			if (parameterSkipReason(key, "responses") !== undefined) {
				continue;
			}
			body[key] = value;
		}
	};

	passThrough(modelParams);
	if (modelConfiguration) {
		passThrough(responsesParamsFromModelConfiguration(modelConfiguration));
	}
	if (modelOptions) {
		passThrough(modelOptions);
	}
	if (forcedParams) {
		passThrough(forcedParams);
	}

	if (toolConfig) {
		body.tools = toolConfig.tools;
		body.tool_choice = toolConfig.tool_choice;
	}

	return body;
}
