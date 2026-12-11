import * as assert from "node:assert";
import * as vscode from "vscode";
import type { GroupServer, LiteLLMModelInfo } from "../../../provider/catalog/groupModels";
import { parseModelMetadata } from "../../../provider/catalog/groupModels";
import type { ChatRequestContext } from "../../../provider/transport/chatClient";
import { ChatClient } from "../../../provider/transport/chatClient";
import type { TransportFetch } from "../../../provider/transport/nodeHttpFetch";
import { convertMessages } from "../../../shared/conversion/messages";
import { normalizeBaseUrl } from "../../../shared/util/baseUrl";
import { fixedHeaderValue } from "../../../shared/util/headers";
import { assertContains, expectDefined, makeLogger, makeModelInfo } from "../../pureHelpers";
import { userMessage, withConfig } from "../../testUtils";
import { compactedOpening, compactionSummary } from "../../util/copilotCompaction";

const TEST_AGENT = fixedHeaderValue("test-agent");

function controllableStream(): { stream: ReadableStream<Uint8Array>; push(text: string): void; close(): void } {
	let controller!: ReadableStreamDefaultController<Uint8Array>;
	const stream = new ReadableStream<Uint8Array>({
		start(c) {
			controller = c;
		},
	});
	const encoder = new TextEncoder();
	return {
		stream,
		push: (text: string) => controller.enqueue(encoder.encode(text)),
		close: () => controller.close(),
	};
}

function sseResponse(stream: ReadableStream<Uint8Array>): Response {
	return new Response(stream, { status: 200, headers: { "Content-Type": "text/event-stream" } });
}

/** A tool-call delta without an id, forcing the client to generate one. */
function idlessToolCallChunk(name: string): string {
	const chunk = {
		choices: [{ delta: { tool_calls: [{ index: 0, function: { name, arguments: '{"x":1}' } }] } }],
	};
	return `data: ${JSON.stringify(chunk)}\n\n`;
}

function collector(): {
	callIds: string[];
	toolNames: string[];
	progress: vscode.Progress<vscode.LanguageModelResponsePart>;
} {
	const callIds: string[] = [];
	const toolNames: string[] = [];
	return {
		callIds,
		toolNames,
		progress: {
			report: (part: vscode.LanguageModelResponsePart) => {
				if (part instanceof vscode.LanguageModelToolCallPart) {
					callIds.push(part.callId);
					toolNames.push(part.name);
				}
			},
		},
	};
}

/** The group's live connection, which the provider resolves from the model's group identity before calling send. */
const server: GroupServer = {
	baseUrl: normalizeBaseUrl("http://litellm.test"),
	apiKey: fixedHeaderValue("k"),
	label: "Default",
};

/** Transport never routes, so the fixture needs no group identity: send reads only what the parse carries. */
const model = makeModelInfo();

const messages: vscode.LanguageModelChatRequestMessage[] = [
	{
		role: vscode.LanguageModelChatMessageRole.User,
		content: [new vscode.LanguageModelTextPart("hi")],
		name: undefined,
	},
];

const options = {
	toolMode: vscode.LanguageModelChatToolMode.Auto,
} as unknown as vscode.ProvideLanguageModelChatResponseOptions;

/** A request for `model` (or the fixture) over `server`, parsed the way the provider hands it to send. */
function request(overrides: Partial<ChatRequestContext> & { model?: LiteLLMModelInfo } = {}): ChatRequestContext {
	const { model: target = model, ...rest } = overrides;
	return {
		metadata: parseModelMetadata(target),
		server,
		messages,
		options,
		progress: collector().progress,
		token: new vscode.CancellationTokenSource().token,
		...rest,
	};
}

suite("provider/transport/chatClient", () => {
	// These tests inject the transport: they observe interleaved stream delivery across concurrent requests,
	// AbortSignal wiring, and injected transport errors, none of which msw handlers can express.
	test("concurrent send() calls generate disjoint tool-call IDs", async () => {
		const first = controllableStream();
		const second = controllableStream();
		const bodies = [first, second];
		const client = new ChatClient({
			userAgent: TEST_AGENT,
			fetch: async () => {
				const body = bodies.shift();
				assert.ok(body, "Only two requests are expected");
				return sseResponse(body.stream);
			},
		});

		const a = collector();
		const b = collector();
		const token = new vscode.CancellationTokenSource().token;
		const sendA = client.send(request({ progress: a.progress, token }));
		const sendB = client.send(request({ progress: b.progress, token }));

		first.push(idlessToolCallChunk("tool_one"));
		second.push(idlessToolCallChunk("tool_two"));
		first.push("data: [DONE]\n\n");
		second.push("data: [DONE]\n\n");
		first.close();
		second.close();
		await Promise.all([sendA, sendB]);

		assert.equal(a.callIds.length, 1, "First request should emit one generated tool call");
		assert.equal(b.callIds.length, 1, "Second request should emit one generated tool call");
		const all = new Set([...a.callIds, ...b.callIds]);
		assert.equal(all.size, 2, `Generated IDs must be disjoint across overlapping requests, got ${[...all]}`);
		for (const id of all) {
			assert.match(id, /^call_\d+$/);
		}
	});

	test("a digit-leading tool name is defined letter-leading on the wire and reported back under the host's name (#690)", async () => {
		const hostName = "1c_mcp_server-execute_query";
		let sentToolNames: string[] = [];
		const client = new ChatClient({
			userAgent: TEST_AGENT,
			fetch: async (_url, init) => {
				const body = JSON.parse(String(init?.body)) as { tools: { function: { name: string } }[] };
				sentToolNames = body.tools.map((t) => t.function.name);
				const stream = controllableStream();
				stream.push(idlessToolCallChunk(expectDefined(sentToolNames[0])));
				stream.push("data: [DONE]\n\n");
				stream.close();
				return sseResponse(stream.stream);
			},
		});
		const sink = collector();
		const toolOptions = {
			toolMode: vscode.LanguageModelChatToolMode.Auto,
			tools: [{ name: hostName, description: "", inputSchema: {} }],
		} as unknown as vscode.ProvideLanguageModelChatResponseOptions;

		await client.send(request({ options: toolOptions, progress: sink.progress }));

		assert.deepStrictEqual(sentToolNames, ["tool_1c_mcp_server-execute_query"]);
		assert.deepStrictEqual(sink.toolNames, [hostName]);
	});

	test("a chat whose requests carry Copilot's conversation id rides one session, its id-less /compact summarization request included (#698)", async () => {
		const sessionIds: (string | null)[] = [];
		const client = new ChatClient({
			userAgent: TEST_AGENT,
			fetch: async (_url, init) => {
				sessionIds.push(new Headers(init?.headers).get("x-litellm-session-id"));
				const stream = controllableStream();
				stream.push(`data: ${JSON.stringify({ choices: [{ delta: { content: "done" } }] })}\n\n`);
				stream.push("data: [DONE]\n\n");
				stream.close();
				return sseResponse(stream.stream);
			},
		});
		const withChat = (conversationId: string): vscode.ProvideLanguageModelChatResponseOptions =>
			({
				toolMode: vscode.LanguageModelChatToolMode.Auto,
				modelOptions: { _conversationId: conversationId },
			}) as unknown as vscode.ProvideLanguageModelChatResponseOptions;

		// Copilot's shapes: the ordinary requests carry the chat's id and open with the environment turn; the
		// summarization request a /compact makes carries none and opens with the question, later with the summary.
		const environment = userMessage("<environment_info>\nThe user's current OS is: Linux\n</environment_info>");
		const question = userMessage("refactor the parser module");
		const answer: vscode.LanguageModelChatRequestMessage = {
			role: vscode.LanguageModelChatMessageRole.Assistant,
			content: [new vscode.LanguageModelTextPart("I will refactor it step by step.")],
			name: undefined,
		};
		const instruction = userMessage("Summarize the conversation history so far.");
		const summary = userMessage(compactedOpening(compactionSummary("parser")));
		await withConfig({ "chat.sessionId": "on" }, async () => {
			await client.send(request({ messages: [environment, question], options: withChat("chat-one") }));
			await client.send(request({ messages: [question, answer, instruction] }));
			await client.send(
				request({ messages: [environment, summary, userMessage("and the lexer?")], options: withChat("chat-one") })
			);
			await client.send(request({ messages: [environment, question], options: withChat("chat-two") }));
		});

		const [opened, summarized, compacted, other] = sessionIds;
		assert.ok(opened, "the first request must carry a session id");
		assert.match(opened, /^vscode-chat-[0-9a-f]{12}$/);
		assert.ok(!opened.includes("chat-one"), "the conversation id must not ride the header");
		assert.strictEqual(summarized, opened, "the id-less summarization request files with its chat");
		assert.strictEqual(compacted, opened, "the compacted chat keeps its session");
		assert.ok(other && other !== opened, "another chat with the same question rides its own session");
	});

	test("the request's model field is the stamped rawModelId, never the exposed ID", async () => {
		// Group mints register raw IDs today, so most fixtures have the two equal; this one diverges them on purpose to
		// pin the route: the wire `model` must come from litellm.rawModelId, not from the exposed model.id.
		const body = controllableStream();
		let wireBody: unknown;
		const client = new ChatClient({
			userAgent: TEST_AGENT,
			fetch: async (_url, init) => {
				wireBody = JSON.parse(String(init?.body));
				return sseResponse(body.stream);
			},
		});
		const diverged = {
			...model,
			id: "picker-alias/gpt-4:cheapest",
			litellm: { ...model.litellm, rawModelId: "gpt-4:cheapest" },
		} satisfies LiteLLMModelInfo;
		const send = client.send(request({ model: diverged }));
		body.push("data: [DONE]\n\n");
		body.close();
		await send;
		assert.ok(typeof wireBody === "object" && wireBody !== null, "the request carried a JSON body");
		assert.strictEqual(
			(wireBody as { model?: unknown }).model,
			"gpt-4:cheapest",
			"the route reads the mint-stamped raw ID"
		);
	});

	test("a model whose endpoint capability names responses posts the Responses body to /responses, decodes the Responses stream, and logs the url it posted to", async () => {
		let requestUrl = "";
		let wireBody: Record<string, unknown> = {};
		const { logger, lines } = makeLogger();
		const client = new ChatClient({
			userAgent: TEST_AGENT,
			logger,
			fetch: async (url, init) => {
				requestUrl = String(url);
				wireBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
				const stream = controllableStream();
				stream.push(`data: ${JSON.stringify({ type: "response.output_text.delta", delta: "hi" })}\n\n`);
				stream.close();
				return sseResponse(stream.stream);
			},
		});
		const responsesModel = {
			...model,
			litellm: { ...model.litellm, endpoint: "responses" },
		} satisfies LiteLLMModelInfo;
		const parts: vscode.LanguageModelResponsePart[] = [];
		const progress = { report: (part: vscode.LanguageModelResponsePart) => parts.push(part) };

		await client.send(request({ model: responsesModel, progress }));

		assert.ok(requestUrl.endsWith("/v1/responses"), `the request must reach the Responses path, got ${requestUrl}`);
		assert.deepStrictEqual(wireBody.input, [{ role: "user", content: "hi" }]);
		assert.strictEqual(wireBody.max_output_tokens, 4096, "the resolved cap goes out under the Responses name");
		assert.strictEqual(wireBody.store, false);
		assert.deepStrictEqual(wireBody.include, ["reasoning.encrypted_content"]);
		assert.ok(!("messages" in wireBody), "the chat message array never reaches the Responses wire");
		assert.ok(!("max_tokens" in wireBody), "the chat cap name never reaches the Responses wire");
		// A Responses event carries no choices, so the chat decoder would have emitted nothing for it.
		const texts = parts.flatMap((part) => (part instanceof vscode.LanguageModelTextPart ? [part.value] : []));
		assert.deepStrictEqual(texts, ["hi"], "the Responses decoder read the Responses stream");
		const sending = lines.find((line) => line.startsWith("Sending chat request"));
		assert.ok(sending !== undefined, "the request logs its url");
		assertContains(sending, `"url": "${requestUrl}"`, "the logged url is the url the request was posted to");
	});

	test("the request's audio.format reaches the emitted audio DataPart as its mime", async () => {
		const body = controllableStream();
		const client = new ChatClient({ userAgent: TEST_AGENT, fetch: async () => sseResponse(body.stream) });

		const parts: vscode.LanguageModelResponsePart[] = [];
		const progress = { report: (p: vscode.LanguageModelResponsePart) => parts.push(p) };
		const audioOptions = {
			toolMode: vscode.LanguageModelChatToolMode.Auto,
			modelOptions: { audio: { voice: "alloy", format: "mp3" } },
		} as unknown as vscode.ProvideLanguageModelChatResponseOptions;
		const send = client.send(request({ options: audioOptions, progress }));

		body.push(`data: ${JSON.stringify({ choices: [{ delta: { audio: { id: "a1", data: "AQID" } } }] })}\n\n`);
		body.push("data: [DONE]\n\n");
		body.close();
		await send;

		const dataParts = parts.filter((p) => p instanceof vscode.LanguageModelDataPart);
		assert.equal(dataParts.length, 1, "the audio clip must surface as one DataPart");
		const part = dataParts[0] as vscode.LanguageModelDataPart;
		assert.equal(part.mimeType, "audio/mpeg", "the pass-through audio.format parameter names the encoding");
	});

	test("a validation-rejected request emits zero conversion-side logs and never reaches the transport", async () => {
		// A history that both fails validation (unpaired tool call) and would log during conversion (a DataPart with no
		// wire mapping).
		const rejectedMessages: vscode.LanguageModelChatRequestMessage[] = [
			{
				role: vscode.LanguageModelChatMessageRole.User,
				content: [
					new vscode.LanguageModelTextPart("hi"),
					new vscode.LanguageModelDataPart(new Uint8Array([1, 2, 3]), "application/octet-stream"),
				],
				name: undefined,
			},
			{
				role: vscode.LanguageModelChatMessageRole.Assistant,
				content: [new vscode.LanguageModelToolCallPart("call_1", "lookup", {})],
				name: undefined,
			},
		];
		const conversionLogPattern = /Skipping LanguageModelDataPart|Tool returned/;

		// Positive control: converting this history does emit the drop log, so the zero-logs assertion below cannot
		// pass vacuously.
		const controlLogs: string[] = [];
		convertMessages(rejectedMessages, { log: (message) => controlLogs.push(message) });
		assert.ok(
			controlLogs.some((message) => conversionLogPattern.test(message)),
			`the control conversion must log the dropped DataPart, got ${JSON.stringify(controlLogs)}`
		);

		let fetchCalled = false;
		const { logger, lines } = makeLogger();
		const client = new ChatClient({
			userAgent: TEST_AGENT,
			logger,
			fetch: async () => {
				fetchCalled = true;
				throw new Error("a validation-rejected request must never reach the transport");
			},
		});

		await assert.rejects(client.send(request({ messages: rejectedMessages })), /missing a tool result/);

		assert.strictEqual(fetchCalled, false, "the rejected request must never leave the machine");
		const leaked = lines.filter((message) => conversionLogPattern.test(message));
		assert.deepStrictEqual(leaked, [], "a validation-rejected request must emit zero conversion-side logs");
	});

	test("user cancellation aborts the in-flight request and throws CancellationError", async () => {
		let observedSignal: AbortSignal | undefined;
		const client = new ChatClient({
			userAgent: TEST_AGENT,
			fetch: async (_url, init) => {
				observedSignal = init?.signal ?? undefined;
				const signal = init?.signal;
				// Behave like the real transport: the body stream errors when the request signal aborts.
				const stream = new ReadableStream<Uint8Array>({
					start(controller) {
						signal?.addEventListener("abort", () => controller.error(signal.reason ?? new Error("aborted")));
					},
				});
				return sseResponse(stream);
			},
		});

		const cts = new vscode.CancellationTokenSource();
		const sendPromise = client.send(request({ token: cts.token }));
		setTimeout(() => cts.cancel(), 20);

		await assert.rejects(sendPromise, (err: unknown) => {
			assert.ok(err instanceof vscode.CancellationError, `Expected CancellationError, got ${String(err)}`);
			return true;
		});
		assert.ok(observedSignal, "the transport should receive an AbortSignal");
		assert.strictEqual(observedSignal.aborted, true, "Cancellation must abort the request signal");
	});

	test("request timeout surfaces an actionable error naming the chat.timeout setting", async () => {
		const client = new ChatClient({
			userAgent: TEST_AGENT,
			fetch: async () => {
				throw new DOMException("The operation timed out.", "TimeoutError");
			},
		});

		await assert.rejects(client.send(request()), /chat\.timeout/);
	});

	test("a stream that stalls mid-body aborts at the configured chat.timeout", async function () {
		// The configured timeouts are hard whole-call bounds. The SDK's own timeout disarms once headers arrive and the
		// transport has no idle clock, so only send()'s AbortSignal.timeout wiring can abort a body that stops flowing.
		this.timeout(10000);
		const stalling: TransportFetch = async (_url, init) => {
			const signal = init?.signal;
			const encoder = new TextEncoder();
			const stream = new ReadableStream<Uint8Array>({
				start(controller) {
					// Like the real transport, the body stream errors when the request signal aborts.
					controller.enqueue(encoder.encode('data: {"choices":[{"delta":{"content":"partial"}}]}\n\n'));
					signal?.addEventListener("abort", () => controller.error(signal.reason ?? new Error("aborted")));
				},
			});
			return sseResponse(stream);
		};
		await withConfig({ "chat.timeout": 1000 }, async () => {
			const client = new ChatClient({ userAgent: TEST_AGENT, fetch: stalling });

			const startedAt = Date.now();
			await assert.rejects(client.send(request()), /chat\.timeout/);
			assert.ok(
				Date.now() - startedAt >= 900,
				"the abort must come from the whole-call timeout, not an early transport failure"
			);
		});
	});
});
