/**
 * The configure-jump's landing: no record matches DeepSeek R1, so the inspector's button creates a fresh draft group
 * keyed by the exact model ID and opens its matcher editor overlay over the Settings tab, unapplied.
 */
import type { RenderFixture } from "../render-dashboard.ts";
import { baseState } from "./shared.ts";

const fixture: RenderFixture = {
	messages: [{ kind: "push", state: baseState() }],
	respond: {
		readModelParameters: {
			kind: "response",
			payload: {
				projection: {
					rows: [],
					picker: [],
					maxTokens: { source: "capped", value: 4096 },
					diagnostics: [],
				},
			},
		},
	},
	steps: [
		`document.querySelector('button[aria-label="Inspect DeepSeek R1 on gateway"]').click()`,
		'[...document.querySelectorAll("button")].find((b) => b.textContent.trim() === "Configure parameters for this model").click()',
	],
	viewport: { width: 1300, height: 2100 },
	settleMs: 500,
};

export default fixture;
