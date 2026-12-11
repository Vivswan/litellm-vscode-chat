import type { FunctionTool, ToolChoiceFunction, ToolChoiceOptions } from "openai/resources/responses/responses";
import * as vscode from "vscode";
import { isRecord, isUnsafeRecordKey } from "../util/json";
import type { OpenAIFunctionToolDef } from "./wire";

function isIntegerLikePropertyName(propertyName: string | undefined): boolean {
	if (!propertyName) {
		return false;
	}
	const lowered = propertyName.toLowerCase();
	const integerMarkers = [
		"id",
		"limit",
		"count",
		"index",
		"size",
		"offset",
		"length",
		"results_limit",
		"maxresults",
		"debugsessionid",
		"cellid",
	];
	return integerMarkers.some((m) => lowered.includes(m)) || lowered.endsWith("_id");
}

/**
 * The name a host tool travels under on the wire: OpenAI-shaped servers take `^[a-zA-Z][a-zA-Z0-9_-]{0,63}$`, while
 * VS Code hands over any name (an MCP server keyed `1c_mcp_server` yields `1c_mcp_server-execute_query`, #690) and
 * expects a returned call to carry that name verbatim. Idempotent, so a name already on the wire maps to itself, and
 * deterministic, so history tool calls land on the same name as the definitions without consulting the request's map.
 */
export function wireToolName(name: unknown): string {
	if (typeof name !== "string" || !name) {
		return "tool";
	}
	let sanitized = name.replace(/[^a-zA-Z0-9_-]/g, "_");
	if (!/^[a-zA-Z]/.test(sanitized)) {
		sanitized = `tool_${sanitized}`;
	}
	sanitized = sanitized.replace(/_+/g, "_");
	return sanitized.slice(0, 64);
}

const ALLOWED_SCHEMA_KEYWORDS = new Set([
	"type",
	"properties",
	"required",
	"additionalProperties",
	"description",
	"enum",
	"default",
	"items",
	"minLength",
	"maxLength",
	"minimum",
	"maximum",
	"pattern",
	"format",
	"const",
	"examples",
	"title",
	"exclusiveMinimum",
	"exclusiveMaximum",
	"minItems",
	"maxItems",
	"uniqueItems",
	"$ref",
	"definitions",
	"$defs",
	"anyOf",
	"oneOf",
	"allOf",
]);

/**
 * Extension-only on purpose: the sanitizer's structural rewrites below assume the built-ins are present.
 * Prototype-polluting names are refused here too - admitting "__proto__" would make pruneUnknownSchemaKeywords assign
 * a prototype instead of copying an own keyword.
 *
 *   The keyword set one conversion works against -> the built-in allowlist, extended (never replaced) by the
 *                                                   chat.additionalToolSchemaKeywords setting
 */
function allowedKeywords(additionalKeywords: readonly string[] | undefined): ReadonlySet<string> {
	const extras = additionalKeywords?.filter((keyword) => !isUnsafeRecordKey(keyword)) ?? [];
	if (extras.length === 0) {
		return ALLOWED_SCHEMA_KEYWORDS;
	}
	return new Set([...ALLOWED_SCHEMA_KEYWORDS, ...extras]);
}

/** A fresh object holding only the allow-listed keywords, so sanitizeSchema can mutate it freely. */
function pruneUnknownSchemaKeywords(
	schema: Record<string, unknown>,
	allowed: ReadonlySet<string>
): Record<string, unknown> {
	const out: Record<string, unknown> = {};
	for (const [k, v] of Object.entries(schema)) {
		if (allowed.has(k)) {
			out[k] = v;
		}
	}
	return out;
}

const COMPOSITE_KEYWORDS = ["anyOf", "oneOf", "allOf"] as const;

function sanitizeSchema(input: unknown, allowed: ReadonlySet<string>, propName?: string): Record<string, unknown> {
	if (!isRecord(input)) {
		return { type: "object", properties: {} };
	}

	const schema = pruneUnknownSchemaKeywords(input, allowed);

	for (const composite of COMPOSITE_KEYWORDS) {
		const branch = schema[composite];
		if (Array.isArray(branch) && branch.length > 0) {
			// Arrays pass this object guard deliberately: an array branch member falls through to sanitizeSchema's
			// non-record default schema instead of being dropped, keeping the composite's branch count stable.
			schema[composite] = branch
				.filter((b) => typeof b === "object" && b !== null)
				.map((b) => sanitizeSchema(b, allowed, propName));
		}
	}

	for (const defKey of ["definitions", "$defs"]) {
		const defs = schema[defKey];
		if (isRecord(defs)) {
			const sanitized: Record<string, unknown> = {};
			for (const [k, v] of Object.entries(defs)) {
				sanitized[k] = sanitizeSchema(v, allowed);
			}
			schema[defKey] = sanitized;
		}
	}

	const hasComposite = COMPOSITE_KEYWORDS.some((key) => {
		const branch = schema[key];
		return Array.isArray(branch) && branch.length > 0;
	});
	const hasRef = typeof schema.$ref === "string";
	const hasConst = "const" in schema;

	const rawType = schema.type;
	let t = typeof rawType === "string" ? rawType : undefined;
	if (rawType == null && !hasComposite && !hasRef && !hasConst) {
		t = "object";
		schema.type = t;
	}

	if (t === "number" && propName && isIntegerLikePropertyName(propName)) {
		schema.type = "integer";
		t = "integer";
	}

	if (t === "object") {
		const props = schema.properties ?? {};
		const newProps: Record<string, unknown> = {};
		// Arrays pass this object guard deliberately: an array `properties` value sanitizes into an index-keyed
		// property map rather than being emptied.
		if (typeof props === "object" && props !== null) {
			for (const [k, v] of Object.entries(props)) {
				newProps[k] = sanitizeSchema(v, allowed, k);
			}
		}
		schema.properties = newProps;

		const req = schema.required;
		if (Array.isArray(req)) {
			schema.required = req.filter((r) => typeof r === "string");
		} else if (req !== undefined) {
			schema.required = [];
		}

		const ap = schema.additionalProperties;
		if (ap !== undefined && typeof ap !== "boolean") {
			delete schema.additionalProperties;
		}
	} else if (t === "array") {
		const items = schema.items;
		if (Array.isArray(items) && items.length > 0) {
			schema.items = sanitizeSchema(items[0], allowed);
		} else if (typeof items === "object" && items !== null) {
			schema.items = sanitizeSchema(items, allowed);
		} else {
			schema.items = { type: "string" };
		}
	}

	return schema;
}

type OpenAIToolChoice = "auto" | "required" | { type: "function"; function: { name: string } };

/**
 * Tools and their choice directive travel as one unit: a request either carries both or neither, so a tool_choice can
 * never ship without the tools it refers to.
 */
export interface ToolConfig {
	tools: OpenAIFunctionToolDef[];
	tool_choice: OpenAIToolChoice;
}

/** The wire unit plus the map that names a returned call for the host, which registered it under the host name. */
export interface ConvertedTools extends ToolConfig {
	hostNames: ReadonlyMap<string, string>;
}

/**
 * @param additionalSchemaKeywords Extra JSON-Schema keywords the sanitizer keeps beyond its built-in allowlist; their
 * values pass through verbatim.
 */
export function convertTools(
	options: vscode.ProvideLanguageModelChatResponseOptions,
	additionalSchemaKeywords?: readonly string[]
): ConvertedTools | undefined {
	const tools = options.tools ?? [];
	if (tools.length === 0) {
		return undefined;
	}

	const allowed = allowedKeywords(additionalSchemaKeywords);
	const hostNames = new Map<string, string>();
	const toolDefs: OpenAIFunctionToolDef[] = tools
		.filter((t): t is vscode.LanguageModelChatTool => typeof t === "object" && t !== null)
		.map((t: vscode.LanguageModelChatTool) => {
			const name = wireToolName(t.name);
			if (!hostNames.has(name)) {
				hostNames.set(name, t.name);
			}
			const description = typeof t.description === "string" ? t.description : "";
			const params = sanitizeSchema(t.inputSchema ?? { type: "object", properties: {} }, allowed);
			return {
				type: "function" as const,
				function: {
					name,
					description,
					parameters: params,
				},
			} satisfies OpenAIFunctionToolDef;
		});

	let tool_choice: OpenAIToolChoice = "auto";
	if (options.toolMode === vscode.LanguageModelChatToolMode.Required) {
		const [soleTool] = tools;
		if (tools.length === 1 && soleTool !== undefined) {
			tool_choice = { type: "function", function: { name: wireToolName(soleTool.name) } };
		} else {
			tool_choice = "required";
		}
	}

	return { tools: toolDefs, tool_choice, hostNames };
}

/** The Responses request's unit, flattened from the chat shape; the host-name map stays on the ConvertedTools. */
export interface ResponsesToolConfig {
	tools: FunctionTool[];
	tool_choice: ToolChoiceOptions | ToolChoiceFunction;
}

/**
 * Built from convertTools' output so schema sanitization and host-name mapping live in one place.
 *
 * @param converted The sanitized definitions and choice the chat endpoint would send.
 */
export function toResponsesTools(converted: ConvertedTools): ResponsesToolConfig {
	const tools = converted.tools.map(
		({ function: fn }): FunctionTool => ({
			type: "function",
			name: fn.name,
			description: fn.description ?? null,
			parameters: fn.parameters ?? null,
			// The sanitized schema is flattened as is; strict mode would want every property required and
			// additionalProperties false.
			strict: false,
		})
	);
	const tool_choice: ToolChoiceOptions | ToolChoiceFunction =
		typeof converted.tool_choice === "string"
			? converted.tool_choice
			: { type: "function", name: converted.tool_choice.function.name };
	return { tools, tool_choice };
}
