import * as assert from "node:assert";
import * as fc from "fast-check";
import * as vscode from "vscode";
import { ResponsesStreamProcessor } from "../../../../provider/transport/responses/processor";
import { RequestError } from "../../../../provider/transport/transportErrors";
import type { ThinkingPartCtor } from "../../../../shared/conversion/thinkingPart";
import { MirroredError } from "../../../../shared/mirroredError";
import { isRecord, tryParseJSONObject } from "../../../../shared/util/json";
import type { FuzzEvent } from "../../../fuzzCorpus";
import { FUZZ_CORPUS } from "../../../fuzzCorpus";
import {
	appliesOnResponses,
	cutCall,
	dropItemDone,
	endFailed,
	endIncomplete,
	insertErrorEvent,
	insertOrphanDelta,
	interleaveCallDeltas,
	mutateResponsesStream,
	type OrphanDeltaText,
	openedCalls,
	RESPONSES_EVENT_KIND_WEIGHTS,
	RESPONSES_MUTATION_KINDS,
	RESPONSES_TAIL_EVENT_KINDS,
	type ResponsesWireEvent,
	responsesWireEvents,
	shareItemId,
	truncateCallArguments,
} from "../../../fuzzResponses";
import {
	type AssembledStream,
	assemble,
	chunkOf,
	cutAt,
	makePropertyEvent,
	makeTailEvent,
	mulberry32,
	newGeneratorState,
	resolveFuzzSeed,
	UNICODE_WORDS,
} from "../../../fuzzStream";
import { expectDefined, FakeDataPart } from "../../../pureHelpers";

/**
 * The chat generators' events, rendered into OpenAI's Responses grammar by the fake's renderer, drive the Responses
 * decoder against the same oracle the chat suites use (fuzzResponses.ts names the expectations that do not hold here).
 * The mutation properties then bend the rendered stream in the ways the chat generators cannot spell, each against the
 * clean run of the same stream. A shrunk counterexample is a FuzzEvent[] plus the mutation's coordinates; the
 * FuzzEvent[] pins in fuzzCorpus.ts, the mutation as an example test in processor.test.ts.
 */

const NUM_RUNS = Number(process.env.FUZZ_RUNS) || 200;
const SEED = resolveFuzzSeed();

/** How much of a failing event list an assertion message carries; the seed reproduces the rest. */
const SHOWN_EVENTS_CHARS = 6000;

const FLUSH_ERROR_PREFIX = "Tool call flush failed at end of stream: ";
const STREAM_ERROR_FRAME_CLASSIFICATION = "RequestError(http, in-band stream error frame";

/** The two mirrors the flush error carries for one cut call, by the reason the terminal event named. */
const ONE_CUT_CALL_MIRROR = {
	max_output_tokens: `${FLUSH_ERROR_PREFIX}output limit cut 1 tool call(s) mid-arguments (output limit 1, server cut 0, invalid JSON 0)`,
	server_cut: `${FLUSH_ERROR_PREFIX}the server cut 1 tool call(s) mid-arguments (output limit 0, server cut 1, invalid JSON 0)`,
} as const;

const ONE_INVALID_JSON_MIRROR = `${FLUSH_ERROR_PREFIX}1 tool call(s) with invalid JSON arguments (output limit 0, server cut 0, invalid JSON 1)`;

/**
 * What each orphan delta's bytes flush to on an uncut stream, hand-authored: nothing and blanks are the no-argument
 * call, an object is itself, and the rest are one invalid-JSON drop. The record type holds the table to the mutator's
 * list of deltas.
 */
const ORPHAN_OUTCOMES: Readonly<Record<OrphanDeltaText, Record<string, unknown> | "invalid">> = {
	"": {},
	" ": {},
	"{}": {},
	'{"seq":99}': { seq: 99 },
	'{"q":': "invalid",
	nope: "invalid",
	"[1]": "invalid",
};

const DROP_LOGS: ReadonlySet<string> = new Set(["Invalid JSON for tool call", "Dropping incomplete tool call"]);

class FakeThinkingPart {
	constructor(
		public text: string,
		public id?: string,
		public metadata?: unknown
	) {}
}
const thinkingCtor = FakeThinkingPart as unknown as ThinkingPartCtor;

interface PlayOptions {
	/** Byte offsets the SSE bytes are cut at, each piece its own read; one read when absent. */
	cuts?: number[] | undefined;
	/** One read per event, so producedBy names the event behind each part; overrides cuts. */
	readPerEvent?: boolean | undefined;
	/** Cancel from the progress callback as this part (1-based) is reported. */
	cancelAt?: number | undefined;
}

interface RunResult {
	parts: vscode.LanguageModelResponsePart[];
	/** For each part, the index of the read it was reported under; the read count for the EOF flush. */
	producedBy: number[];
	logs: string[];
	/** What the run rejected with; undefined when it resolved. */
	error: unknown;
	cancelled: boolean;
}

interface NamedCall {
	name: string;
	args: Record<string, unknown>;
}

function idSource(): { next(): number } {
	let count = 0;
	return { next: () => ++count };
}

function freshRun(): RunResult {
	return { parts: [], producedBy: [], logs: [], error: undefined, cancelled: false };
}

/** The frames the fake sends: an `event:` line beside each typed payload, a bare `data:` line for the typeless envelope. */
function sseText(events: readonly ResponsesWireEvent[]): string {
	return events
		.map((event) => {
			const eventLine = typeof event.type === "string" ? `event: ${event.type}\n` : "";
			return `${eventLine}data: ${JSON.stringify(event)}\n\n`;
		})
		.join("");
}

function encode(text: string): Uint8Array {
	return new TextEncoder().encode(text);
}

/**
 * One ResponsesStreamProcessor, played any number of times: the host makes a processor per request, so a second play
 * on the same one is the test of what close() left behind, not of production reuse.
 */
class Decoder {
	private run = freshRun();
	private reading = 0;
	private cancelAt: number | undefined;
	private source = new vscode.CancellationTokenSource();
	private readonly processor = new ResponsesStreamProcessor(
		idSource(),
		(message) => this.run.logs.push(message),
		{
			report: (part) => {
				this.run.parts.push(part);
				this.run.producedBy.push(this.reading);
				if (this.run.parts.length === this.cancelAt) {
					this.source.cancel();
				}
			},
		},
		thinkingCtor,
		FakeDataPart
	);

	async play(events: readonly ResponsesWireEvent[], options: PlayOptions = {}): Promise<RunResult> {
		this.run = freshRun();
		this.reading = 0;
		this.cancelAt = options.cancelAt;
		this.source = new vscode.CancellationTokenSource();
		try {
			await this.processor.processStreamingResponse(
				ReadableStream.from(this.reads(this.pieces(events, options))),
				this.source.token
			);
		} catch (error) {
			this.run.error = error;
		}
		this.run.cancelled = this.source.token.isCancellationRequested;
		return this.run;
	}

	private pieces(events: readonly ResponsesWireEvent[], options: PlayOptions): Uint8Array[] {
		if (options.readPerEvent) {
			return events.map((event) => encode(sseText([event])));
		}
		const bytes = encode(sseText(events));
		return options.cuts === undefined ? [bytes] : cutAt(bytes, options.cuts);
	}

	/** The decoder pulls one piece per read, so the parts it reports before the next pull are that read's. */
	private *reads(pieces: readonly Uint8Array[]): Generator<Uint8Array> {
		for (const [index, piece] of pieces.entries()) {
			this.reading = index;
			yield piece;
		}
		this.reading = pieces.length;
	}
}

function playOnce(events: readonly ResponsesWireEvent[], options: PlayOptions = {}): Promise<RunResult> {
	return new Decoder().play(events, options);
}

function shown(events: readonly ResponsesWireEvent[]): string {
	const serialized = JSON.stringify(events);
	return serialized.length > SHOWN_EVENTS_CHARS
		? `${serialized.slice(0, SHOWN_EVENTS_CHARS)}... (${serialized.length} chars; the seed reproduces the rest)`
		: serialized;
}

function textOf(parts: readonly vscode.LanguageModelResponsePart[]): string {
	return parts
		.filter((p): p is vscode.LanguageModelTextPart => p instanceof vscode.LanguageModelTextPart)
		.map((p) => p.value)
		.join("");
}

function thinkingOf(parts: readonly vscode.LanguageModelResponsePart[]): string {
	return parts.flatMap((p) => (p instanceof FakeThinkingPart ? [p.text] : [])).join("");
}

function toolCallsOf(parts: readonly vscode.LanguageModelResponsePart[]): vscode.LanguageModelToolCallPart[] {
	return parts.filter((p): p is vscode.LanguageModelToolCallPart => p instanceof vscode.LanguageModelToolCallPart);
}

/** The generators give every call a numeric seq but the no-argument tail; it sorts last, and twins compare equal. */
function callOrder(call: NamedCall): number {
	const seq = call.args.seq;
	return typeof seq === "number" ? seq : Number.POSITIVE_INFINITY;
}

function sortedCalls(calls: readonly NamedCall[]): NamedCall[] {
	return [...calls].sort((a, b) => callOrder(a) - callOrder(b));
}

function namedCallsOf(parts: readonly vscode.LanguageModelResponsePart[]): NamedCall[] {
	return toolCallsOf(parts).map((call) => ({ name: call.name, args: call.input as Record<string, unknown> }));
}

/** Comparable rendering of a part list; ids stay in (fresh decoders mint them deterministically). */
function descriptorsOf(parts: readonly vscode.LanguageModelResponsePart[]): unknown[] {
	return parts.map((p) => {
		if (p instanceof vscode.LanguageModelTextPart) {
			return { t: "text", v: p.value };
		}
		if (p instanceof vscode.LanguageModelToolCallPart) {
			return { t: "tool", id: p.callId, name: p.name, input: p.input };
		}
		if (p instanceof FakeThinkingPart) {
			return { t: "thinking", v: p.text, id: p.id, metadata: p.metadata };
		}
		if (p instanceof FakeDataPart) {
			return { t: "data", mime: p.mimeType, bytes: Array.from(p.data) };
		}
		return { t: "other", v: JSON.stringify(p) };
	});
}

/** Comparable rendering of objects regardless of order: the dispatch order of orphans is the ledger's, not the wire's. */
function sortedJson(values: readonly unknown[]): string[] {
	return values.map((value) => JSON.stringify(value)).sort();
}

/** The end-of-stream error for dropped tool calls, told by its English mirror. */
function isFlushError(error: unknown): error is MirroredError {
	return error instanceof MirroredError && (error.englishMessage ?? "").startsWith(FLUSH_ERROR_PREFIX);
}

/** The in-band error frame's classified transport error. */
function isStreamErrorFrame(error: unknown): error is RequestError {
	return (
		error instanceof RequestError &&
		error.kind === "http" &&
		(error.logClassification ?? "").startsWith(STREAM_ERROR_FRAME_CLASSIFICATION)
	);
}

function isDesignedThrow(error: unknown): boolean {
	return isFlushError(error) || isStreamErrorFrame(error) || error instanceof vscode.CancellationError;
}

/** Whether the run read every event and flushed at EOF: it resolved, or only the flush itself threw. */
function flushRan(run: RunResult): boolean {
	return run.error === undefined || isFlushError(run.error);
}

/**
 * The chat oracle's text under the Responses spacer rule. Both decoders space once between assistant text and the
 * first tool call: the chat decoder as a call's frames arrive, the Responses decoder also as a call dispatches
 * (processor.test.ts pins the flush behind the text). On this wire every call dispatches at its done event or the
 * terminal payload, after all text, so a stream whose text follows every call's opening ends on the spacer.
 */
function responsesExpectedText(assembled: AssembledStream): string {
	const trailing = assembled.expectedToolCalls.length > 0 && assembled.expectedText !== "" && !assembled.spacerInserted;
	return trailing ? `${assembled.expectedText} ` : assembled.expectedText;
}

/** The three "diverged" asserts of the chat suites, plus unique ids, each naming the failing event list. */
function assertOracle(
	parts: readonly vscode.LanguageModelResponsePart[],
	assembled: AssembledStream,
	events: readonly ResponsesWireEvent[]
): void {
	assert.strictEqual(textOf(parts), responsesExpectedText(assembled), `text diverged: ${shown(events)}`);
	assert.strictEqual(thinkingOf(parts), assembled.expectedThinking, `thinking diverged: ${shown(events)}`);
	assert.deepStrictEqual(
		sortedCalls(namedCallsOf(parts)),
		sortedCalls(assembled.expectedToolCalls),
		`tool calls diverged: ${shown(events)}`
	);
	const ids = toolCallsOf(parts).map((call) => call.callId);
	assert.strictEqual(new Set(ids).size, ids.length, `duplicate tool call IDs ${ids.join(", ")}: ${shown(events)}`);
}

/** A run's part count bounds a cancel point; a stream with no parts has none. */
function cancelPoint(draw: number, run: RunResult): number | undefined {
	return run.parts.length === 0 ? undefined : 1 + (draw % run.parts.length);
}

/** The items an event carries: its own item, and the terminal payload's output. */
function itemsOf(event: ResponsesWireEvent): unknown[] {
	const output = isRecord(event.response) && Array.isArray(event.response.output) ? event.response.output : [];
	return [event.item, ...output];
}

/** The argument bytes the stream carried for the item: a non-empty delta, or non-empty arguments on any event or item. */
function streamedArgumentBytes(events: readonly ResponsesWireEvent[], id: string): boolean {
	return events.some((event) => {
		if (event.item_id === id) {
			return (
				(typeof event.delta === "string" && event.delta !== "") ||
				(typeof event.arguments === "string" && event.arguments !== "")
			);
		}
		return itemsOf(event).some(
			(item) => isRecord(item) && item.id === id && typeof item.arguments === "string" && item.arguments !== ""
		);
	});
}

/** Whether a done event or the terminal output said the item completed: the no-argument tool's own verdict. */
function markedCompleted(events: readonly ResponsesWireEvent[], id: string): boolean {
	return events.some((event) =>
		itemsOf(event).some((item) => isRecord(item) && item.id === id && item.status === "completed")
	);
}

/** The orphan deltas' bytes by output index: argument deltas with no item_id under an index no opened call holds. */
function orphanBytesOf(events: readonly ResponsesWireEvent[]): Map<number, string> {
	const opened = new Set(openedCalls(events).map((call) => call.outputIndex));
	const bytes = new Map<number, string>();
	for (const event of events) {
		const index = event.output_index;
		if (event.type !== "response.function_call_arguments.delta" || event.item_id !== undefined) {
			continue;
		}
		if (typeof index !== "number" || opened.has(index)) {
			continue;
		}
		bytes.set(index, (bytes.get(index) ?? "") + (typeof event.delta === "string" ? event.delta : ""));
	}
	return bytes;
}

/**
 * Under a response that ended incomplete and reached its flush: an opened call dispatched only if it streamed argument
 * bytes or an item event marked it completed, and the unknown_tool dispatches are exactly the orphans whose raw bytes
 * parse as an object (a cut response reads no blank as the empty object).
 */
function assertCutDispatchesCarriedBytes(run: RunResult, events: readonly ResponsesWireEvent[]): void {
	if (!flushRan(run) || !events.some((event) => event.type === "response.incomplete")) {
		return;
	}
	const byCallId = new Map(openedCalls(events).map((call) => [call.callId, call]));
	const orphanDispatches: unknown[] = [];
	for (const call of toolCallsOf(run.parts)) {
		const opened = byCallId.get(call.callId);
		if (opened === undefined) {
			assert.strictEqual(
				call.name,
				"unknown_tool",
				`a call no item opened dispatched as ${call.name}: ${shown(events)}`
			);
			orphanDispatches.push(call.input);
			continue;
		}
		assert.ok(
			streamedArgumentBytes(events, opened.id) || markedCompleted(events, opened.id),
			`${call.name} (${call.callId}) dispatched under a cut response though it streamed no argument bytes: ${shown(events)}`
		);
	}
	const parsingOrphans = Array.from(orphanBytesOf(events).values()).flatMap((bytes) => {
		const parsed = tryParseJSONObject(bytes);
		return parsed.ok ? [parsed.value] : [];
	});
	assert.deepStrictEqual(
		sortedJson(orphanDispatches),
		sortedJson(parsingOrphans),
		`the unknown_tool dispatches under a cut response are not the orphans whose bytes parse: ${shown(events)}`
	);
}

/** The next request on the same decoder plays exactly as on a fresh one: what close() left behind would show here. */
async function assertReset(decoder: Decoder, events: readonly ResponsesWireEvent[]): Promise<void> {
	const reused = await decoder.play(PROBE);
	const fresh = await playOnce(PROBE);
	assert.strictEqual(
		reused.error,
		undefined,
		`the next request on a reused decoder failed with ${String(reused.error)} after: ${shown(events)}`
	);
	assert.deepStrictEqual(
		descriptorsOf(reused.parts),
		descriptorsOf(fresh.parts),
		`close() left state behind, seen by the next request after: ${shown(events)}`
	);
}

/** A chunk carrying a finish_reason and no delta: the boundary of the #456 and #476 corpus entries. */
function isFinishOnlyChunk(chunk: unknown): boolean {
	if (!isRecord(chunk) || !Array.isArray(chunk.choices)) {
		return false;
	}
	const choice: unknown = chunk.choices[0];
	if (!isRecord(choice) || typeof choice.finish_reason !== "string") {
		return false;
	}
	const delta = isRecord(choice.delta) ? choice.delta : {};
	return Object.keys(delta).length === 0;
}

function withoutFinishBoundaries(events: readonly FuzzEvent[]): FuzzEvent[] {
	return events.map((event) => ({ ...event, chunks: event.chunks.filter((chunk) => !isFinishOnlyChunk(chunk)) }));
}

const seedArb = fc.integer({ min: 0, max: 0x7fffffff });

/**
 * Streams of the Responses kinds at the chat weights, with cross-shrink toward the first (simplest) kind, an optional
 * tail, and, when `lead` is set, the chat SSE suite's leading multi-byte text event so every byte layout holds UTF-8
 * sequences a cut can split. Only events the oracle covers on Responses survive.
 */
function streamArb(lead: boolean): fc.Arbitrary<FuzzEvent[]> {
	const kindArb = fc.oneof(
		{ withCrossShrink: true },
		...RESPONSES_EVENT_KIND_WEIGHTS.map((entry) => ({ arbitrary: fc.constant(entry.kind), weight: entry.weight }))
	);
	const tailArb = fc.option(fc.tuple(fc.constantFrom(...RESPONSES_TAIL_EVENT_KINDS), seedArb), { nil: undefined });
	return fc
		.tuple(fc.array(fc.tuple(kindArb, seedArb), { minLength: 1, maxLength: 6 }), tailArb)
		.map(([specs, tail]) => {
			const state = newGeneratorState(true);
			const events: FuzzEvent[] = [];
			if (lead) {
				const unicodeText = `${UNICODE_WORDS.join(" ")} `;
				events.push({ label: "text", text: unicodeText, chunks: [chunkOf({ content: unicodeText })] });
			}
			events.push(...specs.map(([kind, kindSeed]) => makePropertyEvent(kind, kindSeed, state)));
			if (tail !== undefined) {
				events.push(makeTailEvent(tail[0], tail[1], state));
			}
			return events.filter(appliesOnResponses);
		});
}

interface RenderedStream {
	events: FuzzEvent[];
	assembled: AssembledStream;
	wire: ResponsesWireEvent[];
}

/** A generated stream rendered on the Responses wire, with or without the encrypted reasoning stamps. */
function renderedArb(lead: boolean): fc.Arbitrary<RenderedStream> {
	return fc.tuple(streamArb(lead), fc.boolean()).map(([events, encrypted]) => {
		const assembled = assemble(events);
		return { events, assembled, wire: responsesWireEvents(assembled.chunks, encrypted) };
	});
}

const cutsArb = fc.array(fc.nat({ max: 0xffff }), { maxLength: 12 });

/** Text, then a complete call: the one-space spacer, a pending-call flush, and a stale trailer would all show on it. */
const PROBE: ResponsesWireEvent[] = (() => {
	const state = newGeneratorState(true);
	const probeText: FuzzEvent = { label: "text", text: "probe ", chunks: [chunkOf({ content: "probe " })] };
	const probeCall = makePropertyEvent("delta-tool", 7, state);
	return responsesWireEvents(assemble([probeText, probeCall]).chunks, false);
})();

suite("provider/transport/responses streaming properties", () => {
	for (const entry of FUZZ_CORPUS) {
		// The docker Responses targets' rule: a direct-only entry pins a chat envelope the proxy normalizes, and the
		// renderer normalizes it the same way, so its events reach the decoder as any proxied stream's would.
		if (entry.mode === "direct") {
			continue;
		}
		const events = entry.events.filter(appliesOnResponses);
		if (events.length === 0) {
			continue;
		}
		const boundaryless = withoutFinishBoundaries(events);
		const render = (stream: FuzzEvent[]): ResponsesWireEvent[] => responsesWireEvents(assemble(stream).chunks, false);
		const hasBoundary = events.some((event, index) => event.chunks.length !== boundaryless[index]?.chunks.length);
		if (hasBoundary && JSON.stringify(render(events)) === JSON.stringify(render(boundaryless))) {
			// The entry's incident is a finish_reason among a call's argument chunks, which no Responses event carries: the
			// renderer closes a call only at the stream's end. Replayed, it would be its plain delta-tool shape, which the
			// generated properties cover. Once the rendering carries the boundary, the entry replays here by itself.
			continue;
		}
		test(`replays corpus entry "${entry.name}" on the Responses wire`, async () => {
			const assembled = assemble(events);
			for (const encrypted of [false, true]) {
				const wire = responsesWireEvents(assembled.chunks, encrypted);
				const run = await playOnce(wire);
				assert.strictEqual(run.error, undefined, `rejected with ${String(run.error)}: ${shown(wire)}`);
				assertOracle(run.parts, assembled, wire);
			}
		});
	}

	test("a well-framed stream matches the oracle: text and thinking verbatim, each call exactly once, ids unique", async function () {
		this.timeout(Math.max(120000, NUM_RUNS * 50));
		await fc.assert(
			fc.asyncProperty(renderedArb(true), async ({ assembled, wire }) => {
				const run = await playOnce(wire);
				assert.strictEqual(run.error, undefined, `rejected with ${String(run.error)}: ${shown(wire)}`);
				assertOracle(run.parts, assembled, wire);
			}),
			{ numRuns: NUM_RUNS, seed: SEED }
		);
	});

	test("a stream opening with a call, or with no text at all, matches the oracle, the spacer trailing the text after the call", async function () {
		this.timeout(Math.max(120000, NUM_RUNS * 50));
		await fc.assert(
			fc.asyncProperty(renderedArb(false), async ({ assembled, wire }) => {
				const run = await playOnce(wire);
				assert.strictEqual(run.error, undefined, `rejected with ${String(run.error)}: ${shown(wire)}`);
				assertOracle(run.parts, assembled, wire);
			}),
			{ numRuns: NUM_RUNS, seed: SEED }
		);
	});

	test("re-chunking the bytes anywhere, inside UTF-8 sequences and across the event: lines, changes nothing", async function () {
		this.timeout(Math.max(120000, NUM_RUNS * 50));
		await fc.assert(
			fc.asyncProperty(renderedArb(true), cutsArb, async ({ wire }, cuts) => {
				const oneShot = await playOnce(wire);
				const chunked = await playOnce(wire, { cuts });
				assert.strictEqual(chunked.error, undefined, `rejected with ${String(chunked.error)}: ${shown(wire)}`);
				assert.deepStrictEqual(
					descriptorsOf(chunked.parts),
					descriptorsOf(oneShot.parts),
					`re-chunked stream diverged at cuts ${JSON.stringify(cuts)}: ${shown(wire)}`
				);
			}),
			{ numRuns: NUM_RUNS, seed: SEED }
		);
	});

	test("an incomplete verdict over items that all completed changes nothing", async function () {
		this.timeout(Math.max(120000, NUM_RUNS * 50));
		await fc.assert(
			fc.asyncProperty(renderedArb(false), seedArb, async ({ wire }, seed) => {
				const clean = await playOnce(wire);
				const { events, reason } = endIncomplete(wire, mulberry32(seed));
				const run = await playOnce(events);
				assert.strictEqual(run.error, undefined, `rejected under ${reason}: ${String(run.error)}: ${shown(events)}`);
				assert.deepStrictEqual(
					descriptorsOf(run.parts),
					descriptorsOf(clean.parts),
					`parts diverged: ${shown(events)}`
				);
			}),
			{ numRuns: NUM_RUNS, seed: SEED }
		);
	});

	test("a call stripped of its argument bytes under a cut response never dispatches, and the flush error names the cut", async function () {
		this.timeout(Math.max(120000, NUM_RUNS * 50));
		// Text leads, so the spacer lands at the first call's opening in both runs, whichever call is cut.
		await fc.assert(
			fc.asyncProperty(renderedArb(true), seedArb, async ({ wire }, seed) => {
				const clean = await playOnce(wire);
				const { events, cut, reason, shape } = cutCall(wire, mulberry32(seed));
				fc.pre(cut !== undefined);
				const run = await playOnce(events);
				const context = `cut ${cut.name} (${cut.callId}) as ${shape} under ${reason}: ${shown(events)}`;
				assert.ok(isFlushError(run.error), `expected the flush error, got ${String(run.error)}; ${context}`);
				assert.strictEqual(
					run.error.englishMessage,
					ONE_CUT_CALL_MIRROR[reason === "max_output_tokens" ? "max_output_tokens" : "server_cut"],
					context
				);
				assert.ok(
					!toolCallsOf(run.parts).some((call) => call.callId === cut.callId),
					`the cut call dispatched; ${context}`
				);
				const others = toolCallsOf(clean.parts).filter((call) => call.callId !== cut.callId);
				assert.deepStrictEqual(
					sortedCalls(namedCallsOf(run.parts)),
					sortedCalls(namedCallsOf(others)),
					`the other calls diverged from the clean run; ${context}`
				);
				assert.strictEqual(textOf(run.parts), textOf(clean.parts), `text diverged; ${context}`);
				assert.strictEqual(thinkingOf(run.parts), thinkingOf(clean.parts), `thinking diverged; ${context}`);
			}),
			{ numRuns: NUM_RUNS, seed: SEED }
		);
	});

	test("response.failed in place of the terminal event throws the stream error frame after every part before it", async function () {
		this.timeout(Math.max(120000, NUM_RUNS * 50));
		await fc.assert(
			fc.asyncProperty(renderedArb(false), seedArb, async ({ wire }, seed) => {
				const clean = await playOnce(wire);
				const events = endFailed(wire, mulberry32(seed));
				const run = await playOnce(events);
				assert.ok(
					isStreamErrorFrame(run.error),
					`expected the stream error frame, got ${String(run.error)}: ${shown(events)}`
				);
				assert.deepStrictEqual(
					descriptorsOf(run.parts),
					descriptorsOf(clean.parts),
					`parts diverged: ${shown(events)}`
				);
			}),
			{ numRuns: NUM_RUNS, seed: SEED }
		);
	});

	test("an error event, or LiteLLM's typeless envelope, anywhere throws the stream error frame after exactly the parts the events before it earned", async function () {
		this.timeout(Math.max(120000, NUM_RUNS * 50));
		await fc.assert(
			fc.asyncProperty(renderedArb(false), seedArb, async ({ wire }, seed) => {
				// One read per event in the clean run, so each part names the event that produced it.
				const clean = await playOnce(wire, { readPerEvent: true });
				const { events, at } = insertErrorEvent(wire, mulberry32(seed));
				const run = await playOnce(events);
				assert.ok(
					isStreamErrorFrame(run.error),
					`expected the stream error frame at ${at}, got ${String(run.error)}: ${shown(events)}`
				);
				const earned = clean.parts.filter((_, index) => expectDefined(clean.producedBy[index]) < at);
				assert.deepStrictEqual(
					descriptorsOf(run.parts),
					descriptorsOf(earned),
					`the parts differ from what the ${at} events before the error frame earned: ${shown(events)}`
				);
			}),
			{ numRuns: NUM_RUNS, seed: SEED }
		);
	});

	test("a dropped output_item.done still meets the oracle: the terminal payload settles the call", async function () {
		this.timeout(Math.max(120000, NUM_RUNS * 50));
		await fc.assert(
			fc.asyncProperty(renderedArb(false), seedArb, async ({ assembled, wire }, seed) => {
				const events = dropItemDone(wire, mulberry32(seed));
				const run = await playOnce(events);
				assert.strictEqual(run.error, undefined, `rejected with ${String(run.error)}: ${shown(events)}`);
				assertOracle(run.parts, assembled, events);
			}),
			{ numRuns: NUM_RUNS, seed: SEED }
		);
	});

	test("two items under one item id are one call, the earlier one's; the later never dispatches", async function () {
		this.timeout(Math.max(120000, NUM_RUNS * 50));
		await fc.assert(
			fc.asyncProperty(renderedArb(false), seedArb, async ({ wire }, seed) => {
				const clean = await playOnce(wire);
				const { events, absorbed } = shareItemId(wire, mulberry32(seed));
				fc.pre(absorbed !== undefined);
				const run = await playOnce(events);
				const context = `${absorbed.callId} absorbed: ${shown(events)}`;
				assert.strictEqual(run.error, undefined, `rejected with ${String(run.error)}; ${context}`);
				assert.deepStrictEqual(
					toolCallsOf(run.parts).map((call) => call.callId),
					toolCallsOf(clean.parts)
						.map((call) => call.callId)
						.filter((callId) => callId !== absorbed.callId),
					`dispatched calls diverged from the clean run minus the absorbed call; ${context}`
				);
				for (const call of toolCallsOf(run.parts)) {
					const twin = toolCallsOf(clean.parts).find((candidate) => candidate.callId === call.callId);
					assert.deepStrictEqual(
						[call.name, call.input],
						[expectDefined(twin).name, expectDefined(twin).input],
						`${call.callId} dispatched with another call's name or arguments; ${context}`
					);
				}
				assert.strictEqual(textOf(run.parts), textOf(clean.parts), `text diverged; ${context}`);
				assert.strictEqual(thinkingOf(run.parts), thinkingOf(clean.parts), `thinking diverged; ${context}`);
			}),
			{ numRuns: NUM_RUNS, seed: SEED }
		);
	});

	test("an orphan argument delta flushes as unknown_tool when it parses, else as one invalid-JSON drop", async function () {
		this.timeout(Math.max(120000, NUM_RUNS * 50));
		// Text leads, so the spacer sits at the first call's opening; a stream that opened no call spaces at the flush.
		await fc.assert(
			fc.asyncProperty(renderedArb(true), seedArb, async ({ wire }, seed) => {
				const clean = await playOnce(wire);
				const { events, delta, outputIndex } = insertOrphanDelta(wire, mulberry32(seed));
				const run = await playOnce(events);
				const context = `orphan ${JSON.stringify(delta)} at output_index ${outputIndex}: ${shown(events)}`;
				const outcome = ORPHAN_OUTCOMES[delta];
				const expectedCalls = namedCallsOf(clean.parts);
				if (outcome === "invalid") {
					assert.ok(isFlushError(run.error), `expected the flush error, got ${String(run.error)}; ${context}`);
					assert.strictEqual(run.error.englishMessage, ONE_INVALID_JSON_MIRROR, context);
					assert.strictEqual(textOf(run.parts), textOf(clean.parts), `text diverged; ${context}`);
				} else {
					expectedCalls.push({ name: "unknown_tool", args: outcome });
					assert.strictEqual(run.error, undefined, `rejected with ${String(run.error)}; ${context}`);
					const spacer = openedCalls(wire).length === 0 ? " " : "";
					assert.strictEqual(textOf(run.parts), textOf(clean.parts) + spacer, `text diverged; ${context}`);
				}
				assert.deepStrictEqual(
					sortedCalls(namedCallsOf(run.parts)),
					sortedCalls(expectedCalls),
					`calls diverged; ${context}`
				);
				assert.strictEqual(thinkingOf(run.parts), thinkingOf(clean.parts), `thinking diverged; ${context}`);
			}),
			{ numRuns: NUM_RUNS, seed: SEED }
		);
	});

	test("two calls' argument deltas, alternated after both opened and stripped of every other copy, reassemble as in the clean run", async function () {
		this.timeout(Math.max(120000, NUM_RUNS * 50));
		await fc.assert(
			fc.asyncProperty(renderedArb(false), seedArb, async ({ wire }, seed) => {
				const clean = await playOnce(wire);
				const { events, interleaved } = interleaveCallDeltas(wire, mulberry32(seed));
				fc.pre(interleaved !== undefined);
				const run = await playOnce(events);
				const context = `${interleaved[0].callId} and ${interleaved[1].callId} alternated: ${shown(events)}`;
				assert.strictEqual(run.error, undefined, `rejected with ${String(run.error)}; ${context}`);
				assert.deepStrictEqual(descriptorsOf(run.parts), descriptorsOf(clean.parts), `parts diverged; ${context}`);
			}),
			{ numRuns: NUM_RUNS, seed: SEED }
		);
	});

	test("a call left with one argument byte at EOF is the one invalid-JSON drop; everything else is as in the clean run", async function () {
		this.timeout(Math.max(120000, NUM_RUNS * 50));
		// Text leads, so the spacer lands at the first call's opening in both runs.
		await fc.assert(
			fc.asyncProperty(renderedArb(true), seedArb, async ({ wire }, seed) => {
				const clean = await playOnce(wire);
				const { events, truncated } = truncateCallArguments(wire, mulberry32(seed));
				fc.pre(truncated !== undefined);
				const run = await playOnce(events);
				const context = `${truncated.callId} truncated: ${shown(events)}`;
				assert.ok(isFlushError(run.error), `expected the flush error, got ${String(run.error)}; ${context}`);
				assert.strictEqual(run.error.englishMessage, ONE_INVALID_JSON_MIRROR, context);
				const others = toolCallsOf(clean.parts).filter((call) => call.callId !== truncated.callId);
				assert.deepStrictEqual(
					sortedCalls(namedCallsOf(run.parts)),
					sortedCalls(namedCallsOf(others)),
					`the other calls diverged from the clean run; ${context}`
				);
				assert.strictEqual(textOf(run.parts), textOf(clean.parts), `text diverged; ${context}`);
				assert.strictEqual(thinkingOf(run.parts), thinkingOf(clean.parts), `thinking diverged; ${context}`);
			}),
			{ numRuns: NUM_RUNS, seed: SEED }
		);
	});

	test("a cancel from the progress callback at any part lets nothing more reach the sink, logs no drop, and the next request starts clean", async function () {
		this.timeout(Math.max(120000, NUM_RUNS * 50));
		// Half the streams carry a call pending with one unparsable argument byte: the flush behind a cancel must stay
		// silent, where a flush that ran would log the invalid-JSON drop.
		await fc.assert(
			fc.asyncProperty(
				renderedArb(false),
				fc.boolean(),
				seedArb,
				fc.nat(),
				cutsArb,
				async ({ wire }, withPending, seed, draw, cuts) => {
					const events = withPending ? truncateCallArguments(wire, mulberry32(seed)).events : wire;
					const whole = await playOnce(events);
					const cancelAt = cancelPoint(draw, whole);
					fc.pre(cancelAt !== undefined);
					const decoder = new Decoder();
					const run = await decoder.play(events, { cancelAt, cuts });
					const context = `cancelled at part ${cancelAt} of ${whole.parts.length}: ${shown(events)}`;
					assert.ok(run.cancelled, `the cancel never fired; ${context}`);
					assert.ok(
						run.error === undefined || run.error instanceof vscode.CancellationError,
						`a cancelled request threw ${String(run.error)}; ${context}`
					);
					assert.strictEqual(run.parts.length, cancelAt, `parts reached the sink after the cancel; ${context}`);
					assert.deepStrictEqual(
						run.logs.filter((line) => DROP_LOGS.has(line)),
						[],
						`the calls behind the cancel were logged as drops; ${context}`
					);
					await assertReset(decoder, events);
				}
			),
			{ numRuns: NUM_RUNS, seed: SEED }
		);
	});

	test("stacked mutations: only the designed throws, a JSON object on every dispatched call, nothing after a cancel, a reset emitter", async function () {
		this.timeout(Math.max(120000, NUM_RUNS * 50));
		const mutationsArb = fc.array(fc.tuple(fc.constantFrom(...RESPONSES_MUTATION_KINDS), seedArb), {
			minLength: 1,
			maxLength: 3,
		});
		const cancelArb = fc.option(fc.integer({ min: 1, max: 40 }), { nil: undefined });
		await fc.assert(
			fc.asyncProperty(
				renderedArb(false),
				mutationsArb,
				cancelArb,
				cutsArb,
				async ({ wire }, mutations, cancelAt, cuts) => {
					let events = wire;
					for (const [kind, seed] of mutations) {
						events = mutateResponsesStream(kind, seed, events);
					}
					const decoder = new Decoder();
					const run = await decoder.play(events, { cancelAt, cuts });
					const context = `${mutations.map(([kind]) => kind).join(" + ")}, cancel at ${cancelAt}: ${shown(events)}`;
					assert.ok(
						run.error === undefined || isDesignedThrow(run.error),
						`an undesigned throw ${String(run.error)}; ${context}`
					);
					if (run.cancelled) {
						assert.strictEqual(run.parts.length, cancelAt, `parts reached the sink after the cancel; ${context}`);
					}
					for (const call of toolCallsOf(run.parts)) {
						assert.ok(isRecord(call.input), `${call.name} dispatched with ${JSON.stringify(call.input)}; ${context}`);
					}
					if (!run.cancelled) {
						assertCutDispatchesCarriedBytes(run, events);
					}
					await assertReset(decoder, events);
				}
			),
			{ numRuns: NUM_RUNS, seed: SEED }
		);
	});
});
