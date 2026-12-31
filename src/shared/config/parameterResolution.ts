/**
 * The single owner of the models.parameters resolution.
 * Pure, so the request path and the dashboard's effective-values inspector run the one implementation; the equivalence
 * property suite pins that against buildRequestBody.
 *
 *   Runtime options and the picker configuration -> override later, on the request path only - except for `_force`d
 *                                                   fields, which beat both (forced entry over forced global, key by
 *                                                   key)
 */

import { type Endpoint, PROVIDER_OWNED_KEYS } from "./endpoints";
import type { ModelRecordMap } from "./modelMatcher";
import type {
	ParsedRecord,
	PickerMenuOptions,
	PickerMenus,
	RecordChainResolution,
	RecordDiagnostic,
	RecordLayer,
} from "./recordResolution";
import {
	canonicalFieldKey,
	FIM_TEMPLATE_DIRECTIVE,
	FORCE_DIRECTIVE,
	isFimTemplateValue,
	lintRecordMap,
	PICKER_DIRECTIVE,
	parseMarkingDirective,
	parsePickerDirective,
	parseSharedDirectives,
	resolveRecordChain,
	SERVED_PICKER_MENUS,
	wrongTypeDirectives,
} from "./recordResolution";

export type { ModelRecordMap } from "./modelMatcher";

/**
 * Cap on the fallback max_tokens when neither runtime options nor configured model parameters set one and the model's
 * output limit is a guess rather than declared; applied where the limit is derived (guessedMaxTokensDefault).
 */
export const DEFAULT_MAX_TOKENS_CAP = 4096;

export type ModelParametersRecord = ModelRecordMap;

type ParameterSkipReason = "underscore" | "provider-owned";

/**
 * Underscore-prefixed keys are internal on every source (VS Code injects them into modelOptions; extension directives
 * live there in user configuration); the endpoint's provider-owned keys (PROVIDER_OWNED_KEYS) cannot be overridden.
 */
function parameterSkipReason(key: string, endpoint: Endpoint): ParameterSkipReason | undefined {
	if (key.startsWith("_")) {
		return "underscore";
	}
	if (PROVIDER_OWNED_KEYS[endpoint].has(key)) {
		return "provider-owned";
	}
	return undefined;
}

/**
 * The request body: the endpoint's owned fields plus every user key parameterSkipReason lets through, each source in
 * turn so a later one wins a shared key. An absent source adds nothing. Both body builders run this one loop, so the
 * drop rules and the inspector's sent/not-sent rows cannot disagree.
 */
export function passThroughParameters(
	owned: Readonly<Record<string, unknown>>,
	endpoint: Endpoint,
	...sources: readonly (Readonly<Record<string, unknown>> | undefined)[]
): Record<string, unknown> {
	const body: Record<string, unknown> = { ...owned };
	for (const source of sources) {
		for (const [key, value] of Object.entries(source ?? {})) {
			if (parameterSkipReason(key, endpoint) === undefined) {
				body[key] = value;
			}
		}
	}
	return body;
}

/**
 * The record editors' force checkboxes consult this too, so the editor and the wire cannot disagree about
 * forceability.
 */
export function isForceableParameter(key: string): boolean {
	// max_tokens is the one owned key that is user-settable, so it alone escapes the refusal.
	if (key === "max_tokens") {
		return true;
	}

	// A record knows no model, so a key ANY endpoint owns is refused: a record never forces a key one endpoint owns.
	const ownedSomewhere = Object.values(PROVIDER_OWNED_KEYS).some((owned) => owned.has(key));
	return !key.startsWith("_") && !ownedSomewhere;
}

const WRONG_TYPE_DIRECTIVES = wrongTypeDirectives("parameters");

export type ParameterConfigLayer = RecordLayer;

export interface ParameterDiagnostic extends RecordDiagnostic {
	readonly layer: ParameterConfigLayer;
}

/**
 * A record's `_picker` directive as spelled: the host-shown menus it declares usably and the names it spelled unusably,
 * or no object at all. Either way the spelling owns the outcome for its names at resolution, so a typo never reaches
 * past to another layer's menu (the `_fim_template` rule).
 */
type ParsedPickerDirective =
	| { readonly kind: "menus"; readonly menus: PickerMenus; readonly invalidMenus: readonly string[] }
	| { readonly kind: "malformed" };

/**
 * `fimTemplateDeclared` marks that the record SPELLED the directive at all, valid or not: an invalid spelling must
 * suppress a broader layer's template (falling back to the native prompt+suffix body, as documented) rather than
 * silently reaching past to it.
 */
export interface ParsedParameterRecord extends ParsedRecord {
	readonly fimTemplate?: string | undefined;
	readonly fimTemplateDeclared?: true;
	/** The record's `_picker` directive; absent when the record spells none. */
	readonly picker?: ParsedPickerDirective;
}

/** The diagnostic key of one dropped `_picker` menu; pickerMenuOfDiagnosticKey reads the name back off it. */
function pickerMenuDiagnosticKey(menu: string): string {
	return `${PICKER_DIRECTIVE}.${menu}`;
}

/** The menu name a `_picker.<menu>` diagnostic key carries, or undefined for any other key. */
export function pickerMenuOfDiagnosticKey(key: string): string | undefined {
	const prefix = `${PICKER_DIRECTIVE}.`;
	return key.startsWith(prefix) ? key.slice(prefix.length) : undefined;
}

/** The wire name of the output cap per endpoint: a configured max_tokens goes out under it (the max_tokens exception). */
export const OUTPUT_CAP_FIELD: Readonly<Record<Endpoint, string>> = {
	chat: "max_tokens",
	responses: "max_output_tokens",
};

/**
 * What one picker choice puts on the wire for an endpoint, given the `_force`d fields that beat it: `sent` holds the
 * keys that pass through plus a numeric `max_tokens`, spelled under the endpoint's cap name since it feeds the cap
 * (resolveMaxTokens); `forced` names the keys a forced record field wins over; `ignored` names every other owned or
 * underscore key. The schema's option descriptions and the inspector both read this, so neither can describe a value
 * the request drops or overrides.
 */
export function pickerChoiceWire(
	params: Readonly<Record<string, unknown>>,
	endpoint: Endpoint,
	forcedParams: Readonly<Record<string, unknown>>
): { sent: Readonly<Record<string, unknown>>; forced: readonly string[]; ignored: readonly string[] } {
	const sent: Record<string, unknown> = {};
	const forced: string[] = [];
	const ignored: string[] = [];
	for (const [key, value] of Object.entries(params)) {
		const cap = key === "max_tokens" && typeof value === "number";
		// A forced cap wins only as a number, the rule resolveMaxTokens applies; any other forced field wins as is.
		const forcedOver = cap ? typeof forcedParams.max_tokens === "number" : Object.hasOwn(forcedParams, key);
		const wireKey = cap ? OUTPUT_CAP_FIELD[endpoint] : key;
		if (!cap && parameterSkipReason(key, endpoint) !== undefined) {
			ignored.push(key);
		} else if (forcedOver) {
			forced.push(wireKey);
		} else {
			sent[wireKey] = value;
		}
	}
	return { sent, forced, ignored };
}

/**
 * The vocabulary stays open, so every non-underscore key passes through; unknown underscore keys are silently ignored
 * for forward compatibility.
 */
export function parseParameterRecord(record: Readonly<Record<string, unknown>>): ParsedParameterRecord {
	const fields: Record<string, unknown> = {};
	for (const [key, value] of Object.entries(record)) {
		// Underscore keys are directives or reserved, never fields - which also keeps a hostile own "__proto__" key
		// (JSON.parse can produce one) out of every merge below.
		if (!key.startsWith("_")) {
			fields[canonicalFieldKey("parameters", key)] = value;
		}
	}

	const force = parseMarkingDirective(record, FORCE_DIRECTIVE, fields, {
		allows: isForceableParameter,
		refusalKind: "unforceable-key",
	});
	const diagnostics: Omit<RecordDiagnostic, "recordKey">[] = [...force.diagnostics];

	let fimTemplate: string | undefined;
	let fimTemplateDeclared = false;
	if (Object.hasOwn(record, FIM_TEMPLATE_DIRECTIVE)) {
		fimTemplateDeclared = true;
		const value = record[FIM_TEMPLATE_DIRECTIVE];
		if (isFimTemplateValue(value)) {
			fimTemplate = value;
		} else {
			diagnostics.push({ kind: "invalid-directive", key: FIM_TEMPLATE_DIRECTIVE });
		}
	}

	let picker: ParsedPickerDirective | undefined;
	if (Object.hasOwn(record, PICKER_DIRECTIVE)) {
		const parsed = parsePickerDirective(record[PICKER_DIRECTIVE]);
		// One diagnostic per menu dropped, keyed `_picker.<menu>` so the inspector can name it: unusable, or well
		// formed but not shown by the host. A directive that is no object at all is one diagnostic under the bare name.
		if (parsed === undefined) {
			picker = { kind: "malformed" };
			diagnostics.push({ kind: "invalid-directive", key: PICKER_DIRECTIVE });
		} else {
			const served: Record<string, PickerMenuOptions> = {};
			for (const [menu, options] of Object.entries(parsed.menus)) {
				if (SERVED_PICKER_MENUS.has(menu)) {
					served[menu] = options;
				} else {
					diagnostics.push({ kind: "unsupported-menu", key: pickerMenuDiagnosticKey(menu) });
				}
			}
			for (const menu of parsed.invalidMenus) {
				diagnostics.push({ kind: "invalid-directive", key: pickerMenuDiagnosticKey(menu) });
			}
			picker = { kind: "menus", menus: served, invalidMenus: parsed.invalidMenus };
		}
	}

	for (const directive of WRONG_TYPE_DIRECTIVES) {
		if (Object.hasOwn(record, directive)) {
			diagnostics.push({ kind: "wrong-record-type", key: directive });
		}
	}

	const shared = parseSharedDirectives(record, fields);
	diagnostics.push(...shared.diagnostics);

	return {
		fields,
		inheritable: shared.inheritable,
		forced: force.marked,
		fallback: new Set(),
		inheritFrom: shared.inheritFrom,
		...(fimTemplate !== undefined ? { fimTemplate } : {}),
		...(fimTemplateDeclared ? { fimTemplateDeclared: true as const } : {}),
		...(picker !== undefined ? { picker } : {}),
		diagnostics,
	};
}

export function resolveParameterLayer(rawModelId: string, records: ModelRecordMap): RecordChainResolution {
	return resolveRecordChain(rawModelId, records, parseParameterRecord);
}

export function lintParameterRecords(records: ModelRecordMap): readonly RecordDiagnostic[] {
	return lintRecordMap(records, parseParameterRecord);
}

/**
 * An entry-layer ref always names the declared entry that owns the record (stamped by the projection), so a consumer
 * can never pair an entry value with the wrong label.
 */
export type ParameterSourceRef =
	| { readonly layer: "global"; readonly key: string }
	| { readonly layer: "entry"; readonly key: string; readonly entryLabel: string };

/** A lower-precedence layer's value for a key some higher layer won. */
export type ShadowedParameterValue = ParameterSourceRef & { readonly value: unknown };

interface ResolvedSourceRef {
	readonly layer: ParameterConfigLayer;
	/** The record key whose literal field carries the value (the place to edit it). */
	readonly key: string;
}

/** One picker menu as the request path and the inspector see it: its options and the record that declared it. */
export interface ResolvedPickerMenu {
	readonly options: PickerMenuOptions;
	readonly source: ResolvedSourceRef;
}

interface ResolvedParameterSource {
	readonly source: ResolvedSourceRef;
	/**
	 * Present exactly when the winning layer's record did not write the field itself: it inherited it from source.key,
	 * and this names that winning record (never equal to source.key by construction).
	 */
	readonly inheritedBy?: string;
	readonly shadowed: readonly (ResolvedSourceRef & { readonly value: unknown })[];
	/** Present exactly when the value's source record `_force`-marks this key. */
	readonly forced?: true;
}

export interface ResolveModelParametersInput {
	readonly rawModelId: string;
	/** The models.parameters setting as the request path reads it (normalizeModelParameters output). */
	readonly globalParameters: ModelParametersRecord;
	/** The declared server entry's own record, when the request routes through one. */
	readonly entryParameters?: ModelParametersRecord | undefined;
}

export interface ResolvedModelParameters {
	/**
	 * The effective configured merge: each layer's resolved chain view, entry over global key by key, then the forced
	 * winners on top (a globally forced key beats an unforced entry value). Underscore keys never appear.
	 */
	readonly params: Record<string, unknown>;
	/**
	 * The forced values, entry over global key by key; always a subset of `params` (same values). The body builders
	 * re-apply them ABOVE runtime options and the picker configuration.
	 */
	readonly forcedParams: Readonly<Record<string, unknown>>;
	/** Attribution per merged key; every own key of `params` has an entry. */
	readonly sources: ReadonlyMap<string, ResolvedParameterSource>;
	/**
	 * The winning `_fim_template`, entry layer over global (a directive belongs to a layer's WINNING record only, never
	 * inherited - the capability side's `_openrouter_model` rule).
	 *
	 * The ONE parameters-record value the /completions path reads; the chat request path ignores it.
	 *   the parse captures only usable templates -> Valid by construction
	 */
	readonly fimTemplate?: string | undefined;
	/**
	 * The host-shown `_picker` menus, keyed by menu name: each layer's WINNING record's (never inherited, like every
	 * directive), an entry menu replacing the global one of its name. An entry menu spelled unusably removes the global
	 * one of its name, and an entry directive that is no object removes them all: a typo never reaches past to the other
	 * layer (the `_fim_template` rule).
	 */
	readonly picker: ReadonlyMap<string, ResolvedPickerMenu>;
	/** Matcher, directive, and `_force` problems in the matching records, attributed to their layer. */
	readonly diagnostics: readonly ParameterDiagnostic[];
}

/** The two layers' winning menus, global first; see ResolvedModelParameters.picker for what an entry spelling removes. */
function resolvePickerMenus(
	global: RecordChainResolution,
	entry: RecordChainResolution
): ReadonlyMap<string, ResolvedPickerMenu> {
	const menus = new Map<string, ResolvedPickerMenu>();
	for (const [layer, resolution] of [
		["global", global],
		["entry", entry],
	] as const) {
		const winner = resolution.winner as ParsedParameterRecord | undefined;
		if (winner?.picker === undefined || resolution.winnerKey === undefined) {
			continue;
		}
		if (winner.picker.kind === "malformed") {
			menus.clear();
			continue;
		}
		for (const menu of winner.picker.invalidMenus) {
			menus.delete(menu);
		}
		for (const [menu, options] of Object.entries(winner.picker.menus)) {
			menus.set(menu, { options, source: { layer, key: resolution.winnerKey } });
		}
	}
	return menus;
}

export function resolveModelParameters(input: ResolveModelParametersInput): ResolvedModelParameters {
	const { rawModelId, globalParameters, entryParameters } = input;
	const global = resolveParameterLayer(rawModelId, globalParameters);
	const entry = resolveParameterLayer(rawModelId, entryParameters ?? {});

	const params: Record<string, unknown> = {};
	const forcedParams: Record<string, unknown> = {};
	const sources = new Map<string, ResolvedParameterSource>();

	const attribution = (
		layer: ParameterConfigLayer,
		resolution: RecordChainResolution,
		name: string
	): { source: ResolvedSourceRef; inheritedBy?: string } => {
		const field = resolution.fields.get(name);
		const sourceKey = field?.sourceKey ?? resolution.winnerKey ?? "";
		return {
			source: { layer, key: sourceKey },
			...(field !== undefined && resolution.winnerKey !== undefined && field.sourceKey !== resolution.winnerKey
				? { inheritedBy: resolution.winnerKey }
				: {}),
		};
	};

	for (const [name, field] of global.fields) {
		params[name] = field.value;
		sources.set(name, {
			...attribution("global", global, name),
			shadowed: [],
			...(field.forced ? { forced: true as const } : {}),
		});
	}

	for (const [name, field] of entry.fields) {
		const globalField = global.fields.get(name);
		// A key only the global layer forces keeps the global attribution: its forced value beats the unforced entry
		// value on the wire.
		if (globalField?.forced && !field.forced) {
			const existing = sources.get(name);
			if (existing !== undefined) {
				sources.set(name, {
					...existing,
					shadowed: [{ layer: "entry", key: field.sourceKey, value: field.value }],
				});
			}
			continue;
		}
		params[name] = field.value;
		sources.set(name, {
			...attribution("entry", entry, name),
			shadowed:
				globalField !== undefined ? [{ layer: "global", key: globalField.sourceKey, value: globalField.value }] : [],
			...(field.forced ? { forced: true as const } : {}),
		});
	}

	// Forced fields can never be underscore keys: parseParameterRecord bars them.
	for (const [name, field] of global.fields) {
		if (field.forced) {
			forcedParams[name] = field.value;
		}
	}
	for (const [name, field] of entry.fields) {
		if (field.forced) {
			forcedParams[name] = field.value;
		}
	}
	for (const [key, value] of Object.entries(forcedParams)) {
		params[key] = value;
	}

	const diagnostics: ParameterDiagnostic[] = [
		...entry.diagnostics.map((d) => ({ ...d, layer: "entry" as const })),
		...global.diagnostics.map((d) => ({ ...d, layer: "global" as const })),
	];

	const entryWinner = entry.winner as ParsedParameterRecord | undefined;
	const globalWinner = global.winner as ParsedParameterRecord | undefined;
	// An entry winner that SPELLED the directive owns the outcome outright: a valid template applies, an invalid one
	// suppresses the global layer's (the documented invalid-means-native rule).
	const fimTemplate = entryWinner?.fimTemplateDeclared === true ? entryWinner.fimTemplate : globalWinner?.fimTemplate;

	return {
		params,
		forcedParams,
		sources,
		...(fimTemplate !== undefined ? { fimTemplate } : {}),
		picker: resolvePickerMenus(global, entry),
		diagnostics,
	};
}

export type MaxTokensSource = "forced" | "runtime" | "picker" | "configured" | "limit" | "capped";

export interface OutputLimits {
	readonly maxOutputTokens: number;
	/** See LiteLLMModelMetadataBase.defaultMaxTokens (groupModels.ts). */
	readonly defaultMaxTokens: number;
}

export interface ResolveMaxTokensInput extends OutputLimits {
	/** The merged forced parameters' max_tokens, untyped: only a number counts. Beats even runtime options. */
	readonly forcedMaxTokens?: unknown;
	/** options.modelOptions?.max_tokens, untyped: only a number counts. */
	readonly runtimeMaxTokens: unknown;
	/** The picker choice's max_tokens, untyped: only a number counts. */
	readonly pickerMaxTokens: unknown;
	/** The merged configured parameters' max_tokens, untyped: only a number counts. */
	readonly configuredMaxTokens: unknown;
}

/**
 * The one home of the max_tokens fallback chain: forced, runtime, picker, configured, then the decided default. The
 * fallback is the default as-is; the two source names only tell the inspector whether that default is the advertised
 * limit itself or the cap under a guessed one.
 */
export function resolveMaxTokens(input: ResolveMaxTokensInput): { value: number; source: MaxTokensSource } {
	if (typeof input.forcedMaxTokens === "number") {
		return { value: input.forcedMaxTokens, source: "forced" };
	}
	if (typeof input.runtimeMaxTokens === "number") {
		return { value: input.runtimeMaxTokens, source: "runtime" };
	}
	if (typeof input.pickerMaxTokens === "number") {
		return { value: input.pickerMaxTokens, source: "picker" };
	}
	if (typeof input.configuredMaxTokens === "number") {
		return { value: input.configuredMaxTokens, source: "configured" };
	}
	return {
		value: input.defaultMaxTokens,
		source: input.defaultMaxTokens < input.maxOutputTokens ? "capped" : "limit",
	};
}

export interface EffectiveParameterRow {
	readonly name: string;
	readonly value: unknown;
	/** Whether the request body carries this key; false rows carry their reason. */
	readonly sent: boolean;
	readonly skipReason?: ParameterSkipReason | undefined;
	readonly source: ParameterSourceRef;
	/** Present when the winning record inherited the value from source.key; names that winning record. */
	readonly inheritedBy?: string | undefined;
	readonly shadowed: readonly ShadowedParameterValue[];
	/** Present exactly when `_force` marks this key: the value beats runtime options and the picker. */
	readonly forced?: true;
}

/** The inspector's max_tokens derivation. Runtime options and picks are unknowable ahead of a request, so neither source appears here. */
export interface ProjectedMaxTokens {
	readonly value: number;
	readonly source: Exclude<MaxTokensSource, "runtime" | "picker">;
	/** Which layer set the value; present exactly when source is "configured" or "forced". */
	readonly configuredSource?: ParameterSourceRef | undefined;
}

export interface EffectiveParametersInput extends OutputLimits {
	readonly rawModelId: string;
	readonly globalParameters: ModelParametersRecord;
	/** The model's resolved endpoint capability: it picks the owned set that reads as not-sent. */
	readonly endpoint: Endpoint;
	/**
	 * The declared entry's record together with its label: entry-layer refs carry the label, so the two travel as one.
	 */
	readonly entry?: { readonly label: string; readonly parameters: ModelParametersRecord } | undefined;
}

/** One `_picker` menu as the inspector lists it: every option with what it puts on the wire (pickerChoiceWire), and the declaring record. */
export interface PickerMenuRow {
	readonly menu: string;
	readonly options: readonly {
		readonly option: string;
		readonly params: Readonly<Record<string, unknown>>;
		readonly forced: readonly string[];
		readonly ignored: readonly string[];
	}[];
	readonly source: ParameterSourceRef;
}

export interface EffectiveParametersProjection {
	/** Configured parameters matching the model, sent and not-sent alike, sorted by name. */
	readonly rows: readonly EffectiveParameterRow[];
	/** The `_picker` menus in application order (see ResolvedModelParameters.picker). */
	readonly picker: readonly PickerMenuRow[];
	readonly maxTokens: ProjectedMaxTokens;
	/** The owned set the rows were classified under; the inspector's cap name and always-sent list follow it. */
	readonly endpoint: Endpoint;
	readonly diagnostics: readonly ParameterDiagnostic[];
}

/**
 * The NAIVE side of the seed-pinned equivalence property (src/test/shared/config/parameterResolution.property.test.ts),
 * not dead code.
 */
export function projectEffectiveParameters(input: EffectiveParametersInput): EffectiveParametersProjection {
	return projectResolvedParameters(
		resolveModelParameters({
			rawModelId: input.rawModelId,
			globalParameters: input.globalParameters,
			entryParameters: input.entry?.parameters,
		}),
		{
			maxOutputTokens: input.maxOutputTokens,
			defaultMaxTokens: input.defaultMaxTokens,
		},
		input.endpoint,
		input.entry?.label
	);
}

/**
 * The projection over an already-resolved merge: what the params inspector renders when the resolution comes from the
 * shared flat table (the SAME cache requests read). `endpoint` picks the owned set that reads as not-sent.
 *
 * `entryLabel` must be present whenever the resolution used entry parameters; it is stamped onto every entry-layer ref.
 *   projectEffectiveParameters delegates here -> the two paths cannot diverge
 */
export function projectResolvedParameters(
	resolved: ResolvedModelParameters,
	limits: OutputLimits,
	endpoint: Endpoint,
	entryLabel?: string
): EffectiveParametersProjection {
	const sourceRef = (ref: ResolvedSourceRef): ParameterSourceRef => {
		if (ref.layer === "global") {
			return { layer: "global", key: ref.key };
		}
		if (entryLabel === undefined) {
			// Unreachable through the sanctioned callers: entry parameters and their entry's label travel together
			// (EntryParametersResolution).
			throw new Error("entry-layer parameter resolved without an entry label");
		}
		return { layer: "entry", key: ref.key, entryLabel };
	};
	const configuredMaxTokens = resolved.params.max_tokens;
	const maxTokensConfigured = typeof configuredMaxTokens === "number";

	const rows: EffectiveParameterRow[] = [];
	for (const [name, value] of Object.entries(resolved.params)) {
		if (name === "max_tokens" && maxTokensConfigured) {
			continue;
		}
		const attribution = resolved.sources.get(name);
		if (attribution === undefined) {
			continue; // Unreachable: resolveModelParameters attributes every merged key.
		}
		const skipReason = parameterSkipReason(name, endpoint);
		rows.push({
			name,
			value,
			sent: skipReason === undefined,
			...(skipReason !== undefined ? { skipReason } : {}),
			source: sourceRef(attribution.source),
			...(attribution.inheritedBy !== undefined ? { inheritedBy: attribution.inheritedBy } : {}),
			shadowed: attribution.shadowed.map((shadow) => ({ ...sourceRef(shadow), value: shadow.value })),
			...(attribution.forced === true ? { forced: true } : {}),
		});
	}
	rows.sort((a, b) => a.name.localeCompare(b.name));

	const resolvedMax = resolveMaxTokens({
		forcedMaxTokens: resolved.forcedParams.max_tokens,
		runtimeMaxTokens: undefined,
		pickerMaxTokens: undefined,
		configuredMaxTokens,
		...limits,
	});
	const configuredSource = maxTokensConfigured ? resolved.sources.get("max_tokens")?.source : undefined;
	const maxTokens: ProjectedMaxTokens = {
		value: resolvedMax.value,
		// resolveMaxTokens never answers "runtime" or "picker" for the undefined inputs above.
		source: resolvedMax.source as Exclude<MaxTokensSource, "runtime" | "picker">,
		...(configuredSource !== undefined ? { configuredSource: sourceRef(configuredSource) } : {}),
	};

	const picker: PickerMenuRow[] = [...resolved.picker.entries()].map(([menu, declared]) => ({
		menu,
		options: Object.entries(declared.options).map(([option, params]) => {
			const wire = pickerChoiceWire(params, endpoint, resolved.forcedParams);
			return { option, params: wire.sent, forced: wire.forced, ignored: wire.ignored };
		}),
		source: sourceRef(declared.source),
	}));

	return { rows, picker, maxTokens, endpoint, diagnostics: resolved.diagnostics };
}
