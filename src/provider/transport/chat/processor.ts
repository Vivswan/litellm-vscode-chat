import type * as vscode from "vscode";
import type { DataPartCtor } from "../../../shared/conversion/dataPart";
import { dataPartCtor } from "../../../shared/conversion/dataPart";
import { isImageMimeType } from "../../../shared/conversion/mime";
import type { ThinkingPartCtor } from "../../../shared/conversion/thinkingPart";
import { thinkingPartCtor } from "../../../shared/conversion/thinkingPart";
import { errorLabel } from "../../../shared/util/errorLabel";
import { tryParseJSONObject } from "../../../shared/util/json";
import type { AudioBuffer } from "../streaming/media";
import { audioMimeForFormat, decodeBase64DataUrl, decodeBase64Strict } from "../streaming/media";
import type { DecodedToolCall, RequestFacts, ToolCallCut, ToolCallIdSource } from "../streaming/partEmitter";
import { dropCountsUnder, flushArgsText, PartEmitter, toolCallFlushError } from "../streaming/partEmitter";
import { sseFrames } from "../streaming/sse";
import { streamErrorFrame } from "../transportErrors";
import { ToolCallLedger } from "./dedup";
import type { TextParseResult, TextToolCall } from "./textToolCallParser";
import { isTruncatedToolCallText, TextToolCallParser } from "./textToolCallParser";
import { extractThinking } from "./thinking";
import { type ToolCallSlot, ToolCallSlots } from "./toolCallSlots";
import type { ChatCompletionChunk, ChunkAudio, ChunkDelta, ChunkSearchResult } from "./wire";
import { parseChunk } from "./wire";

/**
 * The finish reasons under which the server, not the model, left a pending call's arguments short. A Map, since the
 * key is the server's string: a record read would reach Object.prototype ("constructor").
 */
const FINISH_REASON_CUTS: ReadonlyMap<string, ToolCallCut> = new Map<string, ToolCallCut>([
	["length", "output_limit"],
	["content_filter", "server_cut"],
]);

interface RequestState {
	toolCalls: ToolCallSlots;
	textParser: TextToolCallParser;
	ledger: ToolCallLedger;
	/** One log per request, so a burst of bad entries cannot flood the issue-report buffer. */
	loggedImageSkip: boolean;
	audioBuffer: AudioBuffer | undefined;
	lastFinishReason: string | undefined;
}

function freshRequestState(): RequestState {
	return {
		toolCalls: new ToolCallSlots(),
		textParser: new TextToolCallParser(),
		ledger: new ToolCallLedger(),
		loggedImageSkip: false,
		audioBuffer: undefined,
		lastFinishReason: undefined,
	};
}

export class StreamProcessor {
	private _req: RequestState;
	private readonly _parts: PartEmitter;
	private _log: (message: string, data?: unknown) => void;
	private _audioMime: string;

	constructor(
		toolCallIds: ToolCallIdSource,
		log: (message: string, data?: unknown) => void,
		progress: vscode.Progress<vscode.LanguageModelResponsePart>,
		partCtor: ThinkingPartCtor | null | undefined = thinkingPartCtor,
		dataCtor: DataPartCtor | null | undefined = dataPartCtor,
		request: RequestFacts = {}
	) {
		this._req = freshRequestState();
		this._parts = new PartEmitter(toolCallIds, log, progress, partCtor, dataCtor, request);
		this._log = log;
		this._audioMime = audioMimeForFormat(request.audioFormat);
	}

	/**
	 * Every way a request ends (the finish, an error frame, a reader failure) closes the emitter here, so its two
	 * end-of-request log lines report exactly once.
	 */
	private closeRequest(): void {
		this._parts.close();
		this._req = freshRequestState();
	}

	async processStreamingResponse(
		responseBody: ReadableStream<Uint8Array>,
		token: vscode.CancellationToken
	): Promise<void> {
		this._parts.bindCancellation(token);
		// [DONE] does not end the stream: providers trail usage and sources behind it, so only EOF finishes. It does
		// retire the error-frame rule, so a straggling error cannot fail a reply the user has already watched complete.
		let sawDone = false;
		try {
			for await (const frame of sseFrames(responseBody, token)) {
				if (frame.kind === "done") {
					sawDone = true;
					continue;
				}
				const data = frame.payload;
				let chunk: ChatCompletionChunk | undefined;
				try {
					chunk = parseChunk(JSON.parse(data));
				} catch (e) {
					// Classifications only: neither the raw line nor the JSON error message (V8 embeds an input
					// excerpt) may reach the logs.
					this._log("Skipping malformed SSE line", {
						length: data.length,
						errorClass: errorLabel(e),
					});
					continue;
				}
				if (!chunk) {
					this._log("Skipping malformed SSE line", { length: data.length });
					continue;
				}
				// LiteLLM streams `data: {"error": {...}}` when an upstream dies after the 200, and swallowing it would
				// end the request as a silent truncation. This is NOT the log-and-skip path.
				if (!sawDone && chunk.error && !(chunk.choices && chunk.choices.length > 0)) {
					throw streamErrorFrame(chunk.error);
				}
				this.processDelta(chunk);
			}
		} catch (e) {
			// A failed request has no end-of-stream finish: nothing buffered may flush behind the error.
			this.closeRequest();
			throw e;
		}
		// End-of-stream classification, not an emission guard (the emitter drops parts itself): a cancelled request's
		// leftovers downgrade to logged drops and raise no flush error.
		this.endOfStream(token);
	}

	/**
	 * The one finish, run at EOF. The pending reasoning goes out before the token is read: the host may cancel inside
	 * that very progress callback. A harness that feeds processDelta directly calls it, with no token, to mirror the
	 * transport loop.
	 */
	endOfStream(token?: vscode.CancellationToken): void {
		try {
			this._parts.flushThinking();
			this.finishStream(!token?.isCancellationRequested);
		} finally {
			this.closeRequest();
		}
	}

	/** Chunk-root and provider-specific sources; Perplexity repeats the list per chunk, recordSource dedupes. */
	private collectSources(
		citations: readonly string[] | undefined,
		searchResults: readonly ChunkSearchResult[] | undefined
	): void {
		for (const url of citations ?? []) {
			this._parts.recordSource(url, undefined);
		}
		for (const result of searchResults ?? []) {
			this._parts.recordSource(result.url, result.title);
		}
	}

	processDelta(chunk: ChatCompletionChunk): boolean {
		let emitted = false;

		if (chunk.usage) {
			// Runs before the empty-choices early return below, so the standard trailer chunk (choices: []) is
			// captured.
			this._parts.retainUsage(chunk.usage);
		}

		// Chunk-root sources (Perplexity via LiteLLM repeats them on every chunk, including choice-less ones) collect
		// before the choice gate so none are lost.
		this.collectSources(chunk.citations, chunk.search_results);

		const choice = chunk.choices?.[0];
		if (!choice) {
			return false;
		}
		const delta = choice.delta;
		this.collectSources(undefined, delta?.search_results);

		for (const thinking of extractThinking(choice, delta)) {
			if (this._parts.emitThinking(thinking)) {
				emitted = true;
			}
		}

		if (delta?.refusal) {
			this._parts.emitRefusal(delta.refusal);
			emitted = true;
		}

		if (delta?.annotations) {
			for (const annotation of delta.annotations) {
				this._parts.recordSource(annotation.url_citation?.url, annotation.url_citation?.title);
			}
		}

		if (delta?.content !== undefined && delta.content !== null) {
			const texts =
				typeof delta.content === "string"
					? [delta.content]
					: delta.content.flatMap((block) =>
							block.type === "text" && typeof block.text === "string" ? [block.text] : []
						);
			for (const text of texts) {
				if (this.processTextContent(text).emittedAny) {
					emitted = true;
				}
			}
		}

		if (delta?.images && delta.images.length > 0) {
			if (this.processImagesDelta(delta.images)) {
				emitted = true;
			}
		}

		if (delta?.audio) {
			// The transcript is the model's textual output (a gpt-4o-audio turn has no delta.content), so it streams as
			// ordinary text, independently of DataPart support, which only gates the binary clip.
			if (delta.audio.transcript) {
				if (this.processTextContent(delta.audio.transcript).emittedAny) {
					emitted = true;
				}
			}
			if (this.processAudioDelta(delta.audio)) {
				emitted = true;
			}
		}

		if (delta?.tool_calls) {
			if (delta.tool_calls.length > 0) {
				this._parts.beginToolCalls();
			}

			for (const tc of delta.tool_calls) {
				const slot = this._req.toolCalls.accept(tc);
				if (slot !== undefined) {
					this.tryEmitBufferedToolCall(slot);
				}
			}
		}

		if (choice.finish_reason !== undefined) {
			this._req.lastFinishReason = choice.finish_reason;
		}

		return emitted;
	}

	private processImagesDelta(images: NonNullable<ChunkDelta["images"]>): boolean {
		if (!this._parts.canEmitDataParts()) {
			return false;
		}
		let emitted = false;
		for (const image of images) {
			const url = image.image_url?.url;
			const decoded = url === undefined ? undefined : decodeBase64DataUrl(url);
			// The image/* gate kills both a mislabeled DataPart and the second-order round-trip where a text-mime
			// part's bytes would re-enter assistant text on the next turn.
			if (!decoded || decoded.bytes.length === 0 || !isImageMimeType(decoded.mime)) {
				if (!this._req.loggedImageSkip) {
					this._req.loggedImageSkip = true;
					// Classification only: the raw field can carry response-derived text.
					this._log("Skipping generated image without a decodable image data URL");
				}
				continue;
			}
			if (this._parts.emitDataPart(decoded.bytes, decoded.mime)) {
				emitted = true;
			}
		}
		return emitted;
	}

	/**
	 * Generated audio accumulates instead of streaming out per delta: real deployments fragment delta.audio.data into
	 * base64 pieces that need not align to 4-character groups, so only the concatenation is decodable.
	 *
	 * The mime derives from the request's audio.format (the wire delta carries no format field); see
	 * audioMimeForFormat.
	 */
	private processAudioDelta(audio: ChunkAudio): boolean {
		if (!this._parts.canEmitDataParts()) {
			return false;
		}
		let emitted = false;
		const previous = this._req.audioBuffer;
		if (previous !== undefined && previous.id !== undefined && audio.id !== undefined && audio.id !== previous.id) {
			emitted = this.flushAudioBuffer();
		}
		const buffer = this._req.audioBuffer ?? { id: undefined, base64: "" };
		// Real deployments send the id on the first fragment only, so the first observed id sticks.
		buffer.id = buffer.id ?? audio.id;
		buffer.base64 += audio.data ?? "";
		this._req.audioBuffer = buffer;
		return emitted;
	}

	private flushAudioBuffer(): boolean {
		const buffer = this._req.audioBuffer;
		this._req.audioBuffer = undefined;
		if (buffer === undefined || buffer.base64 === "") {
			return false;
		}
		const bytes = decodeBase64Strict(buffer.base64);
		if (bytes === undefined || bytes.length === 0) {
			this._log("Skipping generated audio without a decodable payload");
			return false;
		}
		return this._parts.emitDataPart(bytes, this._audioMime);
	}

	processTextContent(input: string): { emittedText: boolean; emittedAny: boolean } {
		// Content follows the reasoning: a text tool call the parser holds back would otherwise keep the pending
		// reasoning waiting until the call closes. An empty string, which some backends send beside every reasoning
		// delta, is no content.
		if (input !== "") {
			this._parts.flushThinking();
		}
		const result: TextParseResult = this._req.textParser.push(input);
		let emittedText = false;
		let emittedAny = false;

		for (const event of result.events) {
			if (event.type === "text") {
				this._parts.emitText(event.text);
				emittedText = true;
				emittedAny = true;
				continue;
			}
			const call = event.call;
			if (this._req.ledger.alreadyHandled(call.seq)) {
				continue;
			}
			// A COMPLETE call's end token arrived, so its argument section is final: an explicit-but-empty section
			// reads as the no-argument call (the parser only synthesizes "{}" when the argument-begin token itself is
			// absent).
			const parsed = tryParseJSONObject(flushArgsText(call.args));
			if (!parsed.ok) {
				// Classification only: the name and arguments are response text.
				this._log("Dropping inline tool call with invalid JSON arguments", { argsLength: call.args.length });
				continue;
			}
			if (this.emitInlineToolCall(call, parsed.value)) {
				emittedAny = true;
			}
		}

		const provisional = result.provisionalCall;
		if (provisional && !this._req.ledger.alreadyHandled(provisional.seq)) {
			const parsed = tryParseJSONObject(provisional.args);
			if (parsed.ok) {
				this._req.ledger.markHandled(provisional.seq);
				if (this.emitInlineToolCall(provisional, parsed.value)) {
					emittedAny = true;
				}
			}
		}

		return { emittedText, emittedAny };
	}

	private emitInlineToolCall(call: TextToolCall, parsedArgs: Record<string, unknown>): boolean {
		const name = call.name ?? "unknown_tool";
		const contentKey = `${name}:${JSON.stringify(parsedArgs)}`;
		if (this._req.ledger.inlineAlreadyEmitted(name, call.index, contentKey)) {
			return false;
		}
		const emitted = this.emitToolCall({ name, parsedArgs });
		// Registered even when suppressed as a cross-channel duplicate: either way this inline call is accounted for,
		// and a replay of it must not emit.
		this._req.ledger.recordInlineEmission(name, call.index, contentKey);
		return emitted;
	}

	private emitToolCall(call: DecodedToolCall, slot?: ToolCallSlot): boolean {
		const source = slot === undefined ? "inline" : "delta";
		const key = `${call.name}:${JSON.stringify(call.parsedArgs)}`;

		const retireBuffer = () => {
			if (slot !== undefined) {
				this._req.toolCalls.retire(slot);
			}
		};

		if (this._req.ledger.shouldSuppress(source, key)) {
			retireBuffer();
			// Classification only: the tool name can be response text on the inline channel.
			this._log("Suppressing tool call already emitted via the other channel", { source });
			return false;
		}

		this._req.ledger.recordEmission(source, key);
		this._parts.emitToolCall(call);
		retireBuffer();
		return true;
	}

	private tryEmitBufferedToolCall(slot: ToolCallSlot): void {
		const buf = this._req.toolCalls.get(slot);
		if (!buf?.name) {
			return;
		}
		const parsed = tryParseJSONObject(buf.args);
		if (!parsed.ok) {
			return;
		}
		this.emitToolCall({ id: buf.id, name: buf.name, parsedArgs: parsed.value }, slot);
	}

	/**
	 * finishedNormally is false only when the request was cancelled: unparseable leftovers then downgrade to logged
	 * drops and accumulated media is discarded. flushArgsText's empty-argument reading applies only when the decoder
	 * recorded no cut and the request ran to its end: under any cut, or a cancel, a call left without argument bytes
	 * classifies instead of running with arguments the model never sent.
	 */
	private finishStream(finishedNormally: boolean): void {
		const { lastFinishReason } = this._req;
		const cut = lastFinishReason === undefined ? undefined : FINISH_REASON_CUTS.get(lastFinishReason);
		const emptyArgsAreNoArgs = finishedNormally && cut === undefined;
		const finalArgsText = (args: string) => (emptyArgsAreNoArgs ? flushArgsText(args) : args);
		let invalidCount = 0;

		for (const [slot, buf] of this._req.toolCalls.entries()) {
			const parsed = tryParseJSONObject(finalArgsText(buf.args));
			if (!parsed.ok) {
				// Classification only: buffered arguments are response text, and so is a server-minted call id.
				this._log("Invalid JSON for tool call", {
					index: typeof slot === "number" ? slot : "none",
					argsLength: buf.args.length,
				});
				invalidCount++;
				continue;
			}
			this.emitToolCall({ id: buf.id, name: buf.name ?? "unknown_tool", parsedArgs: parsed.value }, slot);
		}

		const rest = this._req.textParser.flush();
		const call = rest.provisionalCall;
		if (call && !this._req.ledger.alreadyHandled(call.seq)) {
			const parsed = tryParseJSONObject(finalArgsText(call.args));
			if (parsed.ok) {
				this._req.ledger.markHandled(call.seq);
				this.emitInlineToolCall(call, parsed.value);
			} else {
				// Classification only: the name and arguments are response text.
				this._log("Dropping unterminated inline tool call with invalid JSON arguments", {
					argsLength: call.args.length,
				});
				invalidCount++;
			}
		}
		const trailingText = rest.events
			.filter((e): e is { type: "text"; text: string } => e.type === "text")
			.map((e) => e.text)
			.join("");
		if (trailingText) {
			if (isTruncatedToolCallText(trailingText)) {
				// Classification only: the held-back text is response content.
				this._log("Dropping trailing partial control token text at end of stream", {
					length: trailingText.length,
				});
			} else {
				this._parts.emitText(trailingText);
			}
		}

		if (!finishedNormally) {
			this._req.audioBuffer = undefined;
			return;
		}
		this.flushAudioBuffer();

		if (invalidCount > 0) {
			throw toolCallFlushError(dropCountsUnder(cut ?? "invalid_json", invalidCount));
		}

		this._parts.finish();
	}
}
