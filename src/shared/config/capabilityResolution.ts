/**
 * The single owner of the models.capabilities vocabulary and its precedence walk.
 *
 *   The vocabulary is OPEN                                            -> the user is always right, it is their server
 *   Records are matcher-keyed and combine through recordResolution.ts -> entry result over global field by field
 *   a `_fallback` field                                                -> drops below the server level
 */

import { trimHttpWhitespace } from "../util/headers";
import { type Endpoint, isEndpoint } from "./endpoints";
import type { ModelRecordMap } from "./modelMatcher";
import { DEFAULT_MAX_TOKENS_CAP } from "./parameterResolution";
import type { ParsedRecord, RecordChainResolution, RecordDiagnostic, RecordLayer } from "./recordResolution";
import {
	canonicalFieldKey,
	FALLBACK_DIRECTIVE,
	INHERITABLE_DIRECTIVE,
	lintRecordMap,
	OPENROUTER_MODEL_DIRECTIVE,
	parseMarkingDirective,
	parseSharedDirectives,
	resolveRecordChain,
	wrongTypeDirectives,
} from "./recordResolution";

/**
 * The registration-typed core, keyed by wire name (aligned with /model/info), each with its value kind.
 * These seven are total in every resolution result; every other field resolves only where some level carries a value.
 */
export const CAPABILITY_FIELDS = {
	context_length: "number",
	max_input_tokens: "number",
	max_output_tokens: "number",
	supports_function_calling: "boolean",
	supports_vision: "boolean",
	supports_reasoning: "boolean",
	supports_audio_input: "boolean",
} as const;

export type CapabilityFieldName = keyof typeof CAPABILITY_FIELDS;

export type NumberCapabilityField = {
	[K in CapabilityFieldName]: (typeof CAPABILITY_FIELDS)[K] extends "number" ? K : never;
}[CapabilityFieldName];

export type BooleanCapabilityField = Exclude<CapabilityFieldName, NumberCapabilityField>;

/**
 * The value kinds the consumed vocabulary validates: "number" is a positive integer, "cost" a finite non-negative
 * number (zero is how "free" is written), "string-array" an array of non-empty strings (empty is valid), "endpoint" one
 * of the ENDPOINTS words.
 */
export type CapabilityValueKind = "number" | "boolean" | "cost" | "string-array" | "endpoint";

type ValueOfKind<Kind extends CapabilityValueKind> = Kind extends "number" | "cost"
	? number
	: Kind extends "boolean"
		? boolean
		: Kind extends "endpoint"
			? Endpoint
			: readonly string[];

type CapabilityFieldValue<K extends CapabilityFieldName> = ValueOfKind<(typeof CAPABILITY_FIELDS)[K]>;

export type CapabilityFieldValues = { readonly [K in CapabilityFieldName]: CapabilityFieldValue<K> };

/**
 * A capability value as configuration carries it: JSON-serializable (null included), so it rides the dashboard
 * protocol.
 */
export type CapabilityJsonValue =
	| null
	| boolean
	| number
	| string
	| readonly CapabilityJsonValue[]
	| { readonly [key: string]: CapabilityJsonValue };

/** An invalid value is diagnosed and the field stays unset so a lower level can win. */
export const CONSUMED_CAPABILITY_FIELDS = {
	...CAPABILITY_FIELDS,
	input_cost_per_token: "cost",
	output_cost_per_token: "cost",
	cache_read_input_token_cost: "cost",
	cache_creation_input_token_cost: "cost",
	long_context_input_cost_per_token: "cost",
	long_context_output_cost_per_token: "cost",
	long_context_cache_read_input_token_cost: "cost",
	long_context_cache_creation_input_token_cost: "cost",
	supports_prompt_caching: "boolean",
	supports_pdf_input: "boolean",
	supports_response_schema: "boolean",
	replay_reasoning_content: "boolean",
	supported_openai_params: "string-array",
	reasoning_effort_levels: "string-array",
	endpoint: "endpoint",
} as const satisfies Record<string, CapabilityValueKind>;

export type ConsumedCapabilityField = keyof typeof CONSUMED_CAPABILITY_FIELDS;

export type ConsumedFieldOfKind<Kind extends CapabilityValueKind> = {
	[K in ConsumedCapabilityField]: (typeof CONSUMED_CAPABILITY_FIELDS)[K] extends Kind ? K : never;
}[ConsumedCapabilityField];

/**
 * The per-token cost fields. Registration's pricing, the walk's server level, and both dashboard pricing surfaces
 * key on this union, so a cost field exists exactly once: as a "cost" entry of the consumed vocabulary.
 */
export type CostCapabilityField = ConsumedFieldOfKind<"cost">;

export function consumedFieldsOfKind<Kind extends CapabilityValueKind>(kind: Kind): ConsumedFieldOfKind<Kind>[] {
	return (Object.keys(CONSUMED_CAPABILITY_FIELDS) as ConsumedCapabilityField[]).filter(
		(name): name is ConsumedFieldOfKind<Kind> => CONSUMED_CAPABILITY_FIELDS[name] === kind
	);
}

/** The consumed vocabulary's kind for a key, own-property guarded ("toString" is a legal open field name). */
export function consumedFieldKind(key: string): CapabilityValueKind | undefined {
	return Object.hasOwn(CONSUMED_CAPABILITY_FIELDS, key)
		? CONSUMED_CAPABILITY_FIELDS[key as ConsumedCapabilityField]
		: undefined;
}

function isCapabilityFieldName(key: string): key is CapabilityFieldName {
	return Object.hasOwn(CAPABILITY_FIELDS, key);
}

/**
 * The ONE typing verdict for the consumed vocabulary, shared by the resolver's parse and the dashboard editors' live
 * drafts so the two cannot drift.
 */
export function isValidConsumedCapabilityValue(kind: CapabilityValueKind, value: unknown): boolean {
	switch (kind) {
		case "number":
			return typeof value === "number" && Number.isInteger(value) && value > 0;
		case "cost":
			return typeof value === "number" && Number.isFinite(value) && value >= 0;
		case "boolean":
			return typeof value === "boolean";
		case "string-array":
			return Array.isArray(value) && value.every((item) => typeof item === "string" && item.length > 0);
		case "endpoint":
			return isEndpoint(value);
	}
}

/**
 * The own-property read for the open field bags. They are plain objects, so a field named "toString" or "constructor"
 * must read as absent from a bag that does not carry it, never as the inherited Object.prototype member.
 */
export function capabilityField<T>(bag: Readonly<Record<string, T | undefined>>, name: string): T | undefined {
	return Object.hasOwn(bag, name) ? bag[name] : undefined;
}

const WRONG_TYPE_DIRECTIVES: ReadonlySet<string> = new Set(wrongTypeDirectives("capabilities"));

export type ModelCapabilitiesRecord = ModelRecordMap;

type CapabilityConfigLayer = RecordLayer;

export interface CapabilityDiagnostic extends RecordDiagnostic {
	readonly layer: CapabilityConfigLayer;
}
export interface ParsedCapabilityRecord extends ParsedRecord {
	readonly fields: Readonly<Record<string, CapabilityJsonValue>>;
	/** The `_openrouter_model` directive's catalog ID, when validly set. */
	readonly openrouterModel?: string | undefined;
}

/**
 * The one typing boundary of the capability vocabulary.
 * Every dynamic read downstream is hasOwn-guarded, so prototype names like "toString" are legal open fields.
 *
 *   consumed field, invalid value -> diagnosed and left unset, so a lower-precedence source's valid value can still
 *                                    win
 *   unknown underscore key        -> silently ignored for forward compatibility, which also keeps a hostile own
 *                                    "__proto__" out
 */
export function parseCapabilityRecord(record: Readonly<Record<string, unknown>>): ParsedCapabilityRecord {
	// Null-prototyped so a trimmed "__proto__" defines an own key instead of walking the chain. `_inherit_from`
	// entries stay raw: they name MATCHER keys, and the matcher grammar trims nothing.
	const normalized: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
	for (const [rawKey, rawValue] of Object.entries(record)) {
		const key = canonicalFieldKey("capabilities", rawKey);
		normalized[key] =
			(key === FALLBACK_DIRECTIVE || key === INHERITABLE_DIRECTIVE) && Array.isArray(rawValue)
				? rawValue.map((entry) => (typeof entry === "string" ? canonicalFieldKey("capabilities", entry) : entry))
				: rawValue;
	}
	const fields: Record<string, CapabilityJsonValue> = {};
	let openrouterModel: string | undefined;
	const diagnostics: Omit<RecordDiagnostic, "recordKey">[] = [];

	for (const [key, value] of Object.entries(normalized)) {
		if (key === OPENROUTER_MODEL_DIRECTIVE) {
			if (typeof value === "string" && trimHttpWhitespace(value) !== "") {
				openrouterModel = value;
			} else {
				diagnostics.push({ kind: "invalid-directive", key });
			}
			continue;
		}
		if (WRONG_TYPE_DIRECTIVES.has(key)) {
			diagnostics.push({ kind: "wrong-record-type", key });
			continue;
		}
		if (key.startsWith("_")) {
			continue;
		}
		const kind = consumedFieldKind(key);
		if (kind !== undefined) {
			if (isValidConsumedCapabilityValue(kind, value)) {
				// A cost of -0 would ride a negative sign into arithmetic; "free" is +0.
				fields[key] = kind === "cost" && value === 0 ? 0 : (value as CapabilityJsonValue);
			} else {
				diagnostics.push({ kind: "invalid-value", key });
			}
			continue;
		}
		// Settings values arrive from JSON, so anything present is serializable;
		// only an undefined (an in-memory caller's hole) is dropped.
		if (value !== undefined) {
			fields[key] = value as CapabilityJsonValue;
			diagnostics.push({ kind: "unrecognized-key", key });
		}
	}

	const fallback = parseMarkingDirective(normalized, FALLBACK_DIRECTIVE, fields);
	diagnostics.push(...fallback.diagnostics);

	const shared = parseSharedDirectives(normalized, fields);
	diagnostics.push(...shared.diagnostics);

	return {
		fields,
		inheritable: shared.inheritable,
		forced: new Set(),
		fallback: fallback.marked,
		inheritFrom: shared.inheritFrom,
		...(openrouterModel !== undefined ? { openrouterModel } : {}),
		diagnostics,
	};
}

export function resolveCapabilityLayer(rawModelId: string, records: ModelCapabilitiesRecord): RecordChainResolution {
	return resolveRecordChain(rawModelId, records, (record) => parseCapabilityRecord(record));
}

export function lintCapabilityRecords(records: ModelCapabilitiesRecord): readonly RecordDiagnostic[] {
	return lintRecordMap(records, (record) => parseCapabilityRecord(record));
}

/**
 * The evidence set as the advisory filter reads it: undefined when there is none - no set at all, or an EMPTY one (a
 * listing carrying no model_info says nothing about the server's key vocabulary, and hinting against it would flag
 * every open field at once). Set-built because "__proto__" is a legal member a raw object key would misread.
 */
export function observedEvidenceSet(observedKeys: readonly string[] | undefined): ReadonlySet<string> | undefined {
	return observedKeys === undefined || observedKeys.length === 0 ? undefined : new Set(observedKeys);
}

/** The consumed check is a backstop, so a vocabulary drift cannot resurrect hints for keys the extension reads. */
function unrecognizedKeyHintSurvives(key: string, observed: ReadonlySet<string> | undefined): boolean {
	return observed !== undefined && !observed.has(key) && consumedFieldKind(key) === undefined;
}

export function filterUnrecognizedKeys<T extends RecordDiagnostic>(
	diagnostics: readonly T[],
	evidenceFor: (diagnostic: T) => ReadonlySet<string> | undefined
): readonly T[] {
	if (!diagnostics.some((diagnostic) => diagnostic.kind === "unrecognized-key")) {
		return diagnostics;
	}
	return diagnostics.filter(
		(diagnostic) =>
			diagnostic.kind !== "unrecognized-key" || unrecognizedKeyHintSurvives(diagnostic.key, evidenceFor(diagnostic))
	);
}

/**
 * The advisory filter over capability-record unrecognized-key diagnostics: the field APPLIES as-is, and the hint only
 * says the key may be a typo. With no evidence there is nothing to hint from, so every hint drops rather than crying
 * wolf.
 */
export function filterUnrecognizedKeyDiagnostics<T extends RecordDiagnostic>(
	diagnostics: readonly T[],
	observedKeys: readonly string[] | undefined
): readonly T[] {
	const observed = observedEvidenceSet(observedKeys);
	return filterUnrecognizedKeys(diagnostics, () => observed);
}

export type CatalogLookupResult =
	| {
			readonly kind: "found";
			readonly id: string;
			readonly fields: Readonly<Partial<CapabilityFieldValues>>;
	  }
	| { readonly kind: "ambiguous" }
	| { readonly kind: "not-found" };

/**
 * The OpenRouter catalog as the resolver sees it: injected in-memory data, never a file or the network.
 * byExactId answers `_openrouter_model` directives; byRawModelId the implicit lookup by the model's own ID (exact, else
 * unambiguous post-vendor suffix; ambiguity skips the level).
 */
export interface CapabilityCatalogLookup {
	byExactId(id: string): CatalogLookupResult;
	byRawModelId(rawId: string): CatalogLookupResult;
}

export const EMPTY_CATALOG_LOOKUP: CapabilityCatalogLookup = {
	byExactId: () => ({ kind: "not-found" }),
	byRawModelId: () => ({ kind: "not-found" }),
};

/** The override levels above the server-reported value. */
export type CapabilityOverrideLevel = "entry" | "global" | "directive";

/** The `_fallback`-demoted levels: user-set values that apply only where the server reports nothing. */
export type CapabilityFallbackLevel = "entry-fallback" | "global-fallback";

export type CapabilityLevel =
	| CapabilityOverrideLevel
	| "server"
	| CapabilityFallbackLevel
	| "catalog"
	| "derived"
	| "floor";

/**
 * The walk's levels in precedence order, highest first - the ONE declaration of that order, which
 * resolveModelCapabilities' code must layer candidates in. Consumers that rank levels derive from this list; the
 * satisfies check keeps it total, so adding a level fails compilation here too.
 */
export const CAPABILITY_LEVEL_ORDER: readonly CapabilityLevel[] = Object.keys({
	entry: true,
	global: true,
	directive: true,
	server: true,
	"entry-fallback": true,
	"global-fallback": true,
	catalog: true,
	derived: true,
	floor: true,
} satisfies Record<CapabilityLevel, true>) as CapabilityLevel[];

/** A lower-precedence level's value for a field some higher level won. */
export interface ShadowedCapabilityValue {
	readonly level: CapabilityLevel;
	/** The source record key (entry/global levels), or the catalog entry ID (directive/catalog). */
	readonly key?: string | undefined;
	readonly value: CapabilityJsonValue;
}

export interface ResolvedCapabilityOverrideField<V extends CapabilityJsonValue = CapabilityJsonValue> {
	readonly value: V;
	readonly level: CapabilityOverrideLevel;
	/** The record key whose literal field set it (entry/global) or the directive's catalog ID (directive). */
	readonly key: string;
	/** Present when the layer's winning record inherited the field from `key`; names that winning record. */
	readonly inheritedBy?: string | undefined;
	/** Lower override levels that also set this field, highest first. */
	readonly shadowed: readonly ShadowedCapabilityValue[];
}

export type ResolvedCapabilityOverrideFields = {
	readonly [key: string]: ResolvedCapabilityOverrideField | undefined;
};

/** One `_fallback`-demoted value, ready to slot into the walk below the server level. */
export interface CapabilityFallbackCandidate<V extends CapabilityJsonValue = CapabilityJsonValue> {
	readonly level: CapabilityFallbackLevel;
	/** The record key whose literal field carries the value. */
	readonly key: string;
	/** Present when the layer's winning record inherited the field from `key`; names that winning record. */
	readonly inheritedBy?: string | undefined;
	readonly value: V;
}

/** Per field, the fallback candidates in precedence order (entry-fallback before global-fallback). */
export type ResolvedCapabilityFallbackFields = {
	readonly [key: string]: readonly CapabilityFallbackCandidate[] | undefined;
};

/** Whether the `_openrouter_model` directive found its catalog entry; not-found feeds the warning badge. */
export interface DirectiveOutcome {
	readonly kind: "applied" | "not-found";
	readonly id: string;
}

export interface ResolveCapabilityOverridesInput {
	readonly rawModelId: string;
	/** The models.capabilities setting as normalizeModelCapabilities returns it. */
	readonly globalCapabilities: ModelCapabilitiesRecord;
	/** The declared server entry's own capability records, when one matched. */
	readonly entryCapabilities?: ModelCapabilitiesRecord | undefined;
	readonly catalog: CapabilityCatalogLookup;
}

export interface ResolvedCapabilityOverrides {
	readonly fields: ResolvedCapabilityOverrideFields;
	/** The `_fallback`-demoted fields, applied below the server level in the walk. */
	readonly fallbackFields: ResolvedCapabilityFallbackFields;
	/** Present exactly when a winning record carried `_openrouter_model`. */
	readonly directive?: DirectiveOutcome | undefined;
	/** The implicit catalog lookup by the model's own raw ID, for the walk's catalog level. */
	readonly implicitCatalog: CatalogLookupResult;
	/** Field and `_openrouter_model` problems in the matching records. */
	readonly diagnostics: readonly CapabilityDiagnostic[];
}

export function resolveCapabilityOverrides(input: ResolveCapabilityOverridesInput): ResolvedCapabilityOverrides {
	const { rawModelId, globalCapabilities, entryCapabilities, catalog } = input;

	const entry = resolveCapabilityLayer(rawModelId, entryCapabilities ?? {});
	const global = resolveCapabilityLayer(rawModelId, globalCapabilities);

	const entryWinner = entry.winner as ParsedCapabilityRecord | undefined;
	const globalWinner = global.winner as ParsedCapabilityRecord | undefined;
	const directiveId = entryWinner?.openrouterModel ?? globalWinner?.openrouterModel;
	const directiveLookup = directiveId !== undefined ? catalog.byExactId(directiveId) : undefined;
	const directive: DirectiveOutcome | undefined =
		directiveId === undefined
			? undefined
			: directiveLookup?.kind === "found"
				? { kind: "applied", id: directiveId }
				: { kind: "not-found", id: directiveId };
	const directiveFields: Readonly<Partial<CapabilityFieldValues>> =
		directiveLookup?.kind === "found" ? directiveLookup.fields : {};

	const layerField = (
		resolution: RecordChainResolution,
		name: string,
		wantFallback: boolean
	): { value: CapabilityJsonValue; key: string; inheritedBy?: string } | undefined => {
		const field = resolution.fields.get(name);
		if (field === undefined || field.fallback !== wantFallback) {
			return undefined;
		}
		return {
			// The chain carries only parseCapabilityRecord output, so the value is already a kept capability value.
			value: field.value as CapabilityJsonValue,
			key: field.sourceKey,
			...(resolution.winnerKey !== undefined && field.sourceKey !== resolution.winnerKey
				? { inheritedBy: resolution.winnerKey }
				: {}),
		};
	};

	const overrideField = (name: string): ResolvedCapabilityOverrideField | undefined => {
		const layered: {
			level: CapabilityOverrideLevel;
			key: string;
			inheritedBy?: string;
			value: CapabilityJsonValue;
		}[] = [];
		const fromEntry = layerField(entry, name, false);
		if (fromEntry !== undefined) {
			layered.push({ level: "entry", ...fromEntry });
		}
		const fromGlobal = layerField(global, name, false);
		if (fromGlobal !== undefined) {
			layered.push({ level: "global", ...fromGlobal });
		}
		const derivedValue = isCapabilityFieldName(name) ? directiveFields[name] : undefined;
		if (derivedValue !== undefined && directiveId !== undefined) {
			layered.push({ level: "directive", key: directiveId, value: derivedValue });
		}
		const [winner, ...shadowed] = layered;
		return winner === undefined ? undefined : { ...winner, shadowed };
	};

	const fallbackField = (name: string): readonly CapabilityFallbackCandidate[] | undefined => {
		const candidates: CapabilityFallbackCandidate[] = [];
		const fromEntry = layerField(entry, name, true);
		if (fromEntry !== undefined) {
			candidates.push({ level: "entry-fallback", ...fromEntry });
		}
		const fromGlobal = layerField(global, name, true);
		if (fromGlobal !== undefined) {
			candidates.push({ level: "global-fallback", ...fromGlobal });
		}
		return candidates.length > 0 ? candidates : undefined;
	};

	const diagnostics: CapabilityDiagnostic[] = [
		...entry.diagnostics.map((d) => ({ ...d, layer: "entry" as const })),
		...global.diagnostics.map((d) => ({ ...d, layer: "global" as const })),
	];

	const names = new Set<string>([...entry.fields.keys(), ...global.fields.keys(), ...Object.keys(directiveFields)]);
	const fields: Record<string, ResolvedCapabilityOverrideField> = {};
	const fallbackFields: Record<string, readonly CapabilityFallbackCandidate[]> = {};
	for (const name of names) {
		const override = overrideField(name);
		if (override !== undefined) {
			fields[name] = override;
		}
		const fallback = fallbackField(name);
		if (fallback !== undefined) {
			fallbackFields[name] = fallback;
		}
	}

	return {
		fields,
		fallbackFields,
		...(directive !== undefined ? { directive } : {}),
		implicitCatalog: catalog.byRawModelId(rawModelId),
		diagnostics,
	};
}

/**
 * The typed server-reported capability values the walk may read: every consumed field under its wire key, as
 * discovery maps them from /model/info, typed by its kind.
 */
export type ServerCapabilityValues = {
	readonly [K in ConsumedCapabilityField]: ValueOfKind<(typeof CONSUMED_CAPABILITY_FIELDS)[K]>;
};

/**
 * Registration's post-aggregation baseline for one model: the conservative merged values exactly as the deployment
 * merge produced them, plus the request default the collapse decided for the server level. Both are minima over the
 * contributors, taken independently, so a floor-filled contributor caps the default even when a declared one supplies
 * the advertised minimum. Declared models have no server side at all, so the discriminant makes a missing baseline
 * unrepresentable rather than silently empty.
 */
export type ServerDeclaredCapabilities =
	| {
			readonly kind: "discovered";
			readonly values: Readonly<Partial<ServerCapabilityValues>>;
			readonly defaultMaxTokens: number;
	  }
	| { readonly kind: "declared" };

export const FLOOR_CONTEXT_LENGTH = 128000;
export const FLOOR_MAX_OUTPUT_TOKENS = 16000;

/** A guessed output limit (a floor fill, a catalog entry) is advertised whole; requests default to the cap under it. */
export function guessedMaxTokensDefault(limit: number): number {
	return Math.min(DEFAULT_MAX_TOKENS_CAP, limit);
}

/** The output guess under a window: half of it, so the derived input keeps the other half; the floor at most. */
export function guessedOutputLimit(contextLength: number): number {
	return Math.min(FLOOR_MAX_OUTPUT_TOKENS, Math.floor(contextLength / 2));
}

/** The input budget a window leaves beside an output limit: the one derivation the walk, a record, and a pool share. */
export function derivedInputBudget(contextLength: number, maxOutputTokens: number): number {
	return Math.max(1, contextLength - maxOutputTokens);
}

/**
 * max_input_tokens has no floor - the context-minus-output derivation is its backstop, and it is total because both
 * inputs are. Only the core fields have floors; every other field resolves open (absent when no level carries it). The
 * output floor caps the fill: the walk serves the smaller of it and half the resolved window.
 */
export const CAPABILITY_FLOOR: Readonly<Omit<CapabilityFieldValues, "max_input_tokens">> = {
	context_length: FLOOR_CONTEXT_LENGTH,
	max_output_tokens: FLOOR_MAX_OUTPUT_TOKENS,
	supports_function_calling: true,
	supports_vision: false,
	supports_reasoning: false,
	supports_audio_input: false,
};

export interface EffectiveCapabilityField<V extends CapabilityJsonValue = CapabilityJsonValue> {
	readonly value: V;
	readonly level: CapabilityLevel;
	/** The source record key (entry/global/fallback) or catalog entry ID (directive/catalog); absent elsewhere. */
	readonly key?: string | undefined;
	/** Present when the level's winning record inherited the field from `key`; names that winning record. */
	readonly inheritedBy?: string | undefined;
	/** Every lower level that also carried a value, highest first; floor and derived never shadow. */
	readonly shadowed: readonly ShadowedCapabilityValue[];
}

/**
 * The core fields, total by construction, plus every non-core field some level carried. A plain object, so a dynamic
 * read by an arbitrary open name must be own-property guarded: a bare index read of an unset prototype name like
 * "valueOf" would surface the inherited Object.prototype member.
 */
export type EffectiveCapabilityFields = {
	readonly [K in CapabilityFieldName]: EffectiveCapabilityField<CapabilityFieldValue<K>>;
} & { readonly [key: string]: EffectiveCapabilityField | undefined };

export interface ResolveModelCapabilitiesInput extends ResolveCapabilityOverridesInput {
	readonly serverDeclared: ServerDeclaredCapabilities;
}

export interface EffectiveCapabilities {
	readonly fields: EffectiveCapabilityFields;
	/** The request's max_tokens when nothing configures one; the one number the chat path reads for the fallback. */
	readonly defaultMaxTokens: number;
	/** See ResolvedCapabilityOverrides.directive. */
	readonly directive?: DirectiveOutcome | undefined;
	readonly diagnostics: readonly CapabilityDiagnostic[];
}

interface LevelCandidate {
	readonly level: CapabilityLevel;
	readonly key?: string | undefined;
	readonly inheritedBy?: string | undefined;
	readonly value: CapabilityJsonValue;
}

function resolveField(
	override: ResolvedCapabilityOverrideField | undefined,
	lower: readonly LevelCandidate[]
): EffectiveCapabilityField | undefined {
	if (override !== undefined) {
		return {
			value: override.value,
			level: override.level,
			key: override.key,
			...(override.inheritedBy !== undefined ? { inheritedBy: override.inheritedBy } : {}),
			shadowed: [...override.shadowed, ...lower],
		};
	}
	const [winner, ...shadowed] = lower;
	if (winner === undefined) {
		return undefined;
	}
	return {
		value: winner.value,
		level: winner.level,
		...(winner.key !== undefined ? { key: winner.key } : {}),
		...(winner.inheritedBy !== undefined ? { inheritedBy: winner.inheritedBy } : {}),
		shadowed,
	};
}

/**
 * Total over CapabilityLevel on purpose: a level added to the walk fails compilation here instead of silently
 * resolving to a guess and regaining the wire clamp. The directive level is deliberately NOT user-set - an
 * `_openrouter_model` output limit is still the catalog's guess, so both catalog paths keep the clamp.
 */
const LEVEL_IS_USER_SET: Readonly<Record<CapabilityLevel, boolean>> = {
	entry: true,
	global: true,
	directive: false,
	server: false,
	"entry-fallback": true,
	"global-fallback": true,
	catalog: false,
	derived: false,
	floor: false,
};

/** A user-written value (an override or a `_fallback` fill); the dashboard labels the output limit by it. */
export function isUserSetLevel(level: CapabilityLevel): boolean {
	return LEVEL_IS_USER_SET[level];
}

/**
 * A context_length distinct from the input cap is a route's own statement of a shared window (the OpenAI and Anthropic
 * shape), the bound on input plus output, so the server's cap is served as the smaller of the cap and the window minus
 * the resolved output, known only here, after overrides and fallbacks. LiteLLM's model_info shape publishes no whole
 * window: discovery synthesizes context_length from the cap, so the pair is equal and the cap stands as reported,
 * whichever way the provider counts. A cap the user wrote stands as written.
 */
function boundedByDeclaredWindow(
	input: EffectiveCapabilityField<number>,
	serverValues: Readonly<Record<string, CapabilityJsonValue | undefined>>,
	windowBudget: number
): EffectiveCapabilityField<number> {
	const window = capabilityField(serverValues, "context_length");
	if (input.level !== "server" || typeof window !== "number" || window === input.value) {
		return input;
	}
	return { ...input, value: Math.min(input.value, windowBudget) };
}

export function resolveModelCapabilities(input: ResolveModelCapabilitiesInput): EffectiveCapabilities {
	const overrides = resolveCapabilityOverrides(input);
	const serverValues: Readonly<Record<string, CapabilityJsonValue | undefined>> =
		input.serverDeclared.kind === "discovered" ? input.serverDeclared.values : {};
	const catalogMatch = overrides.implicitCatalog.kind === "found" ? overrides.implicitCatalog : undefined;

	const fromServer = (name: string): LevelCandidate[] => {
		const value = capabilityField(serverValues, name);
		return value !== undefined ? [{ level: "server", value }] : [];
	};
	const fromFallback = (name: string): LevelCandidate[] => [...(capabilityField(overrides.fallbackFields, name) ?? [])];
	const fromCatalog = (name: string): LevelCandidate[] => {
		const value = catalogMatch !== undefined && isCapabilityFieldName(name) ? catalogMatch.fields[name] : undefined;
		return value !== undefined && catalogMatch !== undefined ? [{ level: "catalog", key: catalogMatch.id, value }] : [];
	};
	const lowerFor = (name: string): LevelCandidate[] => [
		...fromServer(name),
		...fromFallback(name),
		...fromCatalog(name),
	];
	// Every level that feeds a core field is kind-validated at its source, so narrowing the open walk's result to the
	// field's declared kind is safe.
	const coreField = <K extends CapabilityFieldName>(
		name: K,
		backstop: { readonly level: "derived" | "floor"; readonly value: CapabilityFieldValue<K> }
	): EffectiveCapabilityField<CapabilityFieldValue<K>> =>
		(resolveField(capabilityField(overrides.fields, name), lowerFor(name)) ?? {
			value: backstop.value,
			level: backstop.level,
			shadowed: [],
		}) as EffectiveCapabilityField<CapabilityFieldValue<K>>;

	const contextLength = coreField("context_length", { level: "floor", value: CAPABILITY_FLOOR.context_length });
	// The floor fill is a guess: at most half the resolved window, so the derived input keeps the other half, and never
	// more than the floor. A max_tokens above the window is wasted at best and refused by some servers.
	const maxOutputTokens = coreField("max_output_tokens", {
		level: "floor",
		value: guessedOutputLimit(contextLength.value),
	});
	const windowBudget = derivedInputBudget(contextLength.value, maxOutputTokens.value);
	const maxInputTokens = boundedByDeclaredWindow(
		coreField("max_input_tokens", { level: "derived", value: windowBudget }),
		serverValues,
		windowBudget
	);
	const booleanField = (name: BooleanCapabilityField): EffectiveCapabilityField<boolean> =>
		coreField(name, { level: "floor", value: CAPABILITY_FLOOR[name] });

	// The server level's default is the baseline's: the collapse decided it beside the value, and the two minima can come
	// from different contributors.
	const defaultMaxTokens = LEVEL_IS_USER_SET[maxOutputTokens.level]
		? maxOutputTokens.value
		: maxOutputTokens.level === "server" && input.serverDeclared.kind === "discovered"
			? input.serverDeclared.defaultMaxTokens
			: guessedMaxTokensDefault(maxOutputTokens.value);

	const fields: Record<string, EffectiveCapabilityField> = {
		context_length: contextLength,
		max_input_tokens: maxInputTokens,
		max_output_tokens: maxOutputTokens,
		supports_function_calling: booleanField("supports_function_calling"),
		supports_vision: booleanField("supports_vision"),
		supports_reasoning: booleanField("supports_reasoning"),
		supports_audio_input: booleanField("supports_audio_input"),
	};
	// Underscore names are skipped like the parse skips them, which keeps a hostile own "__proto__" key in a server
	// baseline out of the result object.
	const openNames = new Set<string>([
		...Object.keys(overrides.fields),
		...Object.keys(overrides.fallbackFields),
		...Object.keys(serverValues),
	]);
	for (const name of openNames) {
		if (isCapabilityFieldName(name) || name.startsWith("_")) {
			continue;
		}
		const resolved = resolveField(capabilityField(overrides.fields, name), lowerFor(name));
		if (resolved !== undefined) {
			fields[name] = resolved;
		}
	}

	return {
		fields: fields as EffectiveCapabilityFields,
		defaultMaxTokens,
		...(overrides.directive !== undefined ? { directive: overrides.directive } : {}),
		diagnostics: overrides.diagnostics,
	};
}
