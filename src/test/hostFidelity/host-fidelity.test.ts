import * as assert from "node:assert";
import * as vscode from "vscode";
import { probeApiType } from "../../provider/catalog/apiTypeProbe";
import { CONFIG_SECTION } from "../../shared/config/settingSpec";
import { statusClassification } from "../../shared/servers";
import { type CaptureServer, createCaptureServer } from "../capture-server";
import {
	addGroup,
	refreshEntryModels,
	restoreServersSettingAfterRun,
	scopedExact,
	uniqueName,
	waitForGroupStatus,
	waitForModels,
	writeServerEntry,
} from "../groupApiHelpers";
import {
	catalogOff,
	collectStream,
	ensureActivated,
	extractText,
	extractThinkingParts,
	extractToolCalls,
	getThinkingPartClass,
	requestUrlsAfter,
	sessionLogLines,
} from "../hostApiHelpers";
import { expectDefined } from "../pureHelpers";
import { SLOW_STREAM_CHUNK_COUNT } from "../scenarios";

/**
 * Groups are add-only for the host lifetime, so each suite mints per-group-unique model IDs and scopes its
 * model-list assertions to that universe. Live mode is an explicit opt-in (LITELLM_REAL_LIVE=1) so ambient
 * LITELLM_REAL_* vars cannot silently turn `bun run test` into a live run with the capture suites collapsed to
 * skip stubs.
 */

const REAL_BASE_URL = process.env.LITELLM_REAL_BASE_URL || "";
const REAL_API_KEY = process.env.LITELLM_REAL_API_KEY ?? "";
const REAL_MODEL_ID = process.env.LITELLM_REAL_MODEL || "";
const REAL_TIMEOUT = Number(process.env.LITELLM_REAL_TIMEOUT) || 0;
const IS_LIVE = process.env.LITELLM_REAL_LIVE === "1";

// ── Capture-Mode Tests (deterministic) ───────────────────────────────────────

suite("Host-Fidelity Tests (capture)", () => {
	if (IS_LIVE) {
		test("SKIPPED: running in live mode, capture tests disabled", () => {});
		return;
	}

	/** Unique to this suite's group: the only way to attribute a host model to the group that serves it. */
	const modelId = uniqueName("openai/hf-capture");

	let server: CaptureServer;
	let model: vscode.LanguageModelChat;

	suiteSetup(async function () {
		this.timeout(60000);

		server = createCaptureServer({ modelId });
		await server.start();

		await ensureActivated();
		await catalogOff();
		const groupName = uniqueName("hf-capture");
		await addGroup({ name: groupName, baseUrl: `http://localhost:${server.port}`, apiKey: "test-key" });
		await waitForGroupStatus(groupName, (status) => status.state === "ok", 20000);
		const models = await waitForModels(
			scopedExact((candidate) => candidate.id === modelId, [modelId]),
			20000,
			`the capture group to expose ${modelId}`
		);
		model = expectDefined(
			models.find((candidate) => candidate.id === modelId),
			"host returned no capture model"
		);
	});

	suiteTeardown(async () => {
		if (server) {
			await server.close();
		}
	});

	async function sendAndCapture(
		messages: vscode.LanguageModelChatMessage[],
		options?: vscode.LanguageModelChatRequestOptions
	): Promise<{ body: Record<string, unknown>; parts: unknown[] }> {
		const response = await model.sendRequest(messages, options ?? {}, new vscode.CancellationTokenSource().token);
		const parts = await collectStream(response);
		const body = server.getLastRequest() ?? {};
		return { body, parts };
	}

	async function withModelParameters<T>(
		value: Record<string, Record<string, unknown>>,
		fn: () => Promise<T>
	): Promise<T> {
		const config = vscode.workspace.getConfiguration("litellm-vscode-chat");
		const original = config.inspect<Record<string, Record<string, unknown>>>("models.parameters")?.globalValue;
		await config.update("models.parameters", value, vscode.ConfigurationTarget.Global);
		try {
			return await fn();
		} finally {
			await config.update("models.parameters", original, vscode.ConfigurationTarget.Global);
		}
	}

	// ─── Model Discovery ─────────────────────────────────────────────────

	suite("model discovery", () => {
		test("selectChatModels returns model with vendor litellm", async () => {
			const models = await vscode.lm.selectChatModels({ vendor: "litellm" });
			assert.ok(models.length > 0, "Expected at least one model");
			assert.strictEqual(expectDefined(models[0]).vendor, "litellm");
		});

		test("the model registers with the fixture's declared input limit, family, and pricing", () => {
			// The host copies no maxOutputTokens onto this object; the declared 12000 is pinned on the wire as
			// max_tokens in the request contract suite. The fixture sits off the floors, so a floor-derived input
			// (112000) fails here directly.
			assert.deepStrictEqual(
				{
					maxInputTokens: model.maxInputTokens,
					family: model.family,
					inputCost: model.inputCost,
					outputCost: model.outputCost,
					priceCategory: model.priceCategory,
					pricing: model.pricing,
				},
				{
					maxInputTokens: 200000,
					family: "openai",
					// per-token 0.00000125 and 0.00001 convert to per-million 1.25 and 10
					inputCost: 1.25,
					outputCost: 10,
					// blended (3*1.25+10)/4 = 3.4375 lands in the medium band
					priceCategory: "medium",
					pricing: "$1.25 in / $10 out per 1M tokens",
				}
			);
		});

		test("countTokens prices bare text and a text message through the same estimator", async () => {
			const short = "Hello world";
			const long = "This is a much longer string that should yield more tokens than the short one";
			const shortCount = await model.countTokens(short);
			const longCount = await model.countTokens(long);
			const messageCount = await model.countTokens(vscode.LanguageModelChatMessage.User(short));
			assert.ok(shortCount > 0, `an eleven-character text must price above zero, got ${shortCount}`);
			assert.ok(longCount > shortCount, `longer text (${longCount}) must price above shorter text (${shortCount})`);
			assert.strictEqual(
				messageCount,
				shortCount,
				"a text-only user message converts to string content, so it prices exactly like the bare text: no role or wire scaffolding is counted"
			);
		});
	});

	// ─── Request Contract ────────────────────────────────────────────────

	suite("request contract", () => {
		setup(() => {
			server.setScenario("text-only");
		});

		test("valid modelOptions pass through to request body", async () => {
			const { body } = await sendAndCapture([vscode.LanguageModelChatMessage.User("hi")], {
				modelOptions: { temperature: 0.3, seed: 42 },
			});
			assert.strictEqual(body.temperature, 0.3, "temperature should pass through");
			assert.strictEqual(body.seed, 42, "seed should pass through");
		});

		test("underscore-prefixed keys are stripped from the outbound request", async () => {
			const { body } = await sendAndCapture([vscode.LanguageModelChatMessage.User("hi")], {
				modelOptions: {
					temperature: 0.5,
					_capturingTokenCorrelationId: "some-internal-id",
					_otherInternalField: true,
					_telemetry: { foo: 1 },
				},
			});
			assert.strictEqual(body.temperature, 0.5, "temperature should pass through");
			const underscoreKeys = Object.keys(body).filter((k) => k.startsWith("_"));
			assert.deepStrictEqual(
				underscoreKeys,
				[],
				`Underscore-prefixed keys should be stripped, but found: ${underscoreKeys.join(", ")}`
			);
		});

		test("advanced modelOptions like response_format and reasoning_effort pass through", async () => {
			const { body } = await sendAndCapture([vscode.LanguageModelChatMessage.User("hi")], {
				modelOptions: {
					response_format: { type: "json_object" },
					reasoning_effort: "high",
					top_k: 50,
				},
			});
			assert.deepStrictEqual(body.response_format, { type: "json_object" }, "response_format should pass through");
			assert.strictEqual(body.reasoning_effort, "high", "reasoning_effort should pass through");
			assert.strictEqual(body.top_k, 50, "top_k should pass through");
		});

		test("provider-owned fields cannot be overridden via modelOptions", async () => {
			const { body } = await sendAndCapture([vscode.LanguageModelChatMessage.User("hi")], {
				modelOptions: { model: "evil-model", stream: false, messages: [{ role: "system", content: "pwned" }] },
			});
			assert.notStrictEqual(body.model, "evil-model", "model should not be overridable");
			assert.strictEqual(body.stream, true, "stream should always be true");
			assert.ok(Array.isArray(body.messages), "messages should be an array");
			const msgs = body.messages as Array<{ role: string; content: string }>;
			assert.ok(!msgs.some((m) => m.content === "pwned"), "messages should not be overridable");
		});

		test("stream_options with include_usage is always present", async () => {
			const { body } = await sendAndCapture([vscode.LanguageModelChatMessage.User("hi")]);
			const streamOpts = body.stream_options as Record<string, unknown> | undefined;
			assert.ok(streamOpts, "stream_options should be present");
			assert.strictEqual(streamOpts.include_usage, true, "include_usage should be true");
		});

		test("messages are converted with correct roles", async () => {
			const msgs = [
				vscode.LanguageModelChatMessage.User("Hello"),
				vscode.LanguageModelChatMessage.Assistant("Hi there"),
				vscode.LanguageModelChatMessage.User("How are you?"),
			];
			const { body } = await sendAndCapture(msgs);
			const messages = body.messages as Array<{ role: string; content: string }>;
			assert.ok(Array.isArray(messages), "messages should be an array");
			assert.ok(messages.length >= 3, `Expected at least 3 messages, got ${messages.length}`);

			const userMsgs = messages.filter((m) => m.role === "user");
			const assistantMsgs = messages.filter((m) => m.role === "assistant");
			assert.ok(userMsgs.length >= 2, "Expected at least 2 user messages");
			assert.ok(assistantMsgs.length >= 1, "Expected at least 1 assistant message");
		});

		test("request body carries the raw model ID and the fixture's declared output limit as max_tokens", async () => {
			const { body } = await sendAndCapture([vscode.LanguageModelChatMessage.User("hi")]);
			assert.strictEqual(body.model, modelId, "the wire carries the raw model ID as served");
			assert.strictEqual(
				body.max_tokens,
				12000,
				"the fixture's server-declared output limit passes as-is; the min(4096, ...) cap applies only to guessed limits"
			);
		});

		test("no temperature is injected through the host path unless configured", async () => {
			const { body } = await sendAndCapture([vscode.LanguageModelChatMessage.User("hi")]);
			assert.strictEqual(body.temperature, undefined, "No temperature may be injected without configuration");
		});

		test("configured modelParameters pass through the host path unchanged", async () => {
			await withModelParameters({ [model.id]: { _replaceDefaults: true, top_p: 0.9, temperature: 0.4 } }, async () => {
				const { body } = await sendAndCapture([vscode.LanguageModelChatMessage.User("hi")]);
				assert.strictEqual(body.temperature, 0.4, "Configured temperature should be forwarded");
				assert.strictEqual(body.top_p, 0.9, "Configured parameter should be forwarded");
				assert.strictEqual(
					body._replaceDefaults,
					undefined,
					"Retired extension metadata must not leak into the request"
				);
			});
		});

		test("multi-turn conversation preserves all message roles and order", async () => {
			const msgs = [
				vscode.LanguageModelChatMessage.User("My name is Test."),
				vscode.LanguageModelChatMessage.Assistant("Hello Test!"),
				vscode.LanguageModelChatMessage.User("What is my name?"),
				vscode.LanguageModelChatMessage.Assistant("Your name is Test."),
				vscode.LanguageModelChatMessage.User("Correct!"),
			];
			const { body } = await sendAndCapture(msgs);
			const messages = body.messages as Array<{ role: string; content: string }>;
			const nonSystem = messages.filter((m) => m.role !== "system");
			assert.ok(nonSystem.length >= 5, `Expected at least 5 non-system messages, got ${nonSystem.length}`);
			assert.deepStrictEqual(
				nonSystem.slice(0, 5).map((m) => m.role),
				["user", "assistant", "user", "assistant", "user"]
			);
		});

		test("image data part is converted to image_url content block", async () => {
			// Minimal 1x1 red PNG
			const pngData = new Uint8Array([
				0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52, 0x00, 0x00,
				0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x02, 0x00, 0x00, 0x00, 0x90, 0x77, 0x53, 0xde, 0x00, 0x00, 0x00,
				0x0c, 0x49, 0x44, 0x41, 0x54, 0x08, 0xd7, 0x63, 0xf8, 0xcf, 0xc0, 0x00, 0x00, 0x00, 0x02, 0x00, 0x01, 0xe2,
				0x21, 0xbc, 0x33, 0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82,
			]);
			const msg = new vscode.LanguageModelChatMessage(vscode.LanguageModelChatMessageRole.User, [
				new vscode.LanguageModelTextPart("Describe this image."),
				new vscode.LanguageModelDataPart(pngData, "image/png"),
			]);
			const { body } = await sendAndCapture([msg]);
			const messages = body.messages as Array<{ role: string; content: unknown }>;
			const userMsg = messages.find((m) => m.role === "user" && Array.isArray(m.content));
			assert.ok(userMsg, "User message with image should have array content");
			const content = userMsg.content as Array<{ type: string }>;
			const textBlock = content.find((b) => b.type === "text");
			const imageBlock = content.find((b) => b.type === "image_url") as
				| { type: string; image_url: { url: string } }
				| undefined;
			assert.ok(textBlock, "Should have a text block");
			assert.ok(imageBlock, "Should have an image_url block");
			assert.ok(
				imageBlock.image_url.url.startsWith("data:image/png;base64,"),
				"image_url should contain base64 PNG data URL"
			);
		});

		test("multiple images in one message are all preserved", async () => {
			const pngData = new Uint8Array([
				0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52, 0x00, 0x00,
				0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x02, 0x00, 0x00, 0x00, 0x90, 0x77, 0x53, 0xde, 0x00, 0x00, 0x00,
				0x0c, 0x49, 0x44, 0x41, 0x54, 0x08, 0xd7, 0x63, 0xf8, 0xcf, 0xc0, 0x00, 0x00, 0x00, 0x02, 0x00, 0x01, 0xe2,
				0x21, 0xbc, 0x33, 0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82,
			]);
			const img1 = new vscode.LanguageModelDataPart(pngData, "image/png");
			const img2 = new vscode.LanguageModelDataPart(pngData, "image/png");
			const msg = new vscode.LanguageModelChatMessage(vscode.LanguageModelChatMessageRole.User, [
				new vscode.LanguageModelTextPart("Compare these:"),
				img1,
				img2,
			]);
			const { body } = await sendAndCapture([msg]);
			const messages = body.messages as Array<{ role: string; content: unknown }>;
			const userMsg = messages.find((m) => m.role === "user" && Array.isArray(m.content));
			assert.ok(userMsg, "Should have array content");
			const content = userMsg.content as Array<{ type: string }>;
			const imageBlocks = content.filter((b) => b.type === "image_url");
			assert.strictEqual(imageBlocks.length, 2, "Should have 2 image_url blocks");
		});

		test("text and image ordering is preserved", async () => {
			const pngData = new Uint8Array([
				0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52, 0x00, 0x00,
				0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x02, 0x00, 0x00, 0x00, 0x90, 0x77, 0x53, 0xde, 0x00, 0x00, 0x00,
				0x0c, 0x49, 0x44, 0x41, 0x54, 0x08, 0xd7, 0x63, 0xf8, 0xcf, 0xc0, 0x00, 0x00, 0x00, 0x02, 0x00, 0x01, 0xe2,
				0x21, 0xbc, 0x33, 0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82,
			]);
			const img = new vscode.LanguageModelDataPart(pngData, "image/png");
			const msg = new vscode.LanguageModelChatMessage(vscode.LanguageModelChatMessageRole.User, [
				new vscode.LanguageModelTextPart("before"),
				img,
				new vscode.LanguageModelTextPart("after"),
			]);
			const { body } = await sendAndCapture([msg]);
			const messages = body.messages as Array<{ role: string; content: unknown }>;
			const userMsg = messages.find((m) => m.role === "user" && Array.isArray(m.content));
			assert.ok(userMsg, "Should have array content");
			const content = userMsg.content as Array<{ type: string; text?: string }>;
			assert.deepStrictEqual(
				content.map((c) => c.type),
				["text", "image_url", "text"]
			);
			assert.strictEqual(expectDefined(content[0]).text, "before");
			assert.strictEqual(expectDefined(content[2]).text, "after");
		});

		test("PDF data part is converted to file content block", async () => {
			const pdfData = new Uint8Array([0x25, 0x50, 0x44, 0x46]); // %PDF magic
			const msg = new vscode.LanguageModelChatMessage(vscode.LanguageModelChatMessageRole.User, [
				new vscode.LanguageModelTextPart("Analyze this PDF."),
				new vscode.LanguageModelDataPart(pdfData, "application/pdf"),
			]);
			const { body } = await sendAndCapture([msg]);
			const messages = body.messages as Array<{ role: string; content: unknown }>;
			const userMsg = messages.find((m) => m.role === "user" && Array.isArray(m.content));
			assert.ok(userMsg, "Should have array content");
			const content = userMsg.content as Array<{ type: string }>;
			const fileBlock = content.find((b) => b.type === "file") as
				| { type: string; file: { file_data: string } }
				| undefined;
			assert.ok(fileBlock, "Should have a file block for PDF");
			assert.ok(
				fileBlock.file.file_data.startsWith("data:application/pdf;base64,"),
				"file_data should contain base64 PDF data URL"
			);
		});

		test("JSON data part is decoded as inline text", async () => {
			const jsonData = new TextEncoder().encode('{"key":"value"}');
			const msg = new vscode.LanguageModelChatMessage(vscode.LanguageModelChatMessageRole.User, [
				new vscode.LanguageModelTextPart("data: "),
				new vscode.LanguageModelDataPart(jsonData, "application/json"),
			]);
			const { body } = await sendAndCapture([msg]);
			const messages = body.messages as Array<{ role: string; content: unknown }>;
			const userMsg = messages.find((m) => m.role === "user");
			assert.ok(userMsg, "Should have user message");
			assert.strictEqual(typeof userMsg.content, "string", "JSON data part should be decoded as inline text");
			assert.ok((userMsg.content as string).includes('{"key":"value"}'), "Decoded JSON should be present in content");
		});

		test("tool call and tool result round-trip is correctly serialized", async () => {
			const toolCall = new vscode.LanguageModelToolCallPart("call_abc", "get_weather", { location: "Paris" });
			const toolResult = new vscode.LanguageModelToolResultPart("call_abc", [
				new vscode.LanguageModelTextPart('{"temp": "22C", "condition": "Sunny"}'),
			]);

			const msgs = [
				vscode.LanguageModelChatMessage.User("What is the weather in Paris?"),
				new vscode.LanguageModelChatMessage(vscode.LanguageModelChatMessageRole.Assistant, [
					new vscode.LanguageModelTextPart("Let me check the weather."),
					toolCall,
				]),
				new vscode.LanguageModelChatMessage(vscode.LanguageModelChatMessageRole.User, [toolResult]),
			];
			const { body } = await sendAndCapture(msgs);
			const messages = body.messages as Array<{
				role: string;
				content?: unknown;
				tool_calls?: Array<{ id: string; type: string; function: { name: string; arguments: string } }>;
				tool_call_id?: string;
			}>;
			assert.ok(Array.isArray(messages), "messages should be an array");

			const assistantMsg = messages.find((m) => m.role === "assistant" && Array.isArray(m.tool_calls));
			assert.ok(assistantMsg, "Should have an assistant message with tool_calls");
			const calls = expectDefined(assistantMsg.tool_calls);
			assert.strictEqual(calls.length, 1, "Should have exactly one tool call");
			const call = expectDefined(calls[0]);
			assert.strictEqual(call.function.name, "get_weather");
			const args = JSON.parse(call.function.arguments);
			assert.strictEqual(args.location, "Paris");

			const toolMsg = messages.find((m) => m.role === "tool");
			assert.ok(toolMsg, "Should have a tool result message");
			assert.strictEqual(toolMsg.tool_call_id, "call_abc", "Tool result should reference the tool call ID");
			assert.ok(String(toolMsg.content).includes("22C"), "Tool result content should contain the weather data");
		});

		test("mixed text + tool calls in one assistant message are preserved", async () => {
			const toolCall = new vscode.LanguageModelToolCallPart("call_1", "search", { q: "hello" });
			const msgs = [
				vscode.LanguageModelChatMessage.User("Search for hello"),
				new vscode.LanguageModelChatMessage(vscode.LanguageModelChatMessageRole.Assistant, [
					new vscode.LanguageModelTextPart("I'll search for that."),
					toolCall,
				]),
				new vscode.LanguageModelChatMessage(vscode.LanguageModelChatMessageRole.User, [
					new vscode.LanguageModelToolResultPart("call_1", [new vscode.LanguageModelTextPart("found 5 results")]),
				]),
				vscode.LanguageModelChatMessage.User("Thanks, now summarize."),
			];
			const { body } = await sendAndCapture(msgs);
			const messages = body.messages as Array<{
				role: string;
				content?: unknown;
				tool_calls?: Array<{ function: { name: string } }>;
			}>;

			const assistantWithTool = messages.find((m) => m.role === "assistant" && Array.isArray(m.tool_calls));
			assert.ok(assistantWithTool, "Should have assistant message with tool_calls");
			assert.ok(String(assistantWithTool.content).includes("search"), "Assistant message should contain text content");
			assert.strictEqual(expectDefined(assistantWithTool.tool_calls?.[0]).function.name, "search");
		});

		test("tool definitions arrive correctly in request body", async () => {
			const { body } = await sendAndCapture([vscode.LanguageModelChatMessage.User("weather?")], {
				tools: [
					{
						name: "get_weather",
						description: "Get weather for a location",
						inputSchema: {
							type: "object",
							properties: {
								location: { type: "string", description: "City name" },
								unit: { type: "string", enum: ["celsius", "fahrenheit"] },
							},
							required: ["location"],
						},
					},
				],
			});
			const tools = body.tools as Array<{
				type: string;
				function: { name: string; description: string; parameters: Record<string, unknown> };
			}>;
			assert.ok(Array.isArray(tools), "tools should be an array");
			assert.strictEqual(tools.length, 1, "Should have exactly 1 tool");
			const tool = expectDefined(tools[0]);
			assert.strictEqual(tool.type, "function");
			assert.strictEqual(tool.function.name, "get_weather");
			assert.strictEqual(tool.function.description, "Get weather for a location");
			const params = tool.function.parameters;
			assert.strictEqual(params.type, "object");
			const props = params.properties as Record<string, Record<string, unknown>>;
			assert.ok(props.location, "Should have location property");
			assert.ok(props.unit, "Should have unit property");
			assert.deepStrictEqual(props.unit.enum, ["celsius", "fahrenheit"]);
			assert.strictEqual(body.tool_choice, "auto");
		});

		test("multiple tools are all included in the request", async () => {
			const { body } = await sendAndCapture([vscode.LanguageModelChatMessage.User("time?")], {
				tools: [
					{
						name: "get_weather",
						description: "Get weather",
						inputSchema: { type: "object", properties: { loc: { type: "string" } } },
					},
					{
						name: "get_time",
						description: "Get time",
						inputSchema: { type: "object", properties: { tz: { type: "string" } } },
					},
				],
			});
			const tools = body.tools as Array<{ function: { name: string } }>;
			assert.deepStrictEqual(
				tools.map((t) => t.function.name),
				["get_weather", "get_time"]
			);
		});
	});

	// ─── Response Contract ───────────────────────────────────────────────

	suite("response contract", () => {
		test("plain text reaches the caller via response.stream", async () => {
			server.setScenario("text-only");
			const { parts } = await sendAndCapture([vscode.LanguageModelChatMessage.User("hi")]);
			const text = extractText(parts);
			assert.ok(text.includes("Hello from capture server"), `Expected captured text, got: "${text}"`);
		});

		test("structured delta.content arrays produce text", async () => {
			server.setScenario("structured-content");
			const { parts } = await sendAndCapture([vscode.LanguageModelChatMessage.User("hi")]);
			const text = extractText(parts);
			assert.ok(text.includes("structured text"), `Expected structured text, got: "${text}"`);
		});

		test("reasoning content produces text response", async () => {
			server.setScenario("reasoning");
			const { parts } = await sendAndCapture([vscode.LanguageModelChatMessage.User("hi")]);
			const text = extractText(parts);
			assert.ok(text.includes("The answer is 42"), `Expected answer text, got: "${text}"`);
		});

		test("reasoning content emits ThinkingPart", async function () {
			if (!getThinkingPartClass()) {
				console.log("Skipping: host does not expose LanguageModelThinkingPart");
				this.skip();
			}
			server.setScenario("reasoning");
			const { parts } = await sendAndCapture([vscode.LanguageModelChatMessage.User("hi")]);
			const thinkingParts = extractThinkingParts(parts);
			assert.ok(thinkingParts.length > 0, "Expected at least one ThinkingPart from reasoning_content");
			const thinkingText = thinkingParts.map((p) => p.value ?? "").join("");
			assert.ok(thinkingText.length > 0, "ThinkingPart should have non-empty text");
		});

		test("usage-only final chunk does not break streaming", async () => {
			server.setScenario("usage-only-final");
			const { parts } = await sendAndCapture([vscode.LanguageModelChatMessage.User("hi")]);
			const text = extractText(parts);
			assert.ok(text.includes("Response with usage"), `Expected response text, got: "${text}"`);
		});

		test("single-frame tool call arrives correctly", async () => {
			server.setScenario("tool-call-single");
			const { parts } = await sendAndCapture([vscode.LanguageModelChatMessage.User("weather in Paris")]);
			const toolCalls = extractToolCalls(parts);
			assert.strictEqual(toolCalls.length, 1, `Expected 1 tool call, got ${toolCalls.length}`);
			const call = expectDefined(toolCalls[0]);
			assert.strictEqual(call.name, "get_weather");
			const input = call.input as Record<string, unknown>;
			assert.strictEqual(input.location, "Paris");
		});

		test("chunked tool call is reassembled across SSE frames", async () => {
			server.setScenario("tool-call-chunked");
			const { parts } = await sendAndCapture([vscode.LanguageModelChatMessage.User("weather in Paris")]);
			const toolCalls = extractToolCalls(parts);
			assert.strictEqual(toolCalls.length, 1, `Expected 1 tool call, got ${toolCalls.length}`);
			const call = expectDefined(toolCalls[0]);
			assert.strictEqual(call.name, "get_weather");
			const input = call.input as Record<string, unknown>;
			assert.strictEqual(input.location, "Paris");
		});

		test("cancellation stops the stream", async function () {
			this.timeout(15000);
			server.setScenario("slow-stream");

			const cts = new vscode.CancellationTokenSource();
			const response = await model.sendRequest([vscode.LanguageModelChatMessage.User("hi")], {}, cts.token);

			const parts: unknown[] = [];
			try {
				for await (const part of response.stream) {
					parts.push(part);
					if (parts.length >= 2) {
						cts.cancel();
					}
				}
			} catch {
				// Cancellation may surface as a thrown error; the part count below is what proves the stream actually
				// stopped early.
			}

			assert.ok(
				parts.length < SLOW_STREAM_CHUNK_COUNT / 2,
				`Cancellation should stop the stream early: collected ${parts.length} of ${SLOW_STREAM_CHUNK_COUNT} chunks`
			);
		});

		test("HTTP error statuses reject with their own classification through the host", async () => {
			// The extension-host boundary flattens a thrown error to name, message, and code, so those three ARE the
			// classification a vscode.lm consumer sees; the fixture's error bodies make every message deterministic.
			const cases: ReadonlyArray<{ scenario: string; name: string; code: unknown; message: string; reason: string }> = [
				{
					scenario: "error-400",
					name: "RequestError",
					code: undefined,
					message:
						"The server rejected this request as invalid.\n\nDetails: LiteLLM 400: Bad request: unknown parameter",
					reason:
						"a 400 is a generic HTTP refusal: the invalid_request headline plus the status-bearing detail, unwrapped",
				},
				{
					scenario: "error-401",
					name: "LanguageModelError",
					code: "NoPermissions",
					message:
						'Authentication failed: Your LiteLLM server requires an API key. Please run the "Manage LiteLLM Provider" command to configure your API key.',
					reason:
						"a 401 is an authentication failure, never re-wrapped as a network or generic HTTP error, and crosses the host as LanguageModelError.NoPermissions",
				},
			];
			for (const { scenario, name, code, message, reason } of cases) {
				server.setScenario(scenario);
				await assert.rejects(
					sendAndCapture([vscode.LanguageModelChatMessage.User("hi")]),
					(e: unknown) => {
						assert.ok(e instanceof Error, `${scenario}: rejected with a non-Error: ${String(e)}`);
						assert.deepStrictEqual(
							{ name: e.name, code: (e as { code?: unknown }).code, message: e.message },
							{ name, code, message },
							`${scenario}: ${reason}`
						);
						return true;
					},
					`${scenario}: sendRequest must reject`
				);
			}
		});

		test("structured thinking object produces answer text", async () => {
			server.setScenario("thinking-structured");
			const { parts } = await sendAndCapture([vscode.LanguageModelChatMessage.User("hi")]);
			const text = extractText(parts);
			assert.ok(text.includes("Here is my answer"), `Expected answer text, got: "${text}"`);
		});

		test("structured thinking object emits ThinkingPart", async function () {
			if (!getThinkingPartClass()) {
				console.log("Skipping: host does not expose LanguageModelThinkingPart");
				this.skip();
			}
			server.setScenario("thinking-structured");
			const { parts } = await sendAndCapture([vscode.LanguageModelChatMessage.User("hi")]);
			const thinkingParts = extractThinkingParts(parts);
			assert.ok(thinkingParts.length > 0, "Expected at least one ThinkingPart from structured thinking");
			const thinkingText = thinkingParts.map((p) => p.value ?? "").join("");
			assert.ok(
				thinkingText.includes("step by step"),
				`ThinkingPart should contain thinking text, got: "${thinkingText}"`
			);
		});

		test("text followed by tool call in same response", async () => {
			server.setScenario("text-then-tool");
			const { parts } = await sendAndCapture([vscode.LanguageModelChatMessage.User("check weather")]);
			const text = extractText(parts);
			assert.ok(text.includes("check that for you"), `Expected preamble text, got: "${text}"`);
			const toolCalls = extractToolCalls(parts);
			assert.strictEqual(toolCalls.length, 1, `Expected 1 tool call, got ${toolCalls.length}`);
			const call = expectDefined(toolCalls[0]);
			assert.strictEqual(call.name, "get_weather");
			const input = call.input as Record<string, unknown>;
			assert.strictEqual(input.location, "London");
		});

		test("multiple parallel tool calls are all emitted", async () => {
			server.setScenario("parallel-tool-calls");
			const { parts } = await sendAndCapture([vscode.LanguageModelChatMessage.User("weather comparison")]);
			const toolCalls = extractToolCalls(parts);
			assert.strictEqual(toolCalls.length, 2, `Expected 2 parallel tool calls, got ${toolCalls.length}`);
			const names = toolCalls.map((tc) => tc.name);
			assert.ok(
				names.every((n) => n === "get_weather"),
				"All tool calls should be get_weather"
			);
			const locations = toolCalls.map((tc) => (tc.input as Record<string, unknown>).location);
			assert.ok(locations.includes("Paris"), "Should have Paris tool call");
			assert.ok(locations.includes("Tokyo"), "Should have Tokyo tool call");
		});

		test("usage trailer with cache tokens does not break streaming", async () => {
			server.setScenario("usage-with-cache-tokens");
			const { parts } = await sendAndCapture([vscode.LanguageModelChatMessage.User("hi")]);
			const text = extractText(parts);
			assert.ok(text.includes("Cached response"), `Expected cached response text, got: "${text}"`);
		});

		test("reasoning field (DeepSeek format) produces text response", async () => {
			server.setScenario("reasoning-field");
			const { parts } = await sendAndCapture([vscode.LanguageModelChatMessage.User("hi")]);
			const text = extractText(parts);
			assert.ok(text.includes("The result is 7"), `Expected result text, got: "${text}"`);
		});
	});
});

// ── Multi-Group Tests (capture) ──────────────────────────────────────────────

suite("Host-Fidelity Tests (multi-group)", () => {
	if (IS_LIVE) {
		test("SKIPPED: running in live mode, multi-group capture tests disabled", () => {});
		return;
	}

	// Per-group-unique model IDs: the host exposes no group identity on the model object, so a unique ID is the only
	// handle that attributes a model (and its chat traffic) to the group serving it.
	const modelIdA = uniqueName("openai/hf-multi-a");
	const modelIdB = uniqueName("openai/hf-multi-b");
	const labelA = uniqueName("hf-multi-a");
	const labelB = uniqueName("hf-multi-b");
	const inUniverse = (candidate: vscode.LanguageModelChat) => candidate.id === modelIdA || candidate.id === modelIdB;

	let serverA: CaptureServer;
	let serverB: CaptureServer;
	let baseUrlA: string;
	let modelA: vscode.LanguageModelChat;
	let modelB: vscode.LanguageModelChat;

	suiteSetup(async function () {
		this.timeout(90000);

		serverA = createCaptureServer({ modelId: modelIdA });
		serverB = createCaptureServer({ modelId: modelIdB });
		await serverA.start();
		await serverB.start();
		baseUrlA = `http://localhost:${serverA.port}`;

		await ensureActivated();
		await catalogOff();
		await addGroup({ name: labelA, baseUrl: baseUrlA, apiKey: "key-a" });
		await addGroup({ name: labelB, baseUrl: `http://localhost:${serverB.port}`, apiKey: "key-b" });
		await waitForGroupStatus(labelA, (status) => status.state === "ok", 20000);
		await waitForGroupStatus(labelB, (status) => status.state === "ok", 20000);
		const models = await waitForModels(
			scopedExact(inUniverse, [modelIdA, modelIdB]),
			20000,
			`both groups' models (${modelIdA}, ${modelIdB})`
		);
		modelA = expectDefined(models.find((candidate) => candidate.id === modelIdA));
		modelB = expectDefined(models.find((candidate) => candidate.id === modelIdB));
	});

	suiteTeardown(async () => {
		if (serverA) {
			await serverA.close();
		}
		if (serverB) {
			await serverB.close();
		}
	});

	suite("request routing", () => {
		test("a group model's request reaches its own server carrying the raw model ID", async function () {
			this.timeout(15000);
			serverA.setScenario("text-only");

			const response = await modelA.sendRequest(
				[vscode.LanguageModelChatMessage.User("hi")],
				{},
				new vscode.CancellationTokenSource().token
			);
			const parts = await collectStream(response);
			assert.ok(extractText(parts).length > 0, "Should get response from server A");

			const body = serverA.getLastRequest();
			assert.ok(body, "Server A should have received the request");
			assert.strictEqual(body.model, modelIdA, "the wire carries the raw model ID as served");
			assert.strictEqual(serverB.getLastRequest(), null, "the other group's server must see no chat traffic");
		});
	});

	suite("model matchers apply to group models", () => {
		test("a pre-migration URL-scoped key is inert; the exact matcher applies", async function () {
			this.timeout(15000);
			serverA.setScenario("text-only");

			const config = vscode.workspace.getConfiguration("litellm-vscode-chat");
			const original = config.inspect<Record<string, Record<string, unknown>>>("models.parameters")?.globalValue;

			await config.update(
				"models.parameters",
				{
					[modelIdA]: { temperature: 0.5 },
					[`${baseUrlA}/${modelIdA}`]: { temperature: 0.2 },
				},
				vscode.ConfigurationTarget.Global
			);

			try {
				const response = await modelA.sendRequest(
					[vscode.LanguageModelChatMessage.User("hi")],
					{},
					new vscode.CancellationTokenSource().token
				);
				await collectStream(response);

				const body = serverA.getLastRequest() ?? {};
				assert.strictEqual(
					body.temperature,
					0.5,
					`server scoping is gone from the global record; got ${body.temperature}`
				);
			} finally {
				await config.update("models.parameters", original, vscode.ConfigurationTarget.Global);
			}
		});

		test("a glob matcher applies where an exact non-ID key does not", async function () {
			this.timeout(15000);
			serverB.setScenario("text-only");

			const config = vscode.workspace.getConfiguration("litellm-vscode-chat");
			const original = config.inspect<Record<string, Record<string, unknown>>>("models.parameters")?.globalValue;

			await config.update(
				"models.parameters",
				{
					// The prefix of the ID without the star is exact and no longer matches; the glob form does.
					[modelIdB.slice(0, 10)]: { temperature: 0.2 },
					[`${modelIdB.slice(0, 10)}*`]: { temperature: 0.5 },
				},
				vscode.ConfigurationTarget.Global
			);

			try {
				const response = await modelB.sendRequest(
					[vscode.LanguageModelChatMessage.User("hi")],
					{},
					new vscode.CancellationTokenSource().token
				);
				await collectStream(response);

				const body = serverB.getLastRequest() ?? {};
				assert.strictEqual(
					body.temperature,
					0.5,
					`the trailing-star glob should match where the bare prefix cannot, got ${body.temperature}`
				);
			} finally {
				await config.update("models.parameters", original, vscode.ConfigurationTarget.Global);
			}
		});
	});

	suite("partial failure", () => {
		// Deliberately the suite's last test: groups cannot be removed, so the dead group stays dead for the rest of
		// the host's life.
		test("a dead group's status goes error while the healthy group keeps serving", async function () {
			this.timeout(60000);

			const config = vscode.workspace.getConfiguration(CONFIG_SECTION);
			const originalTtl = config.inspect("discovery.cacheTtl")?.globalValue;
			await serverB.close();
			// The discovery cache would keep answering for the dead group for its whole TTL; zeroing it makes every
			// poll a real fetch.
			await config.update("discovery.cacheTtl", 0, vscode.ConfigurationTarget.Global);
			try {
				const failed = await waitForGroupStatus(labelB, (status) => status.state === "error", 30000);
				assert.ok(failed.state === "error", "narrowed by the wait");
				assert.strictEqual(statusClassification(failed)?.kind, "connection", "a dead port classifies as connection");
				// A FRESH healthy refresh, not the setup-time status: the healthy group's ok must postdate the dead
				// group's observed failure.
				const failedAt = Date.parse(failed.lastChecked);
				await waitForGroupStatus(
					labelA,
					(status) => status.state === "ok" && Date.parse(status.lastChecked) >= failedAt,
					20000
				);

				// Both serving contracts as an exact multiset: the healthy group's model stays served, and the dead
				// group's last known model is served flagged stale instead of vanishing.
				const models = await waitForModels(
					scopedExact(inUniverse, [modelIdA, modelIdB]),
					20000,
					`the healthy ${modelIdA} and the stale ${modelIdB} to stay served`
				);
				const healthy = expectDefined(models.find((candidate) => candidate.id === modelIdA));
				serverA.setScenario("text-only");
				const response = await healthy.sendRequest(
					[vscode.LanguageModelChatMessage.User("hi")],
					{},
					new vscode.CancellationTokenSource().token
				);
				const text = extractText(await collectStream(response));
				assert.ok(text.includes("Hello from capture server"), `expected the captured reply, got: "${text}"`);
			} finally {
				await config.update("discovery.cacheTtl", originalTtl, vscode.ConfigurationTarget.Global);
			}
		});
	});
});

// ── Declared Models (capture) ────────────────────────────────────────────────

suite("Host-Fidelity Tests (declared models)", () => {
	if (IS_LIVE) {
		test("SKIPPED: running in live mode, capture tests disabled", () => {});
		return;
	}

	/** Named only by the entry's discovery.declared list; the capture server never lists it. */
	const declaredId = uniqueName("hf-declared-probe");
	/** The capture server's own (listed) model. */
	const discoveredId = uniqueName("openai/hf-declared-listed");
	const label = uniqueName("hf-declared");

	let server: CaptureServer;
	let declaredModel: vscode.LanguageModelChat;
	let entryInfos: vscode.LanguageModelChatInformation[] = [];

	// writeServerEntry edits the real machine-scoped servers setting; the helper's hooks restore it even when a test
	// dies between the write and the teardown.
	restoreServersSettingAfterRun();

	suiteSetup(async function () {
		this.timeout(90000);

		server = createCaptureServer({ modelId: discoveredId });
		await server.start();

		await ensureActivated();
		await catalogOff();
		// discovery.declared lists a model discovery cannot list plus the DISCOVERED model (whose declaration must stay
		// inert), and the entry's capability record patches the declared one.
		await writeServerEntry({
			label,
			baseUrl: `http://localhost:${server.port}`,
			discovery: { declared: [declaredId, discoveredId] },
			models: {
				capabilities: {
					[declaredId]: {
						max_input_tokens: 150000,
						max_output_tokens: 8192,
						supports_vision: true,
					},
				},
			},
		});
		await waitForGroupStatus(label, (status) => status.state === "ok", 20000);
		entryInfos = await refreshEntryModels(label);

		const models = await waitForModels(
			scopedExact(
				(candidate) => candidate.id === declaredId || candidate.id === discoveredId,
				[declaredId, discoveredId]
			),
			20000,
			`the discovered and declared models (${discoveredId}, ${declaredId})`
		);
		declaredModel = expectDefined(
			models.find((m) => m.id === declaredId),
			"host returned no declared model"
		);
	});

	suiteTeardown(async () => {
		if (server) {
			await server.close();
		}
	});

	test("a declared unlisted ID registers; a declared discovered ID stays inert", () => {
		assert.deepStrictEqual(
			entryInfos.map((info) => info.id).sort(),
			[declaredId, discoveredId].sort(),
			"exactly the discovered model plus the declared one, no duplicates"
		);
	});

	test("the declared model registers with its declared capabilities", () => {
		const info = expectDefined(
			entryInfos.find((candidate) => candidate.id === declaredId),
			`${declaredId} in refreshEntryModels`
		);
		assert.strictEqual(info.maxInputTokens, 150000, "the declared max_input_tokens drives registration");
		assert.strictEqual(info.maxOutputTokens, 8192, "the declared max_output_tokens drives registration");
		assert.strictEqual(info.capabilities?.imageInput, true, "the declared supports_vision registers as imageInput");
	});

	test("chat through the declared model reaches the wire with the declared output limit", async () => {
		server.setScenario("text-only");
		const response = await declaredModel.sendRequest(
			[vscode.LanguageModelChatMessage.User("hi")],
			{},
			new vscode.CancellationTokenSource().token
		);
		const text = extractText(await collectStream(response));
		assert.ok(text.includes("Hello from capture server"), `expected the captured reply, got: "${text}"`);
		const body = server.getLastRequest() ?? {};
		assert.strictEqual(body.model, declaredId, "the declared raw ID routes to the wire");
		assert.strictEqual(body.max_tokens, 8192, "a user-declared output limit passes uncapped, not min(4096, ...)");
	});
});

suite("Host-Fidelity Tests (API type)", () => {
	if (IS_LIVE) {
		test("SKIPPED: running in live mode, capture tests disabled", () => {});
		return;
	}

	/** The capture server's listed model; the entry's capability record routes it to the Responses API. */
	const modelId = uniqueName("openai/hf-api-type");
	const label = uniqueName("hf-api-type");

	let server: CaptureServer;
	let model: vscode.LanguageModelChat;
	let entryInfos: vscode.LanguageModelChatInformation[] = [];

	restoreServersSettingAfterRun();

	suiteSetup(async function () {
		this.timeout(90000);

		server = createCaptureServer({ modelId });
		await server.start();

		await ensureActivated();
		await catalogOff();
		await writeServerEntry({
			label,
			baseUrl: `http://localhost:${server.port}`,
			models: { capabilities: { [modelId]: { endpoint: "responses" } } },
		});
		await waitForGroupStatus(label, (status) => status.state === "ok", 20000);
		entryInfos = await refreshEntryModels(label);
		const models = await waitForModels(
			scopedExact((candidate) => candidate.id === modelId, [modelId]),
			20000,
			`the Responses-routed model ${modelId}`
		);
		model = expectDefined(
			models.find((candidate) => candidate.id === modelId),
			"host returned no Responses-routed model"
		);
	});

	suiteTeardown(async () => {
		if (server) {
			await server.close();
		}
	});

	/**
	 * The urls the model's requests take, read off the request log. The capture server answers no Responses route, so
	 * the probe's failure is the expected end of the request; its url was logged on the way out.
	 */
	async function servedRouteUrls(): Promise<string[]> {
		const before = (await sessionLogLines()).length;
		try {
			const response = await model.sendRequest(
				[vscode.LanguageModelChatMessage.User("route probe")],
				{},
				new vscode.CancellationTokenSource().token
			);
			await collectStream(response);
		} catch {
			// The 404 is the capture server's; the route is what this probe reads.
		}
		return requestUrlsAfter(await sessionLogLines(), before);
	}

	test("a Responses-routed model carries no apiType key on any host; whether the host exposes the enum is recorded", async function () {
		this.timeout(30000);
		// Both readings are valid outcomes; the line is the instrument's record of what this host exposed. Exposure
		// alone never licenses a declaration: the host throws on a declared apiType unless the extension holds the
		// languageModelCapabilities proposal, which a Marketplace install never does.
		console.log(`LanguageModelChatApiType probe: ${JSON.stringify(probeApiType(vscode))}`);
		// An absent apiType means nothing on a chat-routed model, so the served route is read back first.
		const urls = await servedRouteUrls();
		assert.ok(
			urls.length > 0 && urls.every((url) => url.endsWith("/v1/responses")),
			`the entry's capability record must route the model to the Responses API, got ${JSON.stringify(urls)}`
		);
		const info = expectDefined(
			entryInfos.find((candidate) => candidate.id === modelId),
			`${modelId} in refreshEntryModels`
		);
		assert.ok(
			!Object.hasOwn(info.capabilities, "apiType"),
			"the extension's own declaration must carry no apiType key: a declared one makes the host drop the group's models"
		);
		// The consumer-side `capabilities` object is newer than the pinned typings, so both reads go through Reflect.
		const capabilities: unknown = Reflect.get(model, "capabilities");
		const declared: unknown =
			typeof capabilities === "object" && capabilities !== null ? Reflect.get(capabilities, "apiType") : undefined;
		assert.strictEqual(declared, undefined, "nothing reaches other extensions as an API type");
	});
});

// ── Live-Mode Tests (real LiteLLM server via host API) ───────────────────────

suite("Host-Fidelity Tests (live)", () => {
	if (!IS_LIVE) {
		test("SKIPPED: set LITELLM_REAL_LIVE=1 to run live host-fidelity tests", () => {
			console.log(
				"Set LITELLM_REAL_LIVE=1 with LITELLM_REAL_BASE_URL, LITELLM_REAL_API_KEY, and optionally LITELLM_REAL_MODEL to run live host-fidelity tests."
			);
		});
		return;
	}

	restoreServersSettingAfterRun();

	let model: vscode.LanguageModelChat;
	let allModels: vscode.LanguageModelChat[];

	suiteSetup(async function () {
		this.timeout(REAL_TIMEOUT || 60000);

		assert.ok(
			REAL_BASE_URL,
			"LITELLM_REAL_LIVE=1 requires LITELLM_REAL_BASE_URL; set it to the live server's base URL or unset LITELLM_REAL_LIVE"
		);

		await ensureActivated();
		await catalogOff();
		// The live label's host runs the capture suites as skip stubs, so this entry's group must be the only litellm
		// group the host resolves; a leftover group in a recycled user-data directory would be indistinguishable from
		// it.
		assert.strictEqual(
			(await vscode.lm.selectChatModels({ vendor: "litellm" })).length,
			0,
			"the live host already serves litellm models (leftover groups from a recycled user-data directory)"
		);
		const liveLabel = uniqueName("litellm-live");
		await writeServerEntry(
			{ label: liveLabel, baseUrl: REAL_BASE_URL, ...(REAL_API_KEY ? { auth: { apiKey: REAL_API_KEY } } : {}) },
			30000
		);
		// Set equality after dedupe, not containment: wildcard servers list duplicate IDs, and containment alone could
		// pass on a stale superset mid-propagation.
		const expectedIds = new Set((await refreshEntryModels(liveLabel)).map((info) => info.id));
		assert.ok(expectedIds.size > 0, "Expected at least one litellm model from the real server");
		allModels = await waitForModels(
			(models) => {
				const actual = new Set(models.map((m) => m.id));
				return actual.size === expectedIds.size && [...expectedIds].every((id) => actual.has(id));
			},
			15000,
			"host to expose models from the real server"
		);

		if (REAL_MODEL_ID) {
			const match = allModels.find((m) => m.id === REAL_MODEL_ID || m.name === REAL_MODEL_ID);
			assert.ok(match, `Model "${REAL_MODEL_ID}" not found. Available: ${allModels.map((m) => m.id).join(", ")}`);
			model = match;
		} else {
			// Prefer a model that supports tool calling to avoid skipping tool tests
			const toolCapable = allModels.find(
				(m) =>
					(m as unknown as Record<string, unknown>).capabilities &&
					((m as unknown as Record<string, unknown>).capabilities as Record<string, unknown>).toolCalling === true
			);
			model = expectDefined(toolCapable ?? allModels[0], "server returned no models");
		}
		console.log(`Using model: ${model.id} (${model.name})`);
	});

	// ─── Model Discovery ─────────────────────────────────────────────────

	suite("model discovery", () => {
		test("multiple selectChatModels calls return consistent results", async () => {
			const models1 = await vscode.lm.selectChatModels({ vendor: "litellm" });
			const models2 = await vscode.lm.selectChatModels({ vendor: "litellm" });
			const ids1 = models1.map((m) => m.id).sort();
			const ids2 = models2.map((m) => m.id).sort();
			assert.deepStrictEqual(ids1, ids2, "Consecutive calls should return the same model IDs");
		});

		test("countTokens returns positive for text", async () => {
			const count = await model.countTokens("Hello world");
			assert.ok(count > 0, `Token count should be positive, got ${count}`);
		});

		test("longer text yields higher token count", async () => {
			const shortCount = await model.countTokens("hi");
			const longCount = await model.countTokens("This is a much longer string that should yield more tokens");
			assert.ok(
				longCount > shortCount,
				`Longer text (${longCount}) should have more tokens than short (${shortCount})`
			);
		});
	});

	// ─── Raw HTTP Endpoints ──────────────────────────────────────────────

	suite("raw HTTP endpoints", () => {
		const headers: Record<string, string> = {};
		if (REAL_API_KEY) {
			headers.Authorization = `Bearer ${REAL_API_KEY}`;
			headers["X-API-Key"] = REAL_API_KEY;
		}

		test("/v1/model/info returns data", async () => {
			const resp = await fetch(`${REAL_BASE_URL}/v1/model/info`, { headers });
			assert.ok(resp.ok, `/v1/model/info returned ${resp.status} ${resp.statusText}`);
			const body = (await resp.json()) as { data?: unknown[] };
			assert.ok(Array.isArray(body.data), "/v1/model/info should return a data array");
			assert.ok(body.data.length > 0, "/v1/model/info data should be non-empty");
		});

		test("/v1/models returns data", async () => {
			const resp = await fetch(`${REAL_BASE_URL}/v1/models`, { headers });
			assert.ok(resp.ok, `/v1/models returned ${resp.status} ${resp.statusText}`);
			const body = (await resp.json()) as { data?: unknown[] };
			assert.ok(Array.isArray(body.data), "/v1/models should return a data array");
			assert.ok(body.data.length > 0, "/v1/models data should be non-empty");
		});

		test("/v1/chat/completions endpoint is reachable", async function () {
			this.timeout(REAL_TIMEOUT || 30000);
			const resp = await fetch(`${REAL_BASE_URL}/v1/chat/completions`, {
				method: "POST",
				headers: { ...headers, "Content-Type": "application/json" },
				body: JSON.stringify({
					model: REAL_MODEL_ID || model.id,
					messages: [{ role: "user", content: "Say hi" }],
					stream: true,
					max_tokens: 10,
				}),
			});
			assert.ok(resp.status < 500, `/v1/chat/completions returned server error ${resp.status}`);
		});
	});

	// ─── Streaming Chat ──────────────────────────────────────────────────

	suite("streaming chat via host API", () => {
		test("simple chat returns non-empty text", async function () {
			this.timeout(REAL_TIMEOUT || 30000);

			const response = await model.sendRequest(
				[vscode.LanguageModelChatMessage.User('Reply with exactly: "hello world"')],
				{},
				new vscode.CancellationTokenSource().token
			);
			const parts = await collectStream(response);
			const text = extractText(parts);
			assert.ok(text.length > 0, "Expected non-empty response text");
			console.log(`Response (${text.length} chars): ${text.slice(0, 200)}`);
		});

		test("multi-turn conversation works", async function () {
			this.timeout(REAL_TIMEOUT || 30000);

			const response = await model.sendRequest(
				[
					vscode.LanguageModelChatMessage.User("Remember the number 42."),
					vscode.LanguageModelChatMessage.Assistant("Got it, I'll remember 42."),
					vscode.LanguageModelChatMessage.User("What number did I ask you to remember?"),
				],
				{},
				new vscode.CancellationTokenSource().token
			);
			const parts = await collectStream(response);
			const text = extractText(parts);
			assert.ok(text.length > 0, "Expected non-empty response");
			console.log(`Response: ${text.slice(0, 200)}`);
		});

		test("longer response produces substantial text", async function () {
			this.timeout(REAL_TIMEOUT || 60000);

			const response = await model.sendRequest(
				[vscode.LanguageModelChatMessage.User("Write a short paragraph (3-4 sentences) about the color blue.")],
				{},
				new vscode.CancellationTokenSource().token
			);
			const parts = await collectStream(response);
			const fullText = extractText(parts);
			assert.ok(fullText.length > 50, `Should receive substantial text, got ${fullText.length} chars`);
		});

		test("request with VS Code internal modelOptions keys succeeds", async function () {
			this.timeout(REAL_TIMEOUT || 30000);

			const response = await model.sendRequest(
				[vscode.LanguageModelChatMessage.User("Say OK.")],
				{
					modelOptions: {
						_capturingTokenCorrelationId: "test-correlation-id-12345", // gitleaks:allow
						_internalSessionData: { sessionId: "abc" },
						temperature: 0.5,
					},
				},
				new vscode.CancellationTokenSource().token
			);
			const parts = await collectStream(response);
			const text = extractText(parts);
			assert.ok(text.length > 0, "Should receive a response despite internal keys in modelOptions");
			console.log(`Response with internal keys filtered: "${text.trim().slice(0, 100)}"`);
		});

		test("cancellation terminates stream", async function () {
			this.timeout(REAL_TIMEOUT || 30000);

			const cancelDelayMs = 2000;
			const cts = new vscode.CancellationTokenSource();
			let cancelledAt = 0;
			setTimeout(() => {
				cancelledAt = Date.now();
				cts.cancel();
			}, cancelDelayMs);

			let parts = 0;
			let threw = false;
			let endedAt = 0;
			let timedOut = false;

			// VS Code's stream iterator may not terminate on cancellation, so race the whole operation against a
			// timeout.
			await Promise.race([
				(async () => {
					try {
						const response = await model.sendRequest(
							[vscode.LanguageModelChatMessage.User("Write a very long essay about the history of computing.")],
							{},
							cts.token
						);
						for await (const _ of response.stream) {
							parts++;
						}
					} catch {
						threw = true;
					}
					endedAt = Date.now();
				})(),
				new Promise<void>((resolve) =>
					setTimeout(() => {
						timedOut = true;
						resolve();
					}, 15000)
				),
			]);

			console.log(`Cancellation test: ${parts} parts, threw=${threw}, timedOut=${timedOut}`);
			if (timedOut) {
				assert.fail(`Cancellation did not terminate the stream: still streaming 15s in (${parts} parts)`);
			}
			if (cancelledAt === 0 || endedAt < cancelledAt) {
				if (threw) {
					assert.fail(`Request failed before cancellation fired (${parts} parts); cancellation was never exercised`);
				}
				console.log("Skipping: stream completed before cancellation fired, so cancellation was never exercised");
				this.skip();
			}
			const msAfterCancel = endedAt - cancelledAt;
			assert.ok(
				msAfterCancel < 5000,
				`Stream continued ${msAfterCancel}ms after cancellation; it likely ran to completion instead of stopping`
			);
		});
	});

	// ─── Tool Calling ────────────────────────────────────────────────────

	suite("tool calling via host API", () => {
		const weatherTool: vscode.LanguageModelChatTool = {
			name: "get_weather",
			description: "Get the current weather in a given location",
			inputSchema: {
				type: "object",
				properties: {
					location: { type: "string", description: "The city name" },
				},
				required: ["location"],
			},
		};

		test("model responds when given tools (tool call or text)", async function () {
			this.timeout(REAL_TIMEOUT || 30000);

			const response = await model.sendRequest(
				[vscode.LanguageModelChatMessage.User("What is the weather in San Francisco?")],
				{ tools: [weatherTool] },
				new vscode.CancellationTokenSource().token
			);
			const parts = await collectStream(response);
			const toolCalls = extractToolCalls(parts);
			const text = extractText(parts);

			// In auto mode the model may call the tool or answer directly; both are valid.
			assert.ok(toolCalls.length > 0 || text.length > 0, "Should receive either a tool call or text response");
			if (toolCalls.length > 0) {
				const call = expectDefined(toolCalls[0]);
				assert.strictEqual(call.name, "get_weather", "Tool call should be for get_weather");
				assert.ok(call.callId, "Tool call should have an ID");
				assert.ok(typeof call.input === "object", "Tool call should have input object");
				console.log(`Tool call: ${call.name}(${JSON.stringify(call.input)})`);
			} else {
				console.log(`Model answered directly: "${text.slice(0, 100)}"`);
			}
		});

		test("multiple tools available: model responds", async function () {
			this.timeout(REAL_TIMEOUT || 30000);

			const response = await model.sendRequest(
				[vscode.LanguageModelChatMessage.User("What time is it in Tokyo?")],
				{
					tools: [
						weatherTool,
						{
							name: "get_time",
							description: "Get the current time in a timezone",
							inputSchema: {
								type: "object",
								properties: { timezone: { type: "string" } },
								required: ["timezone"],
							},
						},
					],
				},
				new vscode.CancellationTokenSource().token
			);
			const parts = await collectStream(response);
			assert.ok(parts.length > 0, "Should receive response with multiple tools available");
			const toolCalls = extractToolCalls(parts);
			if (toolCalls.length > 0) {
				console.log(`Chose tool: ${expectDefined(toolCalls[0]).name}`);
			}
		});
	});
});
