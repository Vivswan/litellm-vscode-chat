import type { ResponseIncludable, ResponseInputItem } from "openai/resources/responses/responses";
import { passThroughParameters } from "../../../shared/config/parameterResolution";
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
	// turn's replay. max_tokens is owned too: the caller resolved the cap into maxOutputTokens, so no source's own
	// spelling passes through.
	const pickerParams =
		modelConfiguration === undefined ? undefined : responsesParamsFromModelConfiguration(modelConfiguration);
	const body = passThroughParameters(
		{
			model: rawModelId,
			input,
			stream: true,
			max_output_tokens: maxOutputTokens,
			store: false,
			include: ["reasoning.encrypted_content"] satisfies ResponseIncludable[],
		},
		"responses",
		modelParams,
		pickerParams,
		modelOptions,
		forcedParams
	);

	if (toolConfig) {
		body.tools = toolConfig.tools;
		body.tool_choice = toolConfig.tool_choice;
	}

	return body;
}
