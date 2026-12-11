import { MAX_TOOL_CALL_HEADER_LENGTH } from "../provider/transport/chat/textToolCallParser";
import type { ExpectedToolCall, FuzzEvent } from "./fuzzCorpus";
import { fuzzSeedPrefix } from "./fuzzSeed";
import { expectDefined } from "./pureHelpers";

/**
 * Shared stream-fuzzing machinery: the event generators, the assembly oracle, and the seed resolver. The docker fuzzer
 * feeds generated streams through a real LiteLLM proxy and the in-process property suites drive StreamProcessor
 * directly; keeping generators and oracle together means a shape either suite finds is expressible as a FuzzEvent[]
 * corpus entry for the other.
 */

/**
 * The seed for fast-check property suites: FUZZ_SEED when set (so the nightly workflow explores fresh inputs and its
 * issue carries the exact repro), otherwise a pinned default so PR and pre-commit runs stay deterministic. The logged
 * line's format is owned by fuzzSeed.ts and pinned by fuzzSeed.test.ts.
 */
let loggedSeed = false;
export function resolveFuzzSeed(): number {
	const raw = process.env.FUZZ_SEED?.trim() ?? "";
	const parsed = Number(raw);
	const seed = raw !== "" && Number.isFinite(parsed) ? parsed >>> 0 : 20260726;
	if (!loggedSeed) {
		loggedSeed = true;
		console.log(fuzzSeedPrefix(seed));
	}
	return seed;
}

export function mulberry32(seed: number): () => number {
	let state = seed >>> 0;
	return () => {
		state = (state + 0x6d2b79f5) >>> 0;
		let t = state;
		t = Math.imul(t ^ (t >>> 15), t | 1);
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

const WORDS = ["alpha", "bravo", "delta", "echo", "lima", "oscar", "tango", "zulu"];
export const UNICODE_WORDS = ["日本語", "café", "émoji✨", "مرحبا", "🚀🧠"];
const TOOL_NAMES = ["get_weather", "search_docs", "run_query"];
/** The longest control token the parser can be holding as a partial tail when a stray sigil's prose must be past the bound. */
const ARG_BEGIN_LENGTH = "<|tool_call_argument_begin|>".length;
/** Arg values that stress JSON escaping through two serialization hops. */
const TRICKY_ARG_VALUES = [
	'quo"te',
	"back\\slash",
	"new\nline",
	"tab\there",
	"日本語 🌊",
	'{"nested":"json-looking"}',
	"<|not_a_token",
	"trailing space ",
	"",
];

export function chunkOf(delta: Record<string, unknown>, finishReason?: string): Record<string, unknown> {
	return {
		id: "chatcmpl-fuzz",
		object: "chat.completion.chunk",
		choices: [{ index: 0, delta, ...(finishReason ? { finish_reason: finishReason } : {}) }],
	};
}

/**
 * The bytes cut at the given offsets, each folded into (0, length) so no piece is empty; an offset may land inside a
 * multi-byte UTF-8 sequence. The in-process SSE suites feed the pieces as separate reads.
 */
export function cutAt(bytes: Uint8Array, offsets: number[]): Uint8Array[] {
	const sorted = Array.from(new Set(offsets.map((o) => (bytes.length > 1 ? 1 + (o % (bytes.length - 1)) : 0)))).sort(
		(a, b) => a - b
	);
	const pieces: Uint8Array[] = [];
	let start = 0;
	for (const offset of sorted) {
		if (offset > start) {
			pieces.push(bytes.slice(start, offset));
			start = offset;
		}
	}
	pieces.push(bytes.slice(start));
	return pieces;
}

// ── Event generators ─────────────────────────────────────────────────────────

export interface GeneratorState {
	random: () => number;
	toolIndex: number;
	citationIndex: number;
	/** Direct mode may split surrogate pairs across chunks; the proxy cannot take those. */
	allowSurrogateSplit: boolean;
}

export function newGeneratorState(allowSurrogateSplit: boolean): GeneratorState {
	return {
		// Loudly unseeded: every construction path installs its own PRNG, so a silent fixed stream cannot slip in.
		random: () => {
			throw new Error("GeneratorState.random is unseeded; build events via makePropertyEvent/makeTailEvent");
		},
		toolIndex: 0,
		citationIndex: 0,
		allowSurrogateSplit,
	};
}

/**
 * Split `text` into 1..4 random slices, possibly mid-token. Cuts between the halves of a surrogate pair only when the
 * mode allows it: LiteLLM 500s the whole request when a tool-argument fragment carries a lone surrogate, and real
 * providers never emit one.
 */
function randomSlices(state: GeneratorState, text: string): string[] {
	const cuts = Math.floor(state.random() * 4);
	const slices: string[] = [];
	let rest = text;
	for (let i = 0; i < cuts && rest.length > 1; i++) {
		const at = interiorCut(state, rest);
		if (at === undefined) {
			break;
		}
		slices.push(rest.slice(0, at));
		rest = rest.slice(at);
	}
	slices.push(rest);
	return slices;
}

/** A random cut strictly inside `text`, or undefined when the surrogate rule pushes it onto the end. */
function interiorCut(state: GeneratorState, text: string): number | undefined {
	let at = 1 + Math.floor(state.random() * (text.length - 1));
	const beforeCut = text.charCodeAt(at - 1);
	if (!state.allowSurrogateSplit && beforeCut >= 0xd800 && beforeCut <= 0xdbff && at < text.length) {
		at++;
	}
	return at < text.length ? at : undefined;
}

/**
 * A call's argument text cut at a random interior point, so a finish_reason placed at the cut always lands
 * mid-arguments. The fallback cut after the opening brace covers the surrogate rule's end-of-text case.
 */
function cutArgs(state: GeneratorState, call: ExpectedToolCall): [string, string] {
	const text = JSON.stringify(call.args);
	const at = interiorCut(state, text) ?? 1;
	return [text.slice(0, at), text.slice(at)];
}

function words(state: GeneratorState, count: number): string {
	return Array.from({ length: count }, () => expectDefined(WORDS[Math.floor(state.random() * WORDS.length)])).join(" ");
}

function toolCallSpec(state: GeneratorState): ExpectedToolCall {
	const name = expectDefined(TOOL_NAMES[Math.floor(state.random() * TOOL_NAMES.length)]);
	// The seq field keeps every generated name+args pair unique, so cross-channel dedup accounting never collapses two
	// intended calls.
	const args: Record<string, unknown> = {
		[expectDefined(WORDS[Math.floor(state.random() * WORDS.length)])]: Math.floor(state.random() * 100),
		seq: state.toolIndex,
	};
	if (state.random() < 0.5) {
		args.tricky = expectDefined(TRICKY_ARG_VALUES[Math.floor(state.random() * TRICKY_ARG_VALUES.length)]);
	}
	if (state.random() < 0.25) {
		args.nested = { list: [1, "two", null], flag: state.random() < 0.5 };
	}
	return { name, args };
}

function argumentsFrame(index: number, slice: string): Record<string, unknown> {
	return chunkOf({ tool_calls: [{ index, function: { arguments: slice } }] });
}

/**
 * How a call's frames identify it on the wire.
 *
 *   index  -> the index on every frame and the id on the first, the OpenAI shape
 *   id     -> the id on every frame and no index, the shape of servers that omit index
 *   bare   -> the id on the first frame and nothing but arguments after it
 */
type FrameIdentity = "index" | "id" | "bare";

function deltaToolFrames(
	state: GeneratorState,
	call: ExpectedToolCall,
	index: number,
	identity: FrameIdentity = "index",
	argText = JSON.stringify(call.args)
): Record<string, unknown>[] {
	const slices = randomSlices(state, argText);
	const id = `call_fuzz_${index}`;
	const frames = [
		chunkOf({
			tool_calls: [
				{
					...(identity === "index" ? { index } : {}),
					id,
					type: "function",
					function: { name: call.name, arguments: slices[0] },
				},
			],
		}),
	];
	for (const slice of slices.slice(1)) {
		frames.push(
			identity === "index"
				? argumentsFrame(index, slice)
				: chunkOf({ tool_calls: [{ ...(identity === "id" ? { id } : {}), function: { arguments: slice } }] })
		);
	}
	return frames;
}

/** Frame i of each call before frame i + 1 of either, so two calls stream side by side. */
export function interleave<T>(first: T[], second: T[]): T[] {
	const merged: T[] = [];
	for (let i = 0; i < Math.max(first.length, second.length); i++) {
		merged.push(...first.slice(i, i + 1), ...second.slice(i, i + 1));
	}
	return merged;
}

function inlineCallText(call: ExpectedToolCall, index: number): string {
	return `<|tool_call_begin|>${call.name}:${index}<|tool_call_argument_begin|>${JSON.stringify(call.args)}<|tool_call_end|>`;
}

function textEvent(state: GeneratorState): FuzzEvent {
	const roll = state.random();
	let text: string;
	if (roll < 0.15) {
		// Unicode: multi-byte characters must survive two serialization hops and arbitrary slicing, including surrogate
		// pairs split across chunks.
		text = `${expectDefined(UNICODE_WORDS[Math.floor(state.random() * UNICODE_WORDS.length)])} `;
	} else if (roll < 0.25) {
		// One big chunk plus slices, exercising the line buffer.
		text = `${words(state, 1)} `.repeat(50 + Math.floor(state.random() * 200));
	} else {
		text = `${words(state, 1 + Math.floor(state.random() * 4))} `;
	}
	return {
		label: "text",
		text,
		chunks: randomSlices(state, text).map((slice) => chunkOf({ content: slice })),
	};
}

function deltaToolEvent(state: GeneratorState): FuzzEvent {
	const call = toolCallSpec(state);
	const index = state.toolIndex++;
	return { label: "delta-tool", tools: [call], deltaToolChannel: true, chunks: deltaToolFrames(state, call, index) };
}

/**
 * A no-parameter delta-channel call, OpenAI-style: `arguments: ""` in every frame (or absent entirely). Must emit with
 * the empty object at end of stream (#281).
 *
 *   A TAIL event: the emission is defined by end-of-stream handling (the flush reads the empty accumulation as {})
 *     -> mid-stream placement would diverge from the oracles' wire-order expectation
 *   empty args carry no `seq` to keep the cross-channel dedup accounting unique
 *     -> The name embeds the index
 */
function emptyArgsDeltaToolEvent(state: GeneratorState): FuzzEvent {
	const index = state.toolIndex++;
	const call: ExpectedToolCall = { name: `no_args_tool_${index}`, args: {} };
	const variant = Math.floor(state.random() * 3);
	const first = {
		index,
		id: `call_fuzz_${index}`,
		type: "function",
		function: { name: call.name, ...(variant === 1 ? {} : { arguments: "" }) },
	};
	const chunks: unknown[] = [chunkOf({ tool_calls: [first] })];
	if (variant === 2) {
		chunks.push(chunkOf({ tool_calls: [{ index, function: { arguments: "" } }] }));
	}
	return { label: "empty-args-delta-tool", tools: [call], deltaToolChannel: true, chunks };
}

function inlineToolEvent(state: GeneratorState): FuzzEvent {
	const call = toolCallSpec(state);
	const index = state.toolIndex++;
	const pre = `${words(state, 1)} `;
	const post = ` ${words(state, 1)} `;
	// Sliced at arbitrary positions, including mid-token: the hold-back logic in the inline parser is exactly what this
	// fuzzes.
	const full = pre + inlineCallText(call, index) + post;
	return {
		label: "inline-tool",
		text: pre + post,
		tools: [call],
		chunks: randomSlices(state, full).map((slice) => chunkOf({ content: slice })),
	};
}

function duplicateToolEvent(state: GeneratorState): FuzzEvent {
	const call = toolCallSpec(state);
	const index = state.toolIndex++;
	// The same call on both channels must emit exactly once, in either order.
	const deltaFirst = state.random() < 0.5;
	const delta = deltaToolFrames(state, call, index);
	const inline = [chunkOf({ content: inlineCallText(call, index) })];
	return {
		label: "duplicate-tool",
		tools: [call],
		deltaToolChannel: true,
		chunks: deltaFirst ? [...delta, ...inline] : [...inline, ...delta],
	};
}

function interleavedToolsEvent(state: GeneratorState): FuzzEvent {
	const first = toolCallSpec(state);
	const firstIndex = state.toolIndex++;
	const second = toolCallSpec(state);
	const secondIndex = state.toolIndex++;
	const chunks = interleave(deltaToolFrames(state, first, firstIndex), deltaToolFrames(state, second, secondIndex));
	return { label: "interleaved-tools", tools: [first, second], deltaToolChannel: true, chunks };
}

/**
 * Where a finish_reason lands relative to a call whose arguments are still arriving (#456, #476). A finish_reason
 * never finalizes a call: the processor holds the half-read call through it and emits it once, complete, when the
 * rest of the arguments land. In same-chunk, the class's boundary, the last delta rides the finish chunk, so the call
 * completes before the finish_reason is read.
 */
const SPLIT_FINISH_VARIANTS = ["before-last", "same-chunk", "empty-delta-between", "text-after"] as const;
type SplitFinishVariant = (typeof SPLIT_FINISH_VARIANTS)[number];

function withFinishReason(chunk: Record<string, unknown>, reason: string): Record<string, unknown> {
	const [choice] = chunk.choices as Array<Record<string, unknown>>;
	return { ...chunk, choices: [{ ...choice, finish_reason: reason }] };
}

/** `head` and `tail` each carry argument bytes of the call: the finish_reason never lands before it starts. */
function splitAroundFinish(
	variant: SplitFinishVariant,
	reason: string,
	head: Record<string, unknown>[],
	tail: Record<string, unknown>[]
): unknown[] {
	switch (variant) {
		case "before-last":
		case "text-after":
			return [...head, chunkOf({}, reason), ...tail];
		case "same-chunk":
			return [...head, ...tail.slice(0, -1), withFinishReason(expectDefined(tail.at(-1)), reason)];
		case "empty-delta-between":
			return [...head, chunkOf({}, reason), chunkOf({}), ...tail];
	}
}

function splitFinishSetup(state: GeneratorState): { variant: SplitFinishVariant; reason: string } {
	const variant = expectDefined(SPLIT_FINISH_VARIANTS[Math.floor(state.random() * SPLIT_FINISH_VARIANTS.length)]);
	return { variant, reason: state.random() < 0.5 ? "tool_calls" : "stop" };
}

/** A delta-channel call with a finish_reason placed among its argument chunks. */
function splitDeltaToolEvent(state: GeneratorState): FuzzEvent {
	const call = toolCallSpec(state);
	const index = state.toolIndex++;
	const { variant, reason } = splitFinishSetup(state);
	const [headArgs, tailArgs] = cutArgs(state, call);
	const head = deltaToolFrames(state, call, index, "index", headArgs);
	const tail = randomSlices(state, tailArgs).map((slice) => argumentsFrame(index, slice));
	const chunks = splitAroundFinish(variant, reason, head, tail);
	// The text lands behind the call's frames, so the hint-space accounting matches a plain delta-tool event.
	const text = variant === "text-after" ? `${words(state, 1)} ` : "";
	if (text) {
		chunks.push(chunkOf({ content: text }));
	}
	return { label: `split-delta-tool-${variant}`, text, tools: [call], deltaToolChannel: true, chunks };
}

/** An inline call with a finish_reason placed among its content chunks (the #476 shape). */
function splitInlineToolEvent(state: GeneratorState): FuzzEvent {
	const call = toolCallSpec(state);
	const index = state.toolIndex++;
	const { variant, reason } = splitFinishSetup(state);
	const [headArgs, tailArgs] = cutArgs(state, call);
	const pre = `${words(state, 1)} `;
	const content = (slice: string) => chunkOf({ content: slice });
	const head = randomSlices(
		state,
		`${pre}<|tool_call_begin|>${call.name}:${index}<|tool_call_argument_begin|>${headArgs}`
	).map(content);
	const tail = randomSlices(state, `${tailArgs}<|tool_call_end|>`).map(content);
	const chunks = splitAroundFinish(variant, reason, head, tail);
	const post = variant === "text-after" ? ` ${words(state, 1)} ` : "";
	if (post) {
		chunks.push(content(post));
	}
	return { label: `split-inline-tool-${variant}`, text: pre + post, tools: [call], chunks };
}

function refusalEvent(state: GeneratorState): FuzzEvent {
	//   LiteLLM v1.93 drops refusal deltas once the stream also carries regular content
	//     -> Direct-mode only
	const parts = 1 + Math.floor(state.random() * 3);
	const texts = Array.from({ length: parts }, () => `refused ${words(state, 1)} `);
	return {
		label: "refusal",
		text: texts.join(""),
		directOnly: true,
		chunks: texts.map((text) => chunkOf({ refusal: text })),
	};
}

function citationEvent(state: GeneratorState): FuzzEvent {
	const id = state.citationIndex++;
	const text = `cited ${words(state, 1)} `;
	const citation = { url: `https://fuzz.test/${id}`, title: `source-${id}` };
	return {
		label: "citation",
		text,
		citation,
		chunks: [chunkOf({ content: text, annotations: [{ type: "url_citation", url_citation: citation }] })],
	};
}

/**
 * Reasoning-only streams are legitimate generator output: every fuzz consumer runs in the pinned extension-host build,
 * which exposes LanguageModelThinkingPart, so reasoning emits as thinking parts instead of the reasoning-only
 * empty-response error a ctor-less host throws. Each event declares the thinking text it must surface, so a stream
 * that silently drops reasoning fails the oracle instead of resolving green.
 */
function reasoningEvent(state: GeneratorState): FuzzEvent {
	const roll = state.random();
	if (roll < 0.34) {
		const thinking = "thinking about it...";
		return { label: "reasoning", thinking, chunks: [chunkOf({ reasoning_content: thinking })] };
	}
	if (roll < 0.67) {
		const thinking = "pondering...";
		return { label: "reasoning-field", thinking, chunks: [chunkOf({ reasoning: thinking })] };
	}
	// The block outranks the reasoning_content copy of the same text (extractThinking), so it surfaces once.
	const thinking = "weighing options";
	return {
		label: "thinking-blocks",
		thinking,
		chunks: [
			chunkOf({
				reasoning_content: thinking,
				thinking_blocks: [{ type: "thinking", thinking, signature: `sig-${state.toolIndex}` }],
			}),
		],
	};
}

function junkFieldsEvent(): FuzzEvent {
	// Unknown extra fields on otherwise valid chunks; both the proxy and the extension must pass them through or ignore
	// them.
	const thinking = "noise";
	const chunk = chunkOf({ reasoning_content: thinking }) as Record<string, unknown>;
	chunk.fuzz_extra = { nested: [1, 2, 3] };
	for (const choice of chunk.choices as Array<Record<string, unknown>>) {
		choice.fuzz_choice_extra = "x";
	}
	return { label: "junk-fields", thinking, chunks: [chunk, chunkOf({})] };
}

function malformedEvent(state: GeneratorState): FuzzEvent {
	// Structurally broken chunks the extension must skip. The proxy aborts the whole stream on these, so they exist
	// only in direct mode.
	const shapes: unknown[] = [
		{ fuzz: true },
		{ choices: "not-an-array" },
		{ choices: [null, 42, "x"] },
		{ choices: [{ delta: "not-an-object" }] },
		chunkOf({ content: null as unknown as string }),
	];
	return {
		label: "malformed",
		directOnly: true,
		chunks: [shapes[Math.floor(state.random() * shapes.length)]],
	};
}

/** Numeric-string index plus id/name arriving only in later frames (leniency paths). */
function lenientDeltaToolEvent(state: GeneratorState): FuzzEvent {
	const call = toolCallSpec(state);
	const index = state.toolIndex++;
	const slices = randomSlices(state, JSON.stringify(call.args));
	const variant = Math.floor(state.random() * 3);
	const chunks: unknown[] = [];
	if (variant === 0) {
		chunks.push(
			chunkOf({
				tool_calls: [
					{
						index: String(index),
						id: `call_fuzz_${index}`,
						type: "function",
						function: { name: call.name, arguments: slices[0] },
					},
				],
			})
		);
		for (const slice of slices.slice(1)) {
			chunks.push(chunkOf({ tool_calls: [{ index, function: { arguments: slice } }] }));
		}
	} else if (variant === 1) {
		// No id anywhere; the extension mints one.
		chunks.push(
			chunkOf({ tool_calls: [{ index, type: "function", function: { name: call.name, arguments: slices[0] } }] })
		);
		for (const slice of slices.slice(1)) {
			chunks.push(chunkOf({ tool_calls: [{ index, function: { arguments: slice } }] }));
		}
	} else {
		chunks.push(chunkOf({ tool_calls: [{ index, id: `call_fuzz_${index}`, function: { arguments: slices[0] } }] }));
		chunks.push(
			chunkOf({ tool_calls: [{ index, function: { name: call.name, arguments: slices.slice(1).join("") } }] })
		);
	}
	return { label: `lenient-delta-tool-${variant}`, tools: [call], deltaToolChannel: true, chunks, directOnly: true };
}

/**
 * Delta-channel calls whose frames carry no index, the shape of servers that identify a call by its id alone: two
 * calls interleaved with the id on every frame, or one call whose continuation frames carry nothing but arguments.
 * Direct only: what the proxy makes of index-less deltas is LiteLLM's behavior, not this processor's.
 */
function indexlessDeltaToolEvent(state: GeneratorState): FuzzEvent {
	if (state.random() < 0.5) {
		const first = toolCallSpec(state);
		const firstIndex = state.toolIndex++;
		const second = toolCallSpec(state);
		const secondIndex = state.toolIndex++;
		const chunks = interleave(
			deltaToolFrames(state, first, firstIndex, "id"),
			deltaToolFrames(state, second, secondIndex, "id")
		);
		return {
			label: "indexless-parallel-tools",
			tools: [first, second],
			deltaToolChannel: true,
			chunks,
			directOnly: true,
		};
	}
	const call = toolCallSpec(state);
	const index = state.toolIndex++;
	return {
		label: "indexless-bare-continuation",
		tools: [call],
		deltaToolChannel: true,
		chunks: deltaToolFrames(state, call, index, "bare"),
		directOnly: true,
	};
}

/**
 * A lone begin sigil inside prose, a model writing about the format. The prose behind it runs past the header bound,
 * so the parser releases it within this event, and the sigil itself is stripped like any other stray control token.
 */
function straySigilProseEvent(state: GeneratorState): FuzzEvent {
	const pre = `${words(state, 2)} `;
	let post = "";
	while (post.length <= MAX_TOOL_CALL_HEADER_LENGTH + ARG_BEGIN_LENGTH) {
		post += ` ${words(state, 3)}`;
	}
	const full = `${pre}<|tool_call_begin|>${post}`;
	return {
		label: "stray-sigil-prose",
		text: pre + post,
		chunks: randomSlices(state, full).map((slice) => chunkOf({ content: slice })),
	};
}

/** Two byte-identical calls on the delta channel: the max(N, M) rule says both emit. */
function sameChannelTwinsEvent(state: GeneratorState): FuzzEvent {
	const call = toolCallSpec(state);
	const firstIndex = state.toolIndex++;
	const secondIndex = state.toolIndex++;
	const argText = JSON.stringify(call.args);
	return {
		label: "same-channel-twins",
		tools: [call, call],
		deltaToolChannel: true,
		chunks: [
			chunkOf({
				tool_calls: [
					{
						index: firstIndex,
						id: `call_fuzz_${firstIndex}`,
						type: "function",
						function: { name: call.name, arguments: argText },
					},
					{
						index: secondIndex,
						id: `call_fuzz_${secondIndex}`,
						type: "function",
						function: { name: call.name, arguments: argText },
					},
				],
			}),
		],
	};
}

/** Inline call without the ":index" header suffix (content-key dedup path). */
function inlineNoIndexEvent(state: GeneratorState): FuzzEvent {
	const call = toolCallSpec(state);
	state.toolIndex++;
	const pre = `${words(state, 1)} `;
	const full = `${pre}<|tool_call_begin|>${call.name}<|tool_call_argument_begin|>${JSON.stringify(call.args)}<|tool_call_end|>`;
	return {
		label: "inline-no-index",
		text: pre,
		tools: [call],
		chunks: randomSlices(state, full).map((slice) => chunkOf({ content: slice })),
	};
}

/** Structured content arrays; the proxy rejects arrays, so direct only. */
function structuredContentEvent(state: GeneratorState): FuzzEvent {
	const text = `${words(state, 2)} `;
	return {
		label: "structured-content",
		text,
		directOnly: true,
		chunks: [
			chunkOf({
				content: [
					{ type: "text", text },
					{ type: "mystery_block", payload: { deep: true } },
				],
			}),
		],
	};
}

/**
 * Stream-tail events: shapes whose contract is defined by end-of-stream handling, so they must come last and nothing
 * may follow them.
 */
function unterminatedInlineTail(state: GeneratorState): FuzzEvent {
	// A valid-JSON inline call whose end token never arrives: the flush path must still emit it exactly once.
	const call = toolCallSpec(state);
	const index = state.toolIndex++;
	const pre = `${words(state, 1)} `;
	const full = `${pre}<|tool_call_begin|>${call.name}:${index}<|tool_call_argument_begin|>${JSON.stringify(call.args)}`;
	return {
		label: "unterminated-inline-tail",
		text: pre,
		tools: [call],
		chunks: randomSlices(state, full).map((slice) => chunkOf({ content: slice })),
	};
}

function truncatedTokenTail(state: GeneratorState): FuzzEvent {
	// A partial control token at end of stream is protocol residue and must be dropped, while the text before it
	// survives.
	const partials = ["<|tool_call_beg", "<|tool_call_argument_", "<|tool_c"];
	const text = `${words(state, 1)} `;
	const partial = expectDefined(partials[Math.floor(state.random() * partials.length)]);
	return {
		label: "truncated-token-tail",
		text,
		chunks: randomSlices(state, text + partial).map((slice) => chunkOf({ content: slice })),
	};
}

/**
 * A stream of 1 to 7 events drawn from `kinds` by weight, with one optional tail from `tails`. The defaults are the
 * chat decoder's full tables; the Responses targets pass the subsets the shared oracle covers there (fuzzResponses.ts).
 */
export function generateEvents(
	random: () => number,
	directMode: boolean,
	kinds: readonly PropertyEventKindWeight[] = PROPERTY_EVENT_KIND_WEIGHTS,
	tails: readonly TailEventKind[] = TAIL_EVENT_KINDS
): FuzzEvent[] {
	const state: GeneratorState = { random, toolIndex: 0, citationIndex: 0, allowSurrogateSplit: directMode };
	const table = kinds.filter((entry) => directMode || !entry.directOnly);
	const totalWeight = table.reduce((sum, entry) => sum + entry.weight, 0);

	const eventCount = 1 + Math.floor(random() * 7);
	const events: FuzzEvent[] = [];
	for (let i = 0; i < eventCount; i++) {
		let roll = random() * totalWeight;
		for (const entry of table) {
			roll -= entry.weight;
			if (roll <= 0) {
				events.push(buildEvent(entry.kind, state));
				break;
			}
		}
	}

	// One optional tail whose behavior is defined by end-of-stream handling, drawn from the SAME registry the property
	// suites use (equal slices, ~15% each), so the docker targets exercise every tail kind too.
	const tailRoll = random();
	const tailIndex = Math.floor(tailRoll / 0.15);
	if (tailIndex < tails.length) {
		events.push(buildTailEvent(expectDefined(tails[tailIndex]), state));
	}
	return events;
}

// ── Deterministic per-kind construction for the fast-check property suites ───

/**
 * Everything the direct docker target generates is valid in-process too: StreamProcessor is the same code with no proxy
 * in front to reject lenient shapes.
 *
 *   generateEvents draws from it, the property suites mirror it through fc.oneof, and PropertyEventKind derives from it
 *     -> a new kind cannot exist without a weight row
 */
export const PROPERTY_EVENT_KIND_WEIGHTS = [
	{ kind: "text", weight: 26, directOnly: false },
	{ kind: "delta-tool", weight: 12, directOnly: false },
	{ kind: "inline-tool", weight: 9, directOnly: false },
	{ kind: "duplicate-tool", weight: 6, directOnly: false },
	{ kind: "interleaved-tools", weight: 6, directOnly: false },
	{ kind: "split-delta-tool", weight: 6, directOnly: false },
	{ kind: "split-inline-tool", weight: 5, directOnly: false },
	{ kind: "same-channel-twins", weight: 5, directOnly: false },
	{ kind: "inline-no-index", weight: 5, directOnly: false },
	{ kind: "stray-sigil-prose", weight: 4, directOnly: false },
	{ kind: "citation", weight: 6, directOnly: false },
	{ kind: "reasoning", weight: 9, directOnly: false },
	{ kind: "junk-fields", weight: 4, directOnly: false },
	{ kind: "refusal", weight: 5, directOnly: true },
	{ kind: "malformed", weight: 5, directOnly: true },
	{ kind: "lenient-delta-tool", weight: 5, directOnly: true },
	{ kind: "indexless-delta-tool", weight: 5, directOnly: true },
	{ kind: "structured-content", weight: 4, directOnly: true },
] as const;
export type PropertyEventKindWeight = (typeof PROPERTY_EVENT_KIND_WEIGHTS)[number];
export type PropertyEventKind = PropertyEventKindWeight["kind"];

export const TAIL_EVENT_KINDS = ["unterminated-inline-tail", "truncated-token-tail", "empty-args-delta-tool"] as const;
export type TailEventKind = (typeof TAIL_EVENT_KINDS)[number];

function buildEvent(kind: PropertyEventKind, state: GeneratorState): FuzzEvent {
	switch (kind) {
		case "text":
			return textEvent(state);
		case "delta-tool":
			return deltaToolEvent(state);
		case "inline-tool":
			return inlineToolEvent(state);
		case "duplicate-tool":
			return duplicateToolEvent(state);
		case "interleaved-tools":
			return interleavedToolsEvent(state);
		case "split-delta-tool":
			return splitDeltaToolEvent(state);
		case "split-inline-tool":
			return splitInlineToolEvent(state);
		case "same-channel-twins":
			return sameChannelTwinsEvent(state);
		case "inline-no-index":
			return inlineNoIndexEvent(state);
		case "stray-sigil-prose":
			return straySigilProseEvent(state);
		case "citation":
			return citationEvent(state);
		case "reasoning":
			return reasoningEvent(state);
		case "junk-fields":
			return junkFieldsEvent();
		case "refusal":
			return refusalEvent(state);
		case "malformed":
			return malformedEvent(state);
		case "lenient-delta-tool":
			return lenientDeltaToolEvent(state);
		case "indexless-delta-tool":
			return indexlessDeltaToolEvent(state);
		case "structured-content":
			return structuredContentEvent(state);
	}
}

/**
 * Build one event of the given kind from its own seed, sharing `state` so tool and citation indices stay sequential
 * across the stream. Kind and seed are the shrinkable coordinates: this stays a pure function of (kind, seed,
 * position).
 */
export function makePropertyEvent(kind: PropertyEventKind, seed: number, state: GeneratorState): FuzzEvent {
	state.random = mulberry32(seed);
	return buildEvent(kind, state);
}

function buildTailEvent(kind: TailEventKind, state: GeneratorState): FuzzEvent {
	switch (kind) {
		case "unterminated-inline-tail":
			return unterminatedInlineTail(state);
		case "truncated-token-tail":
			return truncatedTokenTail(state);
		case "empty-args-delta-tool":
			return emptyArgsDeltaToolEvent(state);
	}
}

export function makeTailEvent(kind: TailEventKind, seed: number, state: GeneratorState): FuzzEvent {
	state.random = mulberry32(seed);
	return buildTailEvent(kind, state);
}

// ── Assembly: events to chunks plus the exact expected outcome ───────────────

export interface AssembledStream {
	chunks: unknown[];
	expectedText: string;
	expectedToolCalls: ExpectedToolCall[];
	/**
	 * Thinking text the stream must surface as thinking parts, in stream order. The in-process oracles assert it on
	 * every stream, empty included; the docker oracle skips a stream whose events declare none.
	 */
	expectedThinking: string;
	/** Whether text preceded the first delta-channel call, so expectedText carries the spacer the chat decoder inserts there. */
	spacerInserted: boolean;
}

export function assemble(events: FuzzEvent[]): AssembledStream {
	const chunks: unknown[] = [chunkOf({ role: "assistant" })];
	const expectedToolCalls: ExpectedToolCall[] = [];
	const citations = new Map<string, string>();
	let expectedText = "";
	let expectedThinking = "";
	let hintInserted = false;

	for (const event of events) {
		// The extension inserts a single space between already-emitted text and the first delta-channel tool call of
		// the stream.
		if (event.deltaToolChannel && expectedText.length > 0 && !hintInserted) {
			expectedText += " ";
			hintInserted = true;
		}
		if (event.text) {
			expectedText += event.text;
		}
		if (event.tools) {
			expectedToolCalls.push(...event.tools);
		}
		if (event.thinking) {
			expectedThinking += event.thinking;
		}
		if (event.citation && !citations.has(event.citation.url)) {
			citations.set(event.citation.url, event.citation.title);
		}
		chunks.push(...event.chunks);
	}

	chunks.push(chunkOf({}, expectedToolCalls.length > 0 ? "tool_calls" : "stop"));
	if (citations.size > 0) {
		const lines = Array.from(citations.entries()).map(([url, title]) => `- [${title}](${url})`);
		expectedText += `\n\nSources:\n${lines.join("\n")}`;
	}
	return { chunks, expectedText, expectedToolCalls, expectedThinking, spacerInserted: hintInserted };
}

/**
 * The oracle's text under the Responses decoder's spacer rule. Both decoders space once between assistant text and the
 * first tool call: the chat decoder as a call's frames arrive, the Responses decoder also as a call dispatches
 * (processor.test.ts pins the flush behind the text). The servers these suites face, the fake's renderer and LiteLLM's
 * bridge, close a call after the text (its done event at the stream's end, or the terminal payload), so a stream whose
 * text follows every call's opening ends on the spacer.
 */
export function responsesExpectedText(assembled: AssembledStream): string {
	const trailing = assembled.expectedToolCalls.length > 0 && assembled.expectedText !== "" && !assembled.spacerInserted;
	return trailing ? `${assembled.expectedText} ` : assembled.expectedText;
}
