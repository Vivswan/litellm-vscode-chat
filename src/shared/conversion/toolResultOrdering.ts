/** One history unit the walk places: a chat message, or the Responses items a message's part becomes. */
interface OrderedUnit<Unit, Image> {
	readonly unit: Unit;

	/** The wire ids of the tool calls the unit opens: an assistant turn's calls, which travel as one unit. */
	readonly opens?: readonly string[] | undefined;

	/** The wire id of the tool call the unit answers: a tool result. */
	readonly answers?: string | undefined;

	/** The images the unit's tool result carried; they trail the run of answers as one user message. */
	readonly toolImages?: readonly Image[] | undefined;
}

interface ToolResultOrderingSink<Unit, Image> {
	/** Appends one unit to the wire list. */
	place(unit: Unit): void;

	/** Appends the user message that carries a run of tool results' images, after the run's last answer. */
	placeToolImages(images: readonly Image[]): void;
}

interface ToolResultOrdering<Unit, Image> {
	/** Places the unit, or holds it until the open calls are answered. */
	push(entry: OrderedUnit<Unit, Image>): void;

	/** Places what is still held, then the trailing images. Nothing is pushed after it. */
	finish(): void;
}

/**
 * The walk both history converters order their units through: a turn's calls, then the run of their results with
 * nothing else between, then the results' images as one user message. Units go in by history order; the sink
 * receives the wire order.
 *
 * Chat Completions rejects a tool message that does not answer the preceding assistant message's tool_calls, and
 * LiteLLM bridges /v1/responses through /v1/chat/completions for a provider with no Responses API of its own, so both
 * endpoints need the same guarantee. Tool calls may ride non-assistant messages with their answers arriving messages
 * later, so the wire gets it here: while any call is open, everything but its answers waits until the turns close.
 */
export function toolResultOrdering<Unit, Image>(
	sink: ToolResultOrderingSink<Unit, Image>
): ToolResultOrdering<Unit, Image> {
	const openCalls = new Map<string, number>();
	let openTotal = 0;
	const deferred: OrderedUnit<Unit, Image>[] = [];
	// The flush waits for the first unit that answers nothing: one image message per run of answers, after its last
	// answer, never interleaved.
	let pendingToolImages: Image[] = [];

	const answersOpenCall = (entry: OrderedUnit<Unit, Image>): boolean =>
		entry.answers !== undefined && (openCalls.get(entry.answers) ?? 0) > 0;
	const mustDefer = (entry: OrderedUnit<Unit, Image>): boolean => openTotal > 0 && !answersOpenCall(entry);

	const place = (entry: OrderedUnit<Unit, Image>): void => {
		if (entry.answers === undefined && pendingToolImages.length > 0) {
			sink.placeToolImages(pendingToolImages);
			pendingToolImages = [];
		}

		for (const id of entry.opens ?? []) {
			openCalls.set(id, (openCalls.get(id) ?? 0) + 1);
			openTotal++;
		}
		const answered = entry.answers;
		if (answered !== undefined && (openCalls.get(answered) ?? 0) > 0) {
			openCalls.set(answered, (openCalls.get(answered) ?? 0) - 1);
			openTotal--;
		}

		sink.place(entry.unit);
		// Attached only now, so a deferred answer's images cannot flush ahead of the answer they came from.
		if (entry.toolImages) {
			pendingToolImages.push(...entry.toolImages);
		}
	};

	return {
		push(entry) {
			if (mustDefer(entry)) {
				deferred.push(entry);
				return;
			}

			place(entry);
			// Drain by first-placeable, not head-only: a deferred unit that opens calls reopens a turn, and its answers
			// may sit behind other deferrals. Terminates because every iteration removes one entry.
			for (;;) {
				const index = deferred.findIndex((waiting) => !mustDefer(waiting));
				if (index < 0) {
					break;
				}
				const [next] = deferred.splice(index, 1);
				if (next) {
					place(next);
				}
			}
		},
		finish() {
			// Only a call that never got its answer leaves a deferral behind; validation rejects such histories before
			// send, but conversion stays total.
			for (const entry of deferred) {
				place(entry);
			}
			if (pendingToolImages.length > 0) {
				sink.placeToolImages(pendingToolImages);
			}
		},
	};
}
