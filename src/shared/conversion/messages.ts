import * as vscode from "vscode";
import { type DataPartWireForm, type DataPartWireGates, dataPartWireForm } from "./dataPartForm";
import { isImageMimeType, isSafeMimeType, isTextMimeType } from "./mime";
import { encryptedReasoningStampSchema, thinkingPartCtor } from "./thinkingPart";
import { isToolResultPart, pairToolCallIds, wireIdKey } from "./toolCallIds";
import { wireToolName } from "./tools";
import type {
	OpenAIChatContentBlock,
	OpenAIChatFileContentBlock,
	OpenAIChatImageUrlContentBlock,
	OpenAIChatInputAudioContentBlock,
	OpenAIChatMessage,
	OpenAIChatRole,
	OpenAIThinkingBlock,
	OpenAIToolCall,
} from "./wire";

type LogFn = (message: string, data?: unknown) => void;

/**
 * Parts a gate excludes take the same drop-and-log paths as if no wire mapping existed. Capabilities decide what goes
 * on the wire; nothing here injects a request parameter.
 */
export interface ConvertMessagesOptions {
	log?: LogFn | undefined;
	imageInput?: boolean | undefined;
	audioInput?: boolean | undefined;
	/** The model's replay_reasoning_content capability: see OpenAIAssistantMessage.reasoning_content. */
	replayReasoningContent?: boolean | undefined;
}

/**
 * A media-heavy history would otherwise evict the whole issue-report buffer on every turn: one drop log per
 * conversion, whether the part rode a tool result or a turn of its own.
 */
export function logOnce(log: LogFn | undefined): LogFn {
	let logged = false;
	return (message, data) => {
		if (!logged) {
			logged = true;
			log?.(message, data);
		}
	};
}

/** The data URL the image and file blocks of both endpoints carry a binary part as. */
export function dataPartDataUrl(part: vscode.LanguageModelDataPart): string {
	return `data:${part.mimeType.toLowerCase()};base64,${Buffer.from(part.data).toString("base64")}`;
}

function imageUrlBlock(url: string): OpenAIChatImageUrlContentBlock {
	return { type: "image_url", image_url: { url } };
}

function convertDataPartToContentBlock(
	part: vscode.LanguageModelDataPart,
	wire: DataPartWireForm
): OpenAIChatImageUrlContentBlock | OpenAIChatFileContentBlock | OpenAIChatInputAudioContentBlock | null {
	switch (wire.form) {
		case "image":
			return imageUrlBlock(dataPartDataUrl(part));
		case "pdf":
			return { type: "file", file: { file_data: dataPartDataUrl(part) } };
		case "audio":
			return {
				type: "input_audio",
				input_audio: { data: Buffer.from(part.data).toString("base64"), format: wire.format },
			};
		case "text":
		case "none":
			return null;
		default:
			return wire satisfies never;
	}
}

function decodeDataPartText(part: vscode.LanguageModelDataPart): string | null {
	if (isTextMimeType(part.mimeType)) {
		return new TextDecoder().decode(part.data);
	}
	return null;
}

/**
 * What a data part with no block at its position contributes: its decoded text, or nothing after the drop log. The
 * mime is model-controlled on assistant turns and this log feeds the issue-report buffer, so it is allowlisted by
 * shape.
 */
export function dataPartFallbackText(
	part: vscode.LanguageModelDataPart,
	role: Exclude<OpenAIChatRole, "tool">,
	logDrop: LogFn
): string | undefined {
	const decoded = decodeDataPartText(part);
	if (decoded !== null) {
		return decoded;
	}
	logDrop("Skipping LanguageModelDataPart with no wire mapping", {
		role,
		mimeType: isSafeMimeType(part.mimeType) ? part.mimeType : "unparseable",
	});
	return undefined;
}

/** JSON.stringify returns undefined for values with no JSON rendering, so callers must treat undefined as dropped. */
export function extractPromptTsxText(part: vscode.LanguageModelPromptTsxPart): string | undefined {
	if (typeof part.value === "string") {
		return part.value;
	}
	if (part.value !== undefined && part.value !== null) {
		try {
			return JSON.stringify(part.value);
		} catch {
			return undefined;
		}
	}
	return undefined;
}

export function mapRole(message: vscode.LanguageModelChatRequestMessage, log?: LogFn): Exclude<OpenAIChatRole, "tool"> {
	if (message.role === vscode.LanguageModelChatMessageRole.User) {
		return "user";
	}
	if (message.role === vscode.LanguageModelChatMessageRole.Assistant) {
		return "assistant";
	}
	// VS Code sends role 3 for system messages via a proposed API; the stable enum only declares User and Assistant.
	if ((message.role as number) !== 3) {
		log?.("Unknown message role; treating as system", { role: message.role });
	}
	return "system";
}

/** One tool result flattened: its text, and the image data URLs each endpoint places in its own way. */
export interface ToolResultContent {
	text: string;
	imageUrls: string[];
}

export function collectToolResultContent(
	pr: vscode.LanguageModelToolResultPart,
	gates: DataPartWireGates,
	logDrop: LogFn
): ToolResultContent {
	const imageUrls: string[] = [];
	let text = "";
	for (const c of pr.content ?? []) {
		if (c instanceof vscode.LanguageModelTextPart) {
			text += c.value;
		} else if (c instanceof vscode.LanguageModelDataPart) {
			const wire = dataPartWireForm(c.mimeType, "toolResult", gates);
			if (wire.form === "text") {
				text += decodeDataPartText(c) ?? "";
			} else if (wire.form === "image") {
				imageUrls.push(dataPartDataUrl(c));
			} else if (isImageMimeType(c.mimeType)) {
				logDrop("Tool returned image data which cannot be forwarded as tool result text");
			} else {
				// PDF and audio blocks exist only on user messages, so the drop is logged like the non-vision image case
				// above (through the caller's once-per-conversion flag). The mime is tool-controlled and this log feeds the
				// issue-report buffer, so it is allowlisted by shape.
				logDrop("Tool returned media with no tool-result wire mapping", {
					mimeType: isSafeMimeType(c.mimeType) ? c.mimeType : "unparseable",
				});
			}
		} else if (c instanceof vscode.LanguageModelPromptTsxPart) {
			const extracted = extractPromptTsxText(c);
			if (extracted) {
				text += extracted;
			}
		} else if (typeof c === "string") {
			text += c;
		} else {
			try {
				text += JSON.stringify(c);
			} catch {
				/* ignore */
			}
		}
	}
	return { text, imageUrls };
}

/**
 * The exact arguments string the wire carries: stringify returns undefined for an input whose toJSON yields no
 * rendering, and the wire requires a string, so that and a throwing input both ship "{}".
 */
export function toolCallArguments(input: unknown): string {
	try {
		return JSON.stringify(input ?? {}) ?? "{}";
	} catch {
		return "{}";
	}
}

/**
 * A constant, never response-derived text: it tells the model these blocks are tool output, not a new user question.
 */
export const TOOL_IMAGES_LEAD_IN = "Images returned by the tool calls above:";

export type ThinkingHistoryEntry =
	| { kind: "unsigned"; text: string }
	| { kind: "signed"; text: string; signature: string }
	| { kind: "redacted"; data: string }
	| { kind: "encrypted"; id: string; encryptedContent: string };

export function extractThinkingHistoryEntry(part: unknown): ThinkingHistoryEntry | undefined {
	if (!part || typeof part !== "object" || part instanceof vscode.LanguageModelToolCallPart) {
		return undefined;
	}
	const record = part as { value?: unknown; metadata?: unknown };
	const metadata =
		record.metadata && typeof record.metadata === "object"
			? (record.metadata as { type?: unknown; signature?: unknown; data?: unknown })
			: undefined;
	const text = typeof record.value === "string" ? record.value : "";
	if (metadata?.type === "redacted_thinking" && typeof metadata.data === "string") {
		return { kind: "redacted", data: metadata.data };
	}
	if (typeof metadata?.signature === "string") {
		return { kind: "signed", text, signature: metadata.signature };
	}
	// A stamp missing a field is not ours: the part classifies below as it always did.
	const stamp = encryptedReasoningStampSchema.safeParse(metadata);
	if (stamp.success) {
		return { kind: "encrypted", id: stamp.data.id, encryptedContent: stamp.data.encrypted_content };
	}
	if (thinkingPartCtor && part instanceof thinkingPartCtor) {
		return { kind: "unsigned", text };
	}
	return undefined;
}

interface FoldedThinking {
	readonly blocks: OpenAIThinkingBlock[];
	/** The unsigned text no signature closed: a provider that never signs (DeepSeek's reasoning_content) leaves all of it here. */
	readonly unsignedText: string;
}

/**
 * Signatures may stream in a separate, empty-text part after the text they sign, so unsigned text accumulates until a
 * signature closes the block and belongs to that block. What no signature closed is returned beside the blocks: the
 * caller replays it as reasoning_content when the model's capability says so, and drops it otherwise, since Anthropic
 * rejects replayed thinking it did not sign.
 */
function foldThinkingBlocks(entries: readonly ThinkingHistoryEntry[]): FoldedThinking {
	const blocks: OpenAIThinkingBlock[] = [];
	let pendingText = "";
	for (const entry of entries) {
		switch (entry.kind) {
			case "redacted":
				blocks.push({ type: "redacted_thinking", data: entry.data });
				pendingText = "";
				break;
			case "signed":
				blocks.push({ type: "thinking", thinking: pendingText + entry.text, signature: entry.signature });
				pendingText = "";
				break;
			case "unsigned":
				pendingText += entry.text;
				break;
			case "encrypted":
				// The chat wire has no block for it; responsesInput.ts replays the stamp on its own endpoint.
				break;
		}
	}
	return { blocks, unsignedText: pendingText };
}

/** Prompt-cache markers are not placed here; promptCache.ts owns them as a pass over the converted request. */
export function convertMessages(
	messages: readonly vscode.LanguageModelChatRequestMessage[],
	options?: ConvertMessagesOptions
): OpenAIChatMessage[] {
	const log = options?.log;
	const gates: DataPartWireGates = {
		imageInput: options?.imageInput === true,
		audioInput: options?.audioInput === true,
	};
	const replayReasoningContent = options?.replayReasoningContent === true;
	const out: OpenAIChatMessage[] = [];
	// OpenAI requires every tool message of a tool_calls turn to directly follow its assistant message, so the flush
	// waits for the first non-tool message: exactly one image message per turn, after its last tool message, never
	// interleaved.
	let pendingToolImages: OpenAIChatImageUrlContentBlock[] = [];
	// Tool calls may ride non-assistant messages with their answers arriving messages later, so the backend adjacency
	// rule above needs a wire-level guarantee: while any call is open, everything but its answers defers until the
	// turns close.
	const openCalls = new Map<string, number>();
	let openTotal = 0;
	const deferred: { message: OpenAIChatMessage; toolImages?: OpenAIChatImageUrlContentBlock[] | undefined }[] = [];
	const emit = (message: OpenAIChatMessage, toolImages?: OpenAIChatImageUrlContentBlock[]): void => {
		if (message.role !== "tool" && pendingToolImages.length > 0) {
			out.push({ role: "user", content: [{ type: "text", text: TOOL_IMAGES_LEAD_IN }, ...pendingToolImages] });
			pendingToolImages = [];
		}
		if (message.role === "assistant") {
			for (const call of message.tool_calls ?? []) {
				openCalls.set(call.id, (openCalls.get(call.id) ?? 0) + 1);
				openTotal++;
			}
		} else if (message.role === "tool") {
			const count = openCalls.get(message.tool_call_id) ?? 0;
			if (count > 0) {
				openCalls.set(message.tool_call_id, count - 1);
				openTotal--;
			}
		}
		out.push(message);
		if (toolImages) {
			// Attached only now, so a deferred tool message's images cannot flush ahead of the tool message they came
			// from.
			pendingToolImages.push(...toolImages);
		}
	};
	const mustDefer = (message: OpenAIChatMessage): boolean =>
		openTotal > 0 && !(message.role === "tool" && (openCalls.get(message.tool_call_id) ?? 0) > 0);
	const push = (message: OpenAIChatMessage, toolImages?: OpenAIChatImageUrlContentBlock[]): void => {
		if (mustDefer(message)) {
			deferred.push({ message, toolImages });
			return;
		}
		emit(message, toolImages);
		// Drain by first-emittable, not head-only: emitting a deferred tool_calls message reopens a turn, and its
		// answers may sit behind other deferrals. Terminates because every iteration removes one entry.
		for (;;) {
			const index = deferred.findIndex((entry) => !mustDefer(entry.message));
			if (index < 0) {
				break;
			}
			const [entry] = deferred.splice(index, 1);
			if (entry) {
				emit(entry.message, entry.toolImages);
			}
		}
	};
	const logDroppedDataPart = logOnce(log);
	// One pairing decides every wire id; validation rejects on the same analysis, so both halves of a pair always ship
	// the same id.
	const pairing = pairToolCallIds(messages);
	for (const [messageIndex, m] of messages.entries()) {
		const role = mapRole(m, log);
		const textParts: string[] = [];
		const toolCalls: OpenAIToolCall[] = [];
		const toolResults: { callId: string; content: ToolResultContent }[] = [];
		const contentBlocks: OpenAIChatContentBlock[] = [];
		const thinkingEntries: ThinkingHistoryEntry[] = [];

		for (const [partIndex, part] of (m.content ?? []).entries()) {
			if (part instanceof vscode.LanguageModelTextPart) {
				textParts.push(part.value);
			} else if (part instanceof vscode.LanguageModelToolCallPart) {
				// The pairing covers every tool-call part; `?? part.callId` only satisfies the type.
				const id = pairing.wireIds.get(wireIdKey(messageIndex, partIndex)) ?? part.callId;
				toolCalls.push({
					id,
					type: "function",
					function: { name: wireToolName(part.name), arguments: toolCallArguments(part.input) },
				});
			} else if (isToolResultPart(part)) {
				toolResults.push({
					callId: pairing.wireIds.get(wireIdKey(messageIndex, partIndex)) ?? part.callId,
					content: collectToolResultContent(part, gates, logDroppedDataPart),
				});
			} else if (part instanceof vscode.LanguageModelDataPart) {
				// Only user messages carry binary content blocks on the wire, so assistant-side media resolves to
				// "text" or "none" and the turn's TEXT is always kept - moving it into contentBlocks would hand it to a
				// branch only user messages drain.
				const wire = dataPartWireForm(part.mimeType, role === "user" ? "user" : "assistant", gates);
				const block = convertDataPartToContentBlock(part, wire);
				if (block) {
					if (textParts.length > 0) {
						contentBlocks.push({ type: "text", text: textParts.join("") });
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
			} else {
				const thinkingEntry = role === "assistant" ? extractThinkingHistoryEntry(part) : undefined;
				if (thinkingEntry) {
					thinkingEntries.push(thinkingEntry);
				}
			}
		}

		const { blocks: thinkingBlocks, unsignedText } = foldThinkingBlocks(thinkingEntries);
		const thinking = {
			...(thinkingBlocks.length > 0 ? { thinking_blocks: thinkingBlocks } : {}),
			// Every assistant message of the turn, a turn with no reasoning included: DeepSeek checks presence.
			...(replayReasoningContent ? { reasoning_content: unsignedText } : {}),
		};

		if (toolCalls.length > 0) {
			push({
				role: "assistant",
				// A non-assistant turn's text stays on its own message below;
				// copying it here would ship it twice and misattribute the speaker.
				content: (role === "assistant" ? textParts.join("") : "") || undefined,
				tool_calls: toolCalls,
				...thinking,
			});
		}

		// Tool messages carry flat text only: LiteLLM forwards tool-message content verbatim and OpenAI-family models
		// reject image blocks there, so the images ride a user message after the turn instead.
		for (const tr of toolResults) {
			push(
				{ role: "tool", tool_call_id: tr.callId, content: tr.content.text },
				tr.content.imageUrls.map(imageUrlBlock)
			);
		}

		if (role === "user" && contentBlocks.length > 0) {
			if (textParts.length > 0) {
				contentBlocks.push({ type: "text", text: textParts.join("") });
			}
			push({ role, content: contentBlocks });
		} else if (role === "assistant") {
			const text = toolCalls.length === 0 ? textParts.join("") : "";
			if (text) {
				push({ role, content: text, ...thinking });
			} else if (toolCalls.length === 0 && thinkingBlocks.length > 0) {
				// A signed thinking block must replay even when its assistant turn carried no text or tool calls.
				push({ role, content: "", ...thinking });
			}
		} else {
			const text = textParts.join("");
			if (text) {
				push({ role, content: text });
			}
		}
	}
	// Only a call that never got its answer leaves a deferral behind; validation rejects such histories before send,
	// but conversion stays total.
	for (const entry of deferred) {
		emit(entry.message, entry.toolImages);
	}
	if (pendingToolImages.length > 0) {
		out.push({ role: "user", content: [{ type: "text", text: TOOL_IMAGES_LEAD_IN }, ...pendingToolImages] });
	}
	return out;
}
