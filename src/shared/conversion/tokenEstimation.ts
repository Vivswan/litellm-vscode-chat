import type {
	FunctionTool,
	ResponseFunctionCallOutputItem,
	ResponseInputContent,
	ResponseInputItem,
	ResponseOutputRefusal,
	ResponseOutputText,
} from "openai/resources/responses/responses";
import type * as vscode from "vscode";
import { convertMessages } from "./messages";
import { countTextTokens } from "./textTokens";
import type {
	OpenAIChatContentBlock,
	OpenAIChatMessage,
	OpenAIFunctionToolDef,
	OpenAIThinkingBlock,
	OpenAIToolCall,
} from "./wire";

export const IMAGE_TOKEN_ESTIMATE = 765;
export const PDF_TOKEN_ESTIMATE = 500;
/**
 * Providers meter audio by duration, not bytes, and the duration is not recoverable here without decoding the
 * container. A fixed minute-scale figure keeps a typical voice clip from counting as zero, which is the dangerous
 * direction.
 */
export const AUDIO_TOKEN_ESTIMATE = 1000;

/**
 * The same capability gates the message conversion runs under, so the estimate prices the request this model would
 * actually receive: a part the gates exclude never ships and never counts.
 */
export interface TokenEstimationOptions {
	imageInput: boolean;
	audioInput: boolean;
	replayReasoningContent: boolean;
}

/** Binary blocks price at their fixed estimates; their payload bytes are not the token metric. */
function contentBlockTokens(block: OpenAIChatContentBlock): number {
	switch (block.type) {
		case "text":
			return countTextTokens(block.text);
		case "image_url":
			return IMAGE_TOKEN_ESTIMATE;
		case "file":
			return PDF_TOKEN_ESTIMATE;
		case "input_audio":
			return AUDIO_TOKEN_ESTIMATE;
		default:
			return block satisfies never;
	}
}

function contentTokens(content: string | OpenAIChatContentBlock[] | undefined): number {
	if (content === undefined) {
		return 0;
	}
	if (typeof content === "string") {
		return countTextTokens(content);
	}
	let total = 0;
	for (const block of content) {
		total += contentBlockTokens(block);
	}
	return total;
}

/** The name and the exact arguments string the wire carries; the generated id is scaffolding, like roles and keys. */
function toolCallTokens(call: OpenAIToolCall): number {
	return countTextTokens(call.function.name + call.function.arguments);
}

function thinkingBlockTokens(block: OpenAIThinkingBlock): number {
	return countTextTokens(block.type === "thinking" ? block.thinking + block.signature : block.data);
}

function wireMessageTokens(message: OpenAIChatMessage): number {
	let total = contentTokens(message.content);
	if (message.role === "assistant") {
		for (const call of message.tool_calls ?? []) {
			total += toolCallTokens(call);
		}
		for (const block of message.thinking_blocks ?? []) {
			total += thinkingBlockTokens(block);
		}
		if (message.reasoning_content !== undefined) {
			total += countTextTokens(message.reasoning_content);
		}
	}
	return total;
}

/**
 * Callers that hold the array they send price that very array, so conversion runs once per request. Wire scaffolding
 * (roles, ids, JSON punctuation) and `cache_control` markers are deliberately unpriced.
 */
export function estimateWireMessagesTokens(messages: readonly OpenAIChatMessage[]): number {
	let total = 0;
	for (const message of messages) {
		total += wireMessageTokens(message);
	}
	return total;
}

export function estimateMessagesTokens(
	msgs: readonly vscode.LanguageModelChatRequestMessage[],
	options: TokenEstimationOptions
): number {
	return estimateWireMessagesTokens(convertMessages(msgs, options));
}

/** Every content part a Responses input message or function call output can carry. */
type ResponsesContentPart =
	| ResponseInputContent
	| ResponseFunctionCallOutputItem
	| ResponseOutputText
	| ResponseOutputRefusal;

/** The same per-media figures as the chat blocks: the estimate is endpoint-neutral by construction. */
function responsesContentPartTokens(part: ResponsesContentPart): number {
	switch (part.type) {
		case "input_text":
		case "output_text":
			return countTextTokens(part.text);
		case "refusal":
			return countTextTokens(part.refusal);
		case "input_image":
			return IMAGE_TOKEN_ESTIMATE;
		case "input_file":
			return PDF_TOKEN_ESTIMATE;
		default:
			return part satisfies never;
	}
}

function responsesContentTokens(content: string | readonly ResponsesContentPart[]): number {
	if (typeof content === "string") {
		return countTextTokens(content);
	}
	let total = 0;
	for (const part of content) {
		total += responsesContentPartTokens(part);
	}
	return total;
}

/**
 * Item kinds this extension never builds (computer, shell, MCP, references) price zero: nothing here knows what they
 * carry.
 */
function responsesItemTokens(item: ResponseInputItem): number {
	switch (item.type) {
		case undefined:
		case "message":
			return "content" in item ? responsesContentTokens(item.content) : 0;
		case "function_call":
			return countTextTokens(item.name + item.arguments);
		case "function_call_output":
			return responsesContentTokens(item.output);
		case "reasoning":
			// Encrypted ciphertext is not tokens the estimate can see, and the replayed summary is empty.
			return 0;
		default:
			return 0;
	}
}

/** The Responses twin of estimateWireMessagesTokens: callers price the very array they send. */
export function estimateResponsesInputTokens(items: readonly ResponseInputItem[]): number {
	let total = 0;
	for (const item of items) {
		total += responsesItemTokens(item);
	}
	return total;
}

export function estimateToolTokens(
	tools: readonly OpenAIFunctionToolDef[] | readonly FunctionTool[] | undefined
): number {
	if (!tools || tools.length === 0) {
		return 0;
	}
	try {
		return countTextTokens(JSON.stringify(tools));
	} catch {
		return 0;
	}
}
