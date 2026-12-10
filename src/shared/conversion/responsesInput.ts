import type {
	EasyInputMessage,
	ResponseFunctionToolCall,
	ResponseInputContent,
	ResponseInputImage,
	ResponseInputItem,
	ResponseReasoningItem,
} from "openai/resources/responses/responses";
import * as vscode from "vscode";
import { type DataPartWireForm, type DataPartWireGates, dataPartWireForm } from "./dataPartForm";
import {
	type ConvertMessagesOptions,
	collectToolResultContent,
	dataPartDataUrl,
	dataPartFallbackText,
	extractPromptTsxText,
	extractThinkingHistoryEntry,
	logOnce,
	mapRole,
	type ThinkingHistoryEntry,
	TOOL_IMAGES_LEAD_IN,
	type ToolResultContent,
	toolCallArguments,
} from "./messages";
import { isToolResultPart, pairToolCallIds, wireIdKey } from "./toolCallIds";
import { wireToolName } from "./tools";

type ConvertResponsesInputOptions = Pick<ConvertMessagesOptions, "log" | "imageInput" | "audioInput">;

function inputImage(url: string): ResponseInputImage {
	return { type: "input_image", image_url: url, detail: "auto" };
}

/** The input content list admits text, images, and files only, so the "audio" form drops like "none". */
function inputContentBlock(part: vscode.LanguageModelDataPart, wire: DataPartWireForm): ResponseInputContent | null {
	switch (wire.form) {
		case "image":
			return inputImage(dataPartDataUrl(part));
		case "pdf":
			return { type: "input_file", file_data: dataPartDataUrl(part) };
		case "audio":
		case "text":
		case "none":
			return null;
		default:
			return wire satisfies never;
	}
}

function functionCall(callId: string, part: vscode.LanguageModelToolCallPart): ResponseFunctionToolCall {
	return {
		type: "function_call",
		call_id: callId,
		name: wireToolName(part.name),
		arguments: toolCallArguments(part.input),
	};
}

/** The summary stays empty: the ciphertext is the whole replay, and the host keeps the readable text for display. */
function reasoningItem(entry: Extract<ThinkingHistoryEntry, { kind: "encrypted" }>): ResponseReasoningItem {
	return { type: "reasoning", id: entry.id, summary: [], encrypted_content: entry.encryptedContent };
}

/**
 * An output stays the flattened text and its images ride a user message after the turn's outputs, the chat path's
 * proven shape; LiteLLM's bridge support for list-valued output is unverified.
 */
function toolImagesMessage(urls: readonly string[]): EasyInputMessage {
	return { role: "user", content: [{ type: "input_text", text: TOOL_IMAGES_LEAD_IN }, ...urls.map(inputImage)] };
}

function outputCallId(item: ResponseInputItem): string | undefined {
	return item.type === "function_call_output" ? (item.call_id ?? undefined) : undefined;
}

/** What the emitter places as one unit: a message's function calls travel together, every other item alone. */
interface Placement {
	items: readonly ResponseInputItem[];
	toolImages?: readonly string[] | undefined;
}

/**
 * The flat input list of a Responses request, from the same history convertMessages reads. Per message: reasoning
 * items, the assistant text, function calls, function call outputs, then the images their results carried as one
 * user message with a fixed lead-in. Total: a history validation rejects still converts.
 */
export function convertResponsesInput(
	messages: readonly vscode.LanguageModelChatRequestMessage[],
	options?: ConvertResponsesInputOptions
): ResponseInputItem[] {
	const log = options?.log;
	const gates: DataPartWireGates = {
		imageInput: options?.imageInput === true,
		audioInput: options?.audioInput === true,
	};
	const logDroppedDataPart = logOnce(log);
	const logDroppedThinking = logOnce(log);
	// One pairing decides every wire id; validation rejects on the same analysis, so both halves of a pair always ship
	// the same id.
	const pairing = pairToolCallIds(messages);
	const out: ResponseInputItem[] = [];
	// Tool-result images wait for the run of outputs to end, so one lead-in covers every output of the turn.
	let pendingToolImages: string[] = [];
	// Tool calls may ride non-assistant messages with their answers arriving messages later, and a bridged backend
	// wants every answer directly after its call: while any call is open, everything but its answers defers until the
	// turns close, the chat path's rule.
	const openCalls = new Map<string, number>();
	let openTotal = 0;
	const deferred: Placement[] = [];
	const place = ({ items, toolImages }: Placement): void => {
		if (items[0]?.type !== "function_call_output" && pendingToolImages.length > 0) {
			out.push(toolImagesMessage(pendingToolImages));
			pendingToolImages = [];
		}
		for (const item of items) {
			const answered = outputCallId(item);
			if (item.type === "function_call") {
				openCalls.set(item.call_id, (openCalls.get(item.call_id) ?? 0) + 1);
				openTotal++;
			} else if (answered !== undefined && (openCalls.get(answered) ?? 0) > 0) {
				openCalls.set(answered, (openCalls.get(answered) ?? 0) - 1);
				openTotal--;
			}
			out.push(item);
		}
		if (toolImages) {
			// Attached only now, so a deferred output's images cannot flush ahead of the output they came from.
			pendingToolImages.push(...toolImages);
		}
	};
	const mustDefer = ({ items }: Placement): boolean => {
		const [first] = items;
		const answered = first === undefined ? undefined : outputCallId(first);
		return openTotal > 0 && !(answered !== undefined && (openCalls.get(answered) ?? 0) > 0);
	};
	const emit = (placement: Placement): void => {
		if (mustDefer(placement)) {
			deferred.push(placement);
			return;
		}
		place(placement);
		// Drain by first-emittable, not head-only: deferred function calls reopen a turn, and their answers may sit
		// behind other deferrals. Terminates because every iteration removes one entry.
		for (;;) {
			const index = deferred.findIndex((entry) => !mustDefer(entry));
			if (index < 0) {
				break;
			}
			const [entry] = deferred.splice(index, 1);
			if (entry) {
				place(entry);
			}
		}
	};

	for (const [messageIndex, m] of messages.entries()) {
		const role = mapRole(m, log);
		const textParts: string[] = [];
		const contentBlocks: ResponseInputContent[] = [];
		const reasoning: ResponseReasoningItem[] = [];
		const calls: ResponseFunctionToolCall[] = [];
		const results: { callId: string; content: ToolResultContent }[] = [];

		for (const [partIndex, part] of (m.content ?? []).entries()) {
			// The pairing covers every tool-call and tool-result part; `?? part.callId` only satisfies the type.
			const wireId = pairing.wireIds.get(wireIdKey(messageIndex, partIndex));
			if (part instanceof vscode.LanguageModelTextPart) {
				textParts.push(part.value);
			} else if (part instanceof vscode.LanguageModelToolCallPart) {
				calls.push(functionCall(wireId ?? part.callId, part));
			} else if (isToolResultPart(part)) {
				results.push({
					callId: wireId ?? part.callId,
					content: collectToolResultContent(part, gates, logDroppedDataPart),
				});
			} else if (part instanceof vscode.LanguageModelDataPart) {
				// Only user messages carry binary content blocks, so assistant-side media resolves to text or a drop.
				const wire = dataPartWireForm(part.mimeType, role === "user" ? "user" : "assistant", gates);
				const block = inputContentBlock(part, wire);
				if (block) {
					if (textParts.length > 0) {
						contentBlocks.push({ type: "input_text", text: textParts.join("") });
						textParts.length = 0;
					}
					contentBlocks.push(block);
				} else {
					const decoded = dataPartFallbackText(part, role, logDroppedDataPart);
					if (decoded !== undefined) {
						textParts.push(decoded);
					}
				}
			} else if (part instanceof vscode.LanguageModelPromptTsxPart) {
				const extracted = extractPromptTsxText(part);
				if (extracted) {
					textParts.push(extracted);
				}
			} else if (role === "assistant") {
				const entry = extractThinkingHistoryEntry(part);
				if (entry?.kind === "encrypted") {
					reasoning.push(reasoningItem(entry));
				} else if (entry) {
					// Unsigned text, Anthropic signed blocks, and redacted blocks: nothing on this endpoint carries them.
					logDroppedThinking("Skipping thinking history the Responses endpoint cannot replay");
				}
			}
		}

		for (const item of reasoning) {
			emit({ items: [item] });
		}

		const text = textParts.join("");
		if (role === "assistant" && text) {
			emit({ items: [{ role, content: text }] });
		}

		if (calls.length > 0) {
			emit({ items: calls });
		}

		for (const result of results) {
			emit({
				items: [{ type: "function_call_output", call_id: result.callId, output: result.content.text }],
				toolImages: result.content.imageUrls,
			});
		}

		if (role === "user" && contentBlocks.length > 0) {
			if (textParts.length > 0) {
				contentBlocks.push({ type: "input_text", text });
			}
			emit({ items: [{ role, content: contentBlocks }] });
		} else if (role !== "assistant" && text) {
			emit({ items: [{ role, content: text }] });
		}
	}

	// Only a call that never got its answer leaves a deferral behind; validation rejects such histories before send,
	// but conversion stays total.
	for (const entry of deferred) {
		place(entry);
	}
	if (pendingToolImages.length > 0) {
		out.push(toolImagesMessage(pendingToolImages));
	}
	return out;
}
