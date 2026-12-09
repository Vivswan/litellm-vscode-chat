/**
 * The shape Copilot's compaction gives a chat: the summary its summarization prompt asks the model for, and the
 * opening turn it then writes in place of the history.
 *
 *   Hand-authored after vscode-copilot-chat's summarizedConversationHistory.tsx: the summary sits inside a
 *     conversation-summary tag with the transcript hint appended to its text. The resolver reads the text as opaque;
 *     the shape only keeps the fixture recognizable.
 */

const SECTION_HEADINGS = [
	"## 1. Conversation Overview",
	"## 2. Technical Foundation",
	"## 3. Codebase Status",
	"## 4. Problem Resolution",
	"## 5. Progress Tracking",
	"## 6. Active Work State",
	"## 7. Recent Operations",
	"## 8. Continuation Plan",
];

/** A summary of a chat about `topic`: the headings Copilot's prompt asks for, two lines of the topic's own per section. */
export function compactionSummary(topic: string): string {
	return SECTION_HEADINGS.flatMap((heading, index) => [
		heading,
		`- The ${topic} work item number ${index} was traced through its module and its tests.`,
		`- The ${topic} follow-up for section ${index} still needs its documentation updated.`,
	]).join("\n");
}

/** The opening turn Copilot writes after compaction: the summary inside its tag, the transcript hint after it. */
export function compactedOpening(summary: string): string {
	return [
		"<conversation-summary>",
		summary,
		"If you need specific details from before compaction (such as exact code snippets, error messages, tool results, " +
			"or content you previously generated), use the read_file tool to look up the full uncompacted conversation " +
			'transcript at: "/home/user/.copilot/transcript.md"',
		"At the time of this request, the transcript has 1234 lines.",
		'Example usage: read_file(filePath: "/home/user/.copilot/transcript.md")',
		"</conversation-summary>",
		"",
	].join("\n");
}
