/**
 *   The model inspector -> ONE read-only slide-over per model row, sectioned Parameters / Capabilities / Pricing
 *   request/response-fed -> readModelParameters and readModelCapabilities, re-posted per state push
 *   the extension -> resolves both through the SAME machinery the request path and registration read
 *   no resolver logic or catalog data -> live in the webview
 *
 *   the winner       -> at full strength
 *   beaten values    -> struck out beneath it
 *   a loser must not read - or announce - as a peer
 *                    -> struck out beneath it
 *   provenance is not severity; the two must never share a color
 *                    -> one neutral badge
 *   Sections         -> never collapse
 */

import * as l10n from "@vscode/l10n";
import type { ReactNode } from "react";
import { Fragment, useEffect, useRef } from "react";
import type { ResponseFor } from "../../dashboard/endpoints";
import { capabilityList } from "../../dashboard/modelFilters";
import { formatJsonValue } from "../../dashboard/presenters";
import type { DashboardModel } from "../../dashboard/viewModels";
import {
	bareCapabilityText,
	COST_CAPABILITY_FIELDS,
	capabilityDisplayLabel,
	costUnitLabel,
	formatCostPerMillion,
	isCostCapabilityField,
	isTokenCapabilityField,
	parameterCountText,
} from "../../shared/config/capabilityDisplay";
import type {
	CapabilityDiagnostic,
	CapabilityJsonValue,
	CapabilityLevel,
	EffectiveCapabilities,
	EffectiveCapabilityField,
	ShadowedCapabilityValue,
} from "../../shared/config/capabilityResolution";
import { CONSUMED_CAPABILITY_FIELDS, capabilityField, isUserSetLevel } from "../../shared/config/capabilityResolution";
import { DEFAULT_ENDPOINT, type Endpoint, endpointOrDefault } from "../../shared/config/endpoints";
import type {
	EffectiveParameterRow,
	ParameterDiagnostic,
	ParameterSourceRef,
	PickerMenuRow,
	ProjectedMaxTokens,
	ShadowedParameterValue,
} from "../../shared/config/parameterResolution";
import {
	DEFAULT_MAX_TOKENS_CAP,
	OUTPUT_CAP_FIELD,
	pickerMenuOfDiagnosticKey,
} from "../../shared/config/parameterResolution";
import {
	FALLBACK_DIRECTIVE,
	FIM_TEMPLATE_DIRECTIVE,
	PICKER_DIRECTIVE,
	REASONING_EFFORT_MENU_KEY,
} from "../../shared/config/recordResolution";
import { DOCS_LINK_CAPS_INSPECTOR, DOCS_LINK_PARAMS_INSPECTOR } from "./docsLinks";
import { HoverTip } from "./help";
import { helpCapsInspector, helpParamsInspector } from "./helpText";
import { useRpc } from "./hooks";
import { tupleKey } from "./keys";
import { formatTokens } from "./models";
import type { MarkView, ProvenanceView } from "./provenance";
import {
	approxWidthCh,
	CellMarks,
	capabilityCellProvenance,
	capabilityProvenance,
	forceWord,
	Mark,
	Provenance,
	parameterCellProvenance,
	parameterProvenance,
} from "./provenance";
import { RecordChainFigure } from "./recordChain";
import { SlideOver } from "./slideOver";
import { AbsentDatum } from "./ui/absent";
import { Badge } from "./ui/badge";
import { Button } from "./ui/button";
import { Section, sectionId } from "./ui/section";

export type ModelParametersResponse = ResponseFor<"readModelParameters">;

export type ModelCapabilitiesResponse = ResponseFor<"readModelCapabilities">;

/** The panel's addressable sections; the Diagnostics table's jump links land on one. */
export type InspectorSection = "params" | "caps";

const SECTION_ID: Record<InspectorSection, string> = {
	params: "inspector-params",
	caps: "inspector-caps",
};

function skipReasonText(reason: "underscore" | "provider-owned"): string {
	return reason === "underscore"
		? l10n.t("Keys starting with _ are directives - instructions to the extension, never sent.")
		: l10n.t("A request field the extension owns on this model's endpoint: it never sends an override.");
}

/**
 * One parameter-record problem as prose, the capability side's diagnostics idiom: classifications and the offending
 * keys, never values.
 */
function parameterDiagnosticText(diagnostic: ParameterDiagnostic): string {
	const where =
		diagnostic.layer === "entry"
			? l10n.t("server entry key {0}", diagnostic.recordKey)
			: l10n.t("settings key {0}", diagnostic.recordKey);
	const pickerMenu = pickerMenuOfDiagnosticKey(diagnostic.key);
	switch (diagnostic.kind) {
		case "unforceable-key":
			return l10n.t(
				'"{0}" cannot be forced and its mark is skipped: fields the extension owns on any endpoint and _ keys stay extension-owned ({1})',
				diagnostic.key,
				where
			);
		case "invalid-matcher":
			return l10n.t(
				'"{0}" is not a valid matcher key and never matches: use an exact ID, a trailing-* glob, /regex/, or "*" ({1})',
				diagnostic.key,
				where
			);
		case "wrong-record-type":
			return l10n.t('"{0}" belongs to capability records and is ignored here ({1})', diagnostic.key, where);
		case "unknown-inherit-key":
			return l10n.t(
				'"_inherit_from" names "{0}", which is not a key of this record; the rest still applies ({1})',
				diagnostic.key,
				where
			);
		case "unsupported-menu":
			return l10n.t(
				'Menu "{0}" under _picker is ignored: VS Code\'s picker shows only the Thinking Effort menu today ({1})',
				pickerMenu ?? diagnostic.key,
				where
			);
		default:
			if (diagnostic.key === PICKER_DIRECTIVE) {
				return l10n.t('"{0}" must be an object of menus and is ignored ({1})', diagnostic.key, where);
			}
			if (pickerMenu !== undefined) {
				return l10n.t(
					'Menu "{0}" under _picker is ignored: a menu name is non-empty and not _-led, each option name is non-empty and never "default", and each option is an object ({1})',
					pickerMenu,
					where
				);
			}
			if (diagnostic.key === FIM_TEMPLATE_DIRECTIVE) {
				return l10n.t(
					'"{0}" must be a string carrying both the prefix and the suffix placeholder; inline completions use the native body instead ({1})',
					diagnostic.key,
					where
				);
			}
			// Deliberately "offending entries", not "ignored": the resolver salvages the valid names of a partly bad
			// list, so those stay applied.
			return l10n.t(
				'"{0}" must be true or a list of fields the record sets, e.g. ["temperature"]; offending entries are ignored ({1})',
				diagnostic.key,
				where
			);
	}
}

/** The request fields the extension itself writes, per endpoint; rendered as code, never prose. */
const ALWAYS_SENT_FIELDS: Readonly<Record<Endpoint, readonly string[]>> = {
	chat: ["model", "messages", "stream", "stream_options", OUTPUT_CAP_FIELD.chat],
	responses: ["model", "input", "stream", OUTPUT_CAP_FIELD.responses, "store", "include"],
};

function maxTokensParts(maxTokens: ProjectedMaxTokens): {
	value: number;
	source?: ProvenanceView;
	mark?: MarkView;
	reason?: string;
} {
	// No source, no badge: the projection can report a configured value whose layer it could not name, and minting a
	// settings badge for it would put the wrong layer on a value the server entry may well have set.
	const source = maxTokens.configuredSource === undefined ? undefined : parameterProvenance(maxTokens.configuredSource);
	const unattributed = l10n.t("set in configuration");
	switch (maxTokens.source) {
		case "forced":
			return {
				value: maxTokens.value,
				...(source === undefined ? { reason: unattributed } : { source }),
				mark: {
					word: forceWord(),
					detail: l10n.t("Overrides runtime options and the picker configuration; never clamped."),
				},
			};
		case "configured":
			return source === undefined
				? { value: maxTokens.value, reason: unattributed }
				: { value: maxTokens.value, source };
		case "limit":
			// "the model's", not "the server's" or "declared": a user record, a _fallback fill and a catalog guess already
			// under the cap all land here, so naming a source is a claim the panel cannot back up.
			return { value: maxTokens.value, reason: l10n.t("the model's output limit") };
		case "capped":
			return {
				value: maxTokens.value,
				reason: l10n.t("min({0}, model max) - a default, not declared", formatTokens(DEFAULT_MAX_TOKENS_CAP)),
			};
	}
}

/**
 * The resolution table's rows in vocabulary order: the core seven, then every consumed field the table owns. The cost
 * fields render under Pricing and supported_openai_params in its own block; a name the vocabulary does not carry lands
 * under Other fields.
 */
const TABLE_FIELD_ORDER: readonly string[] = Object.keys(CONSUMED_CAPABILITY_FIELDS).filter(
	(name) => !isCostCapabilityField(name) && name !== "supported_openai_params"
);

/**
 * PAIRED WITH the .res-col-value share in dashboard.css: move one and this moves too, or values clip with no
 * keyboard-reachable text. The threshold sits at the practical floor (~9ch at a 360px window), so any value the
 * ellipsis could touch carries the focusable HoverTip; short values stay plain text outside the Tab order.
 */
const VALUE_CLIP_CH = 8;

/** `numeric` earns right alignment - right-aligning a word only pushes it away from the name it belongs to. */
function ValueCell({ text, numeric = false, struck = false }: { text: string; numeric?: boolean; struck?: boolean }) {
	const body = struck ? <del>{text}</del> : text;
	return (
		// `num` is the stylesheet's existing name for a right-aligned numeric cell; a second name for one concept is
		// how a vocabulary rots.
		<td className={numeric ? "res-value num" : "res-value"}>
			{approxWidthCh(text) > VALUE_CLIP_CH ? (
				<HoverTip tip={text}>
					<span className="res-value-clip">{body}</span>
				</HoverTip>
			) : (
				body
			)}
		</td>
	);
}

/**
 * One capability name cell: consumed fields render localized labels with the wire key one focusable tip away (the label
 * hides the identifier a models.capabilities record needs).
 *
 *   An open field -> renders its raw wire key in monospace
 */
function FieldName({ name }: { name: string }) {
	const label = capabilityDisplayLabel(name);
	if (label !== undefined) {
		return (
			<HoverTip tip={name}>
				<span className="res-label">{label}</span>
			</HoverTip>
		);
	}
	const parts = name.split(/(?<=_)/);
	return (
		<code>
			{parts.map((part, index) =>
				index === 0 ? (
					part
				) : (
					// biome-ignore lint/suspicious/noArrayIndexKey: underscore positions are stable within one render
					<Fragment key={index}>
						<wbr />
						{part}
					</Fragment>
				)
			)}
		</code>
	);
}

/**
 * One capability value as the table shows it; everything outside the known kinds renders as compact JSON, truncated by
 * the stylesheet rather than chopped here.
 */
function formatValue(name: string, value: CapabilityJsonValue, currencySymbol: string): string {
	if (typeof value === "boolean") {
		return value ? l10n.t("yes") : l10n.t("no");
	}
	if (typeof value === "number") {
		if (isCostCapabilityField(name)) {
			return formatCostPerMillion(value, currencySymbol);
		}
		return isTokenCapabilityField(name) ? formatTokens(value) : String(value);
	}
	if (name === "supported_openai_params" && Array.isArray(value) && value.every((item) => typeof item === "string")) {
		// The count alone: the winning list renders in full in its own block (SupportedParamsBlock), one element per
		// name so boundaries survive without JSON quoting; shadowed lists stay count-only (their record holds the
		// value).
		return parameterCountText(value.length);
	}
	if (
		name === "reasoning_effort_levels" &&
		Array.isArray(value) &&
		value.length > 0 &&
		value.every((item) => typeof item === "string")
	) {
		// A user-written empty list (no levels) falls through to its JSON form rather than a blank cell.
		return value.join(", ");
	}
	return bareCapabilityText(name, value) ?? formatJsonValue(value);
}

/** <del> alone carries the semantics unevenly across screen readers, so the row opens with a clipped word. */
function ShadowedRow({
	value,
	numeric,
	source,
	mark,
}: {
	value: string;
	/**
	 * Right-aligned by the SHADOW's own type, not the winner's: pass-through values are unvalidated, so a string can
	 * lose to a number and should sit where its own kind sits.
	 */
	numeric?: boolean;
	source: ProvenanceView;
	mark?: MarkView | undefined;
}) {
	return (
		<tr className="res-shadow">
			<td className="res-name">
				<span className="visually-hidden">{l10n.t("Overridden value")}</span>
			</td>
			<ValueCell text={value} numeric={numeric === true} struck />
			<td className="res-source">
				<Provenance source={source} /> {mark !== undefined ? <Mark mark={mark} /> : null}
			</td>
		</tr>
	);
}

function ParamShadowedLine({ shadow }: { shadow: ShadowedParameterValue }) {
	return (
		<ShadowedRow
			value={formatJsonValue(shadow.value)}
			numeric={typeof shadow.value === "number"}
			source={parameterProvenance(shadow)}
		/>
	);
}

/**
 *   every visible layer word sits inside a badge -> A capability row's edit label names the LAYER
 */
function capabilityEditLabel(level: CapabilityLevel, key: string, serverLabel: string): string {
	return level === "entry" || level === "entry-fallback"
		? l10n.t('Edit in server entry "{0}"', serverLabel)
		: l10n.t('Edit record "{0}" in settings', key);
}

function RowEdit({ label, onClick }: { label: string; onClick: () => void }) {
	return (
		<Button
			variant="secondary"
			size="compact"
			className="row-edit [--btn-mx:-0.125rem] px-0.5 py-0"
			aria-label={label}
			onClick={onClick}
		>
			{l10n.t("edit")}
		</Button>
	);
}

function ParameterRow({
	row,
	onEditSource,
}: {
	row: EffectiveParameterRow;
	onEditSource?: ((source: ParameterSourceRef) => void) | undefined;
}) {
	const { source, marks } = parameterCellProvenance({
		layer: row.source.layer,
		key: row.source.key,
		forced: row.forced,
		inheritedBy: row.inheritedBy,
	});
	return (
		<>
			<tr className={row.sent ? undefined : "res-not-sent"}>
				<td className="res-name">{row.name}</td>
				<ValueCell text={formatJsonValue(row.value)} numeric={typeof row.value === "number"} />
				<td className="res-source">
					<Provenance source={source} /> <CellMarks marks={marks} />{" "}
					{row.skipReason !== undefined ? (
						<span className="mark-quiet">
							<HoverTip tip={skipReasonText(row.skipReason)}>
								<span>{l10n.t("not sent")}</span>
							</HoverTip>
						</span>
					) : null}
					{onEditSource !== undefined ? (
						<RowEdit
							label={
								row.source.layer === "entry"
									? l10n.t('Edit in server entry "{0}"', row.source.entryLabel)
									: l10n.t('Edit record "{0}" in settings', row.source.key)
							}
							onClick={() => onEditSource(row.source)}
						/>
					) : null}
				</td>
			</tr>
			{row.shadowed.map((shadow) => (
				<ParamShadowedLine key={tupleKey(shadow.layer, shadow.key)} shadow={shadow} />
			))}
		</>
	);
}

/** The runtime-options caveat, counting the menu choices and the forced rows the section shows. */
function runtimeCaveat(menusShown: boolean, forcedShown: boolean): string {
	if (menusShown) {
		return forcedShown
			? l10n.t("Overrides every table row and menu choice above except forced rows.")
			: l10n.t("Overrides every table row and menu choice above.");
	}
	return forcedShown
		? l10n.t("Overrides every table row above except forced rows.")
		: l10n.t("Overrides every table row above.");
}

/** What the Thinking Effort pick does here, per endpoint, and that a mapped level sends its mapping instead. */
function pickCaveat(endpoint: Endpoint, effortMapped: boolean): string {
	if (endpoint === "responses") {
		return effortMapped
			? l10n.t(
					"Overrides reasoning here, sent as reasoning.effort; a level the Thinking Effort menu maps sends its mapping instead."
				)
			: l10n.t("Overrides reasoning here, sent as reasoning.effort.");
	}
	return effortMapped
		? l10n.t("Overrides reasoning_effort here; a level the Thinking Effort menu maps sends its mapping instead.")
		: l10n.t("Overrides reasoning_effort here.");
}

/** The dropped keys of one mapped level, grouped by the reason the request drops them, each group under its own tip. */
function DroppedKeys({ ignored }: { ignored: readonly string[] }) {
	const groups = [
		{ reason: "underscore" as const, keys: ignored.filter((key) => key.startsWith("_")) },
		{ reason: "provider-owned" as const, keys: ignored.filter((key) => !key.startsWith("_")) },
	].filter((group) => group.keys.length > 0);
	return (
		<>
			{groups.map((group) => (
				<Fragment key={group.reason}>
					{" "}
					<span className="mark-quiet">
						<HoverTip tip={skipReasonText(group.reason)}>
							<span>{l10n.t("not sent: {0}", group.keys.join(", "))}</span>
						</HoverTip>
					</span>
				</Fragment>
			))}
		</>
	);
}

/**
 * One `_picker` menu beside the runtime caveat: what each level sends, with the record that declared the mapping. The
 * host shows one menu of ours today (SERVED_PICKER_MENUS), so the title is the picker's name for it. On a model that
 * shows no Thinking Effort menu the mapping is inactive and says so; its levels stay listed for editing.
 */
function PickerMenuNote({
	menu,
	active,
	onEditSource,
}: {
	menu: PickerMenuRow;
	active: boolean;
	onEditSource?: ((source: ParameterSourceRef) => void) | undefined;
}) {
	const sends = (params: Readonly<Record<string, unknown>>): string => {
		if (Object.keys(params).length === 0) {
			return active ? l10n.t("sends nothing") : l10n.t("would send nothing");
		}
		return active ? l10n.t("sends {0}", formatJsonValue(params)) : l10n.t("would send {0}", formatJsonValue(params));
	};
	return (
		<div className="picker-menu">
			<dt>{l10n.t("Thinking Effort menu")}</dt>
			<dd>
				<Provenance source={parameterProvenance(menu.source)} />{" "}
				{onEditSource !== undefined ? (
					<RowEdit
						label={
							menu.source.layer === "entry"
								? l10n.t('Edit in server entry "{0}"', menu.source.entryLabel)
								: l10n.t('Edit record "{0}" in settings', menu.source.key)
						}
						onClick={() => onEditSource(menu.source)}
					/>
				) : null}
				{active ? null : <div className="hint">{l10n.t("Inactive: this model shows no Thinking Effort menu.")}</div>}
				{menu.options.map(({ option, params, forced, ignored }) => (
					<div key={option} className="picker-option">
						<code>{option}</code> <span className="hint">{sends(params)}</span>
						{forced.length > 0 ? (
							<>
								{" "}
								<span className="mark-quiet">
									<HoverTip tip={l10n.t("A forced record field beats the mapped level.")}>
										<span>{l10n.t("forced wins: {0}", forced.join(", "))}</span>
									</HoverTip>
								</span>
							</>
						) : null}
						<DroppedKeys ignored={ignored} />
					</div>
				))}
				{active ? (
					<span className="hint">
						{l10n.t("A level not listed here goes out as the level itself, at the picker's precedence.")}
					</span>
				) : null}
			</dd>
		</div>
	);
}

function CapShadowedLine({
	name,
	shadow,
	currencySymbol,
}: {
	name: string;
	shadow: ShadowedCapabilityValue;
	currencySymbol: string;
}) {
	// A beaten value keeps its directive too: a fallback fill or a catalog match that lost still has to say WHY it was
	// in the running at all.
	const { source, mark } = capabilityProvenance(shadow.level, shadow.key);
	return (
		<ShadowedRow
			value={formatValue(name, shadow.value, currencySymbol)}
			numeric={typeof shadow.value === "number"}
			source={source}
			mark={mark}
		/>
	);
}

function FieldRow({
	name,
	field,
	serverLabel,
	currencySymbol,
	onEditField,
}: {
	name: string;
	field: EffectiveCapabilityField;
	/** Names the entry an entry-level row belongs to, for the jump's accessible label. */
	serverLabel: string;
	/** The configured cost prefix (usage.currencySymbol); the cost rows' values read it. */
	currencySymbol: string;
	onEditField?: ((level: CapabilityLevel, key: string) => void) | undefined;
}) {
	const { source, marks } = capabilityCellProvenance({
		level: field.level,
		key: field.key,
		inheritedBy: field.inheritedBy,
	});
	const editable =
		onEditField !== undefined &&
		field.key !== undefined &&
		(field.level === "entry" ||
			field.level === "global" ||
			field.level === "entry-fallback" ||
			field.level === "global-fallback");
	return (
		<>
			<tr>
				<td className="res-name">
					<FieldName name={name} />
				</td>
				<ValueCell text={formatValue(name, field.value, currencySymbol)} numeric={typeof field.value === "number"} />
				<td className="res-source">
					<Provenance source={source} /> <CellMarks marks={marks} />
					{editable ? (
						<RowEdit
							label={capabilityEditLabel(field.level, field.key ?? "", serverLabel)}
							onClick={() => onEditField?.(field.level, field.key ?? "")}
						/>
					) : null}
				</td>
			</tr>
			{field.shadowed.map((shadow) => (
				<CapShadowedLine
					key={tupleKey(shadow.level, shadow.key)}
					name={name}
					shadow={shadow}
					currencySymbol={currencySymbol}
				/>
			))}
		</>
	);
}

/** One capability-record diagnostic as prose; classifications and the offending keys, never values. */
function capabilityDiagnosticText(diagnostic: CapabilityDiagnostic): string {
	const where =
		diagnostic.layer === "entry"
			? l10n.t("server entry key {0}", diagnostic.recordKey)
			: l10n.t("settings key {0}", diagnostic.recordKey);
	switch (diagnostic.kind) {
		case "unrecognized-key":
			// Informational, not a problem: the field APPLIES as-is (open vocabulary); the extension-side advisory
			// filter already dropped hints with no evidence behind them, so a surviving one only says the key may be a
			// typo.
			return l10n.t(
				'"{0}" is not a field this extension knows; it is applied as an override as-is ({1})',
				diagnostic.key,
				where
			);
		case "invalid-value":
			return l10n.t('"{0}" has an invalid value and is ignored ({1})', diagnostic.key, where);
		case "invalid-matcher":
			return l10n.t(
				'"{0}" is not a valid matcher key and never matches: use an exact ID, a trailing-* glob, /regex/, or "*" ({1})',
				diagnostic.key,
				where
			);
		case "wrong-record-type":
			return l10n.t('"{0}" belongs to parameters records and is ignored here ({1})', diagnostic.key, where);
		case "unknown-inherit-key":
			return l10n.t(
				'"_inherit_from" names "{0}", which is not a key of this record; the rest still applies ({1})',
				diagnostic.key,
				where
			);
		case "unforceable-key":
		case "unsupported-menu":
		case "invalid-directive":
			//   the same diagnostic covers a malformed value and bad list entries -> `_fallback` gets its own copy
			//   bad list entries                                                   -> the valid ones still apply
			if (diagnostic.key === FALLBACK_DIRECTIVE) {
				return l10n.t(
					'"{0}" must be true or a list of fields the record sets, e.g. ["context_length"]; offending marks are ignored ({1})',
					diagnostic.key,
					where
				);
			}
			return l10n.t('"{0}" carries an invalid directive value and is ignored ({1})', diagnostic.key, where);
	}
}

/**
 * The output limit as a labelled fact, and nothing else: what the REQUEST does about it is conditional and belongs on
 * the max_tokens derivation line - stating it here too produced "capped at 4,096" directly under a max_tokens line
 * reading 10,000. A server level whose default sits under its value had a floor-filled contributor in its collapse.
 */
function outputLimitNote(capabilities: EffectiveCapabilities): string {
	const limit = capabilities.fields.max_output_tokens;
	if (isUserSetLevel(limit.level)) {
		return l10n.t("User-set.");
	}
	return limit.level === "server" && capabilities.defaultMaxTokens === limit.value
		? l10n.t("Server-declared.")
		: l10n.t("A default.");
}

/**
 * The column tracks are fixed shares carried by a colgroup, so every table aligns down the page and a long value clips
 * into its tip instead of shoving the badge column off the edge. The head names the columns once - a badge column
 * that never says "source" reads as decoration.
 */
function ResolutionTable({
	nameHead,
	valueHead,
	numericValues = false,
	children,
}: {
	nameHead: string;
	valueHead: string;
	/** Every value in the column is a number (the pricing table), so its head follows them to the right. */
	numericValues?: boolean;
	children: ReactNode;
}) {
	return (
		<table className="resolution">
			<colgroup>
				<col className="res-col-name" />
				<col className="res-col-value" />
				<col />
			</colgroup>
			<thead>
				<tr>
					<th>{nameHead}</th>
					<th className={numericValues ? "num" : undefined}>{valueHead}</th>
					<th>{l10n.t("Source")}</th>
				</tr>
			</thead>
			{children}
		</table>
	);
}

function Subhead({ title, meta, action }: { title: string; meta?: ReactNode; action?: ReactNode }) {
	return (
		<div className="inspector-subhead">
			<h5>{title}</h5>
			{meta !== undefined ? <span className="section-meta">{meta}</span> : null}
			{action}
		</div>
	);
}

/**
 * The Supported parameters block, in the PARAMETERS section (what the model accepts beside what we send) while staying
 * a capability on the wire. The list is nothing but quiet monospace names in columns: thirty pills are a wall, thirty
 * words are a list.
 */
function SupportedParamsBlock({
	fields,
	serverLabel,
	currencySymbol,
	onEditField,
}: {
	fields: EffectiveCapabilities["fields"];
	/** Names the entry an entry-level value belongs to, for the jump's accessible label. */
	serverLabel: string;
	/** Threaded so every capability value renders through the one formatter. */
	currencySymbol: string;
	onEditField?: ((level: CapabilityLevel, key: string) => void) | undefined;
}) {
	const field = capabilityField(fields, "supported_openai_params");
	if (field === undefined) {
		return null;
	}
	// Sorted for scanning: the wire order of supported_openai_params carries no meaning (it is a set), and 30 names are
	// findable only alphabetically. Code-unit sort - these are wire identifiers, not display text.
	const items = (
		Array.isArray(field.value) ? field.value.filter((item): item is string => typeof item === "string") : []
	).sort();
	const { source, marks } = capabilityCellProvenance({
		level: field.level,
		key: field.key,
		inheritedBy: field.inheritedBy,
	});
	const editable =
		onEditField !== undefined &&
		field.key !== undefined &&
		(field.level === "entry" ||
			field.level === "global" ||
			field.level === "entry-fallback" ||
			field.level === "global-fallback");
	return (
		<div className="supported-params">
			<Subhead
				title={l10n.t("Supported parameters")}
				meta={
					<>
						<span className="params-count">{parameterCountText(items.length)}</span> <Provenance source={source} />{" "}
						<CellMarks marks={marks} />
					</>
				}
				action={
					editable ? (
						<RowEdit
							label={capabilityEditLabel(field.level, field.key ?? "", serverLabel)}
							onClick={() => onEditField?.(field.level, field.key ?? "")}
						/>
					) : undefined
				}
			/>
			{field.shadowed.map((shadow) => (
				<p className="params-shadow" key={tupleKey(shadow.level, shadow.key)}>
					<span className="visually-hidden">{l10n.t("Overridden value")}</span>{" "}
					<del>{formatValue("supported_openai_params", shadow.value, currencySymbol)}</del>{" "}
					<Provenance source={capabilityProvenance(shadow.level, shadow.key).source} />
				</p>
			))}
			{items.length > 0 ? (
				<ul className="params-names" aria-label={l10n.t("Supported parameters")}>
					{items.map((item) => (
						<li key={item}>{item}</li>
					))}
				</ul>
			) : null}
		</div>
	);
}

function AbsentNote({ reason }: { reason: string }) {
	return (
		<AbsentDatum className="absent">
			<span>{reason}</span>
		</AbsentDatum>
	);
}

export function ModelInspector({
	model,
	stateSeq,
	currencySymbol,
	anchor,
	fallbackFocusId = sectionId("models"),
	onClose,
	onEditRecord,
	onEditEntry,
}: {
	model: DashboardModel;
	/** The configured cost prefix (usage.currencySymbol); every price on the panel renders through it. */
	currencySymbol: string;
	/**
	 * Bumped on every state push; the inspector re-requests both feeds so an open panel follows configuration
	 * edits.
	 */
	stateSeq: number;
	/** Which section the panel scrolls to on open (the Diagnostics jump links); absent, it opens at the top. */
	anchor?: InspectorSection | undefined;
	/**
	 * Where focus lands on close when the opener is gone; the overlay's owner names a visible element (the active
	 * tab).
	 */
	fallbackFocusId?: string;
	onClose: () => void;
	/** Jump into a global record editor: focus record `key` of `kind`, or create an exact-ID draft when `create`. */
	onEditRecord?: ((kind: "parameters" | "capabilities", key: string, create: boolean) => void) | undefined;
	/** Jump into a server entry's edit form (the owner of entry-layer values). */
	onEditEntry?: ((label: string) => void) | undefined;
}) {
	// The two feeds are two independent hook instances: each holds its own in-flight id, so a slow capabilities answer
	// never orphans a fast parameters one.
	const paramsRpc = useRpc("readModelParameters");
	const capsRpc = useRpc("readModelCapabilities");

	// One request pair per inspected model AND per state push: the push means the stores may have moved (a settings
	// edit, a discovery pass), and an open inspector must follow instead of showing the pre-edit values. A re-send
	// orphans the stale answer (latest wins inside the hook).
	const { scopeKey, rawId } = model;
	const sendParams = paramsRpc.send;
	const sendCaps = capsRpc.send;
	// biome-ignore lint/correctness/useExhaustiveDependencies: stateSeq is the deliberate re-request key (see above)
	useEffect(() => {
		sendParams({ scopeKey, rawId });
		sendCaps({ scopeKey, rawId });
	}, [scopeKey, rawId, stateSeq, sendParams, sendCaps]);

	const answeredParams = paramsRpc.data;
	const answeredCaps = capsRpc.data;
	const projection = answeredParams?.projection;
	const caps = answeredCaps?.capabilities;

	// The Diagnostics jump's landing: move focus once (the slide-over's first-field focus must not win, later re-runs
	// must not yank), then re-scroll as each answer lands - content filling in above the target moves it. Re-scrolls
	// stop FOR GOOD once both feeds answered once: a reader who scrolled away must not be yanked back by whatever
	// re-renders the panel minutes later.
	const paramsReady = answeredParams !== undefined;
	const capsReady = answeredCaps !== undefined;
	const anchorFocused = useRef(false);
	const anchorSettled = useRef(false);
	useEffect(() => {
		if (anchor === undefined || anchorSettled.current) {
			return;
		}
		const target = document.getElementById(sectionId(SECTION_ID[anchor]));
		if (target === null) {
			return;
		}
		if (!anchorFocused.current) {
			anchorFocused.current = true;
			target.focus();
		}
		target.scrollIntoView();
		if (paramsReady && capsReady) {
			anchorSettled.current = true;
		}
	}, [anchor, paramsReady, capsReady]);

	const editParamSource =
		onEditRecord === undefined
			? undefined
			: (source: ParameterSourceRef) => {
					if (source.layer === "entry") {
						onEditEntry?.(source.entryLabel);
					} else {
						onEditRecord("parameters", source.key, false);
					}
				};
	// The capability twin: entry-level values are owned by the entry's record (entry records apply only when labels
	// align, so the group's label addresses the entry), the rest by the named global capabilities record.
	const editCapField =
		onEditRecord === undefined
			? undefined
			: (level: CapabilityLevel, key: string) => {
					if (level === "entry" || level === "entry-fallback") {
						onEditEntry?.(model.serverLabel);
					} else {
						onEditRecord("capabilities", key, false);
					}
				};
	// A configured or forced max_tokens is real configuration even though it renders on the derivation line, not as a
	// row.
	const paramsEmpty =
		projection !== undefined &&
		projection.rows.length === 0 &&
		projection.picker.length === 0 &&
		projection.maxTokens.source !== "configured" &&
		projection.maxTokens.source !== "forced";
	// An inactive mapping (no Thinking Effort menu on this model) is listed for editing, never counted as a choice.
	const menusShown = projection !== undefined && projection.picker.length > 0 && model.reasoning;
	const effortMapped = projection?.picker.some((menu) => menu.menu === REASONING_EFFORT_MENU_KEY) === true;
	const forcedShown =
		projection !== undefined &&
		(projection.rows.some((row) => row.forced === true) || projection.maxTokens.source === "forced");
	const sentCount = projection === undefined ? 0 : projection.rows.filter((row) => row.sent).length;
	const maxTokens = projection === undefined ? undefined : maxTokensParts(projection.maxTokens);
	// The endpoint the whole section renders under: the projection's once it lands (its rows were classified under
	// it), before that the capability answer's, and before either the chat set.
	const capabilityEndpoint =
		caps === undefined ? DEFAULT_ENDPOINT : endpointOrDefault(capabilityField(caps.fields, "endpoint")?.value);
	const endpoint = projection?.endpoint ?? capabilityEndpoint;

	// The capability section partition over the resolved bag (open extras in code-unit order - wire identifiers).
	// Object.keys reads own properties only, and per-name reads go through capabilityField: a field named "toString"
	// must read from the bag, never Object.prototype.
	const present = new Set(caps === undefined ? [] : Object.keys(caps.fields));
	const capabilityNames = TABLE_FIELD_ORDER.filter((name) => present.has(name));
	const pricingNames = COST_CAPABILITY_FIELDS.filter((name) => present.has(name));
	const sectioned = new Set([...capabilityNames, ...pricingNames, "supported_openai_params"]);
	const extraNames = [...present].filter((name) => !sectioned.has(name)).sort();
	const advisories = caps === undefined ? [] : caps.diagnostics.filter((d) => d.kind === "unrecognized-key");
	const problems = caps === undefined ? [] : caps.diagnostics.filter((d) => d.kind !== "unrecognized-key");
	const capabilityChips = capabilityList(model);
	const fieldCount = capabilityNames.length + extraNames.length;

	return (
		<SlideOver labelledBy="model-inspector-title" fallbackFocusId={fallbackFocusId} onRequestClose={onClose}>
			<div className="model-inspector">
				<h3 id="model-inspector-title">{model.name}</h3>
				<p className="inspector-identity">
					{l10n.t({
						message: "{0} on {1}",
						args: [model.rawId, model.serverLabel],
						comment: ["{0} is a model ID, {1} is the server it is served from"],
					})}
				</p>
				{/* The token limits deliberately do NOT repeat here - the capabilities table below carries them with
				    provenance. */}
				<dl className="inspector-orientation">
					<dt>{l10n.t("Family")}</dt>
					<dd>
						<code>{model.family}</code>
					</dd>
					<dt>{l10n.t("Capabilities")}</dt>
					<dd>
						{capabilityChips.length > 0 ? (
							capabilityChips.map((cap) => (
								<Badge className="cap-chip" key={cap}>
									{cap}
								</Badge>
							))
						) : (
							<span className="hint">{l10n.t("none declared")}</span>
						)}
					</dd>
				</dl>
				<Section
					id={SECTION_ID.params}
					level={4}
					title={l10n.t("Parameters")}
					help={helpParamsInspector()}
					docs={{ href: DOCS_LINK_PARAMS_INSPECTOR, label: l10n.t("Open the effective-parameters guide") }}
					{...(sentCount > 0 ? { meta: sentCount === 1 ? l10n.t("1 sent") : l10n.t("{0} sent", sentCount) } : {})}
					actions={
						onEditRecord !== undefined ? (
							<Button
								variant="secondary"
								size="compact"
								className="section-action"
								disabled={answeredParams === undefined}
								onClick={() => {
									// Reuse the most specific matching global record when one exists; otherwise a fresh
									// draft keyed by the exact model ID.
									const key = answeredParams?.globalRecordKey;
									if (key !== undefined) {
										onEditRecord("parameters", key, false);
									} else {
										onEditRecord("parameters", model.rawId, true);
									}
								}}
							>
								{l10n.t("Configure parameters for this model")}
							</Button>
						) : undefined
					}
				>
					{answeredParams === undefined ? (
						<p className="hint" role="status">
							{l10n.t("Resolving parameters...")}
						</p>
					) : projection === undefined ? (
						<p className="hint" role="status">
							{l10n.t("The model list changed; close and reopen the inspector.")}
						</p>
					) : projection.rows.length > 0 ? (
						<ResolutionTable nameHead={l10n.t("Parameter")} valueHead={l10n.t("Value")}>
							<tbody>
								{projection.rows.map((row) => (
									<ParameterRow key={row.name} row={row} onEditSource={editParamSource} />
								))}
							</tbody>
						</ResolutionTable>
					) : paramsEmpty ? (
						<AbsentNote reason={l10n.t("No configured parameters match this model.")} />
					) : null}
					{projection !== undefined && projection.diagnostics.length > 0 ? (
						<div className="record-problems">
							<h5 className="hint">{l10n.t("Record problems")}</h5>
							<ul>
								{projection.diagnostics.map((diagnostic) => (
									<li key={tupleKey(diagnostic.layer, diagnostic.recordKey, diagnostic.kind, diagnostic.key)}>
										{parameterDiagnosticText(diagnostic)}
									</li>
								))}
							</ul>
						</div>
					) : null}
					{/* What the model accepts, right beside what we send. Still a capability on the wire, so it rides
					    the capability feed and renders as soon as THAT answer lands. */}
					{caps !== undefined ? (
						<SupportedParamsBlock
							fields={caps.fields}
							serverLabel={model.serverLabel}
							currencySymbol={currencySymbol}
							onEditField={editCapField}
						/>
					) : null}
					{maxTokens !== undefined ? (
						<p className="max-tokens">
							<code className="max-tokens-name">{OUTPUT_CAP_FIELD[endpoint]}</code>{" "}
							{/* Formatted like every other token count on the panel: the same number in two
							    renderings on one screen reads as two numbers. */}
							<span className="max-tokens-value">{formatTokens(maxTokens.value)}</span>{" "}
							{maxTokens.source !== undefined ? <Provenance source={maxTokens.source} /> : null}{" "}
							{maxTokens.mark !== undefined ? <Mark mark={maxTokens.mark} /> : null}
							{maxTokens.reason !== undefined ? <span className="hint">{maxTokens.reason}</span> : null}
						</p>
					) : null}
					{/* Fixed truth about the extension, not about this answer: the grid renders while the
					    projection is still in flight, because "Resolving parameters..." followed by nothing at all
					    reads as a section that failed to load. */}
					<dl className="inspector-notes">
						<div>
							<dt>{l10n.t("Always sent")}</dt>
							<dd>
								{/* Separated by real whitespace, not by the margin alone: without it a screen reader
								    reads one run-together token. */}
								{ALWAYS_SENT_FIELDS[endpoint].map((field, index) => (
									<Fragment key={field}>
										{index > 0 ? " " : null}
										<code>{field}</code>
									</Fragment>
								))}
							</dd>
						</div>
						{/* Its own row rather than a qualifier trailing the always-sent line: "tools" appeared twice on
						    that line, three words apart and in two registers, leaving the reader to work out which one
						    qualified which. */}
						<div>
							<dt>{l10n.t("Sent with tools")}</dt>
							<dd>
								<code>tools</code> <code>tool_choice</code>
							</dd>
						</div>
						{/* The menus sit above the runtime caveat, which names them: a choice loses to runtime options
						    and forced rows exactly as a table row does. */}
						{projection?.picker.map((menu) => (
							<PickerMenuNote key={menu.menu} menu={menu} active={model.reasoning} onEditSource={editParamSource} />
						))}
						<div>
							<dt>{l10n.t("Runtime options")}</dt>
							<dd className="hint">
								{/* max_tokens is forced from the derivation line, not from a row, and runtime options
								    lose to it just the same - so the exception has to count it or this line contradicts
								    the forced value rendered directly above it. */}
								{runtimeCaveat(menusShown, forcedShown)}
							</dd>
						</div>
						{model.reasoning ? (
							<div>
								{/* The label names the command that owns the pick, which is the only pointer to where
								    the value actually lives. */}
								<dt>{l10n.t("Configure Model pick")}</dt>
								<dd className="hint">{pickCaveat(endpoint, effortMapped)}</dd>
							</div>
						) : null}
					</dl>
					<RecordChainFigure
						chains={answeredParams?.chains}
						onEditRecord={onEditRecord === undefined ? undefined : (key) => onEditRecord("parameters", key, false)}
						onEditEntry={onEditEntry}
					/>
				</Section>
				<Section
					id={SECTION_ID.caps}
					level={4}
					title={l10n.t("Capabilities")}
					help={helpCapsInspector()}
					docs={{ href: DOCS_LINK_CAPS_INSPECTOR, label: l10n.t("Open the effective-capabilities guide") }}
					{...(fieldCount > 0 ? { meta: fieldCount === 1 ? l10n.t("1 field") : l10n.t("{0} fields", fieldCount) } : {})}
					actions={
						onEditRecord !== undefined ? (
							<Button
								variant="secondary"
								size="compact"
								className="section-action"
								disabled={answeredCaps === undefined}
								onClick={() => {
									// Reuse the most specific matching global record when one exists; otherwise a fresh
									// draft keyed by the exact model ID.
									const key = answeredCaps?.globalRecordKey;
									if (key !== undefined) {
										onEditRecord("capabilities", key, false);
									} else {
										onEditRecord("capabilities", model.rawId, true);
									}
								}}
							>
								{l10n.t("Configure capabilities for this model")}
							</Button>
						) : undefined
					}
				>
					{answeredCaps === undefined ? (
						<p className="hint" role="status">
							{l10n.t("Resolving capabilities...")}
						</p>
					) : caps === undefined ? (
						<p className="hint" role="status">
							{l10n.t("The model list changed; close and reopen the inspector.")}
						</p>
					) : (
						<>
							{/* The declared/directive notes gate how the table reads, so they stay ahead of it. */}
							{model.declared === true ? (
								<p className="hint">
									{l10n.t("Declared model: created by the entry's declared list, not discovered on the server.")}
								</p>
							) : null}
							{/* A standing note about the configuration, not an event: status, never alert, so a push that
							    re-renders the panel does not re-announce it. */}
							{caps.directive?.kind === "not-found" ? (
								<p className="state-warn" role="status">
									{l10n.t(
										'OpenRouter model "{0}" was not found in the catalog; its fields fill from the remaining levels.',
										caps.directive.id
									)}
								</p>
							) : null}
							{capabilityNames.length > 0 || extraNames.length > 0 ? (
								<ResolutionTable nameHead={l10n.t("Capability")} valueHead={l10n.t("Value")}>
									<tbody>
										{capabilityNames.map((name) => {
											const field = capabilityField(caps.fields, name);
											return field === undefined ? null : (
												<FieldRow
													key={name}
													name={name}
													field={field}
													serverLabel={model.serverLabel}
													currencySymbol={currencySymbol}
													onEditField={editCapField}
												/>
											);
										})}
									</tbody>
									{extraNames.length > 0 ? (
										<tbody>
											<tr className="res-group">
												<th colSpan={3} scope="rowgroup">
													{l10n.t("Other fields")}
												</th>
											</tr>
											{extraNames.map((name) => {
												const field = capabilityField(caps.fields, name);
												return field === undefined ? null : (
													<FieldRow
														key={name}
														name={name}
														field={field}
														serverLabel={model.serverLabel}
														currencySymbol={currencySymbol}
														onEditField={editCapField}
													/>
												);
											})}
										</tbody>
									) : null}
								</ResolutionTable>
							) : null}
							<dl className="inspector-notes output-limit">
								<div>
									<dt>{l10n.t("Output limit")}</dt>
									<dd className="hint">{outputLimitNote(caps)}</dd>
								</div>
							</dl>
							{problems.length > 0 ? (
								<div className="record-problems">
									<h5 className="hint">{l10n.t("Record problems")}</h5>
									<ul>
										{problems.map((diagnostic) => (
											<li key={tupleKey(diagnostic.layer, diagnostic.recordKey, diagnostic.key)}>
												{capabilityDiagnosticText(diagnostic)}
											</li>
										))}
									</ul>
								</div>
							) : null}
							{advisories.length > 0 ? (
								<div className="record-problems record-notes">
									<h5 className="hint">{l10n.t("Record notes")}</h5>
									<ul>
										{advisories.map((diagnostic) => (
											<li key={tupleKey(diagnostic.layer, diagnostic.recordKey, diagnostic.key)} className="hint">
												{capabilityDiagnosticText(diagnostic)}
											</li>
										))}
									</ul>
								</div>
							) : null}
						</>
					)}
					<RecordChainFigure
						chains={answeredCaps?.chains}
						onEditRecord={onEditRecord === undefined ? undefined : (key) => onEditRecord("capabilities", key, false)}
						onEditEntry={onEditEntry}
					/>
				</Section>
				{/* The section stands whether or not the answer has landed: a pricing section that simply is not there
				    while capabilities resolve is the same vanishing act the absence state exists to prevent. */}
				<Section id="inspector-pricing" level={4} title={l10n.t("Pricing")} meta={costUnitLabel(currencySymbol)}>
					{answeredCaps === undefined ? (
						<p className="hint" role="status">
							{l10n.t("Resolving capabilities...")}
						</p>
					) : caps === undefined ? (
						<p className="hint" role="status">
							{l10n.t("The model list changed; close and reopen the inspector.")}
						</p>
					) : pricingNames.length > 0 ? (
						<ResolutionTable nameHead={l10n.t("Tokens")} valueHead={l10n.t("Price")} numericValues>
							<tbody>
								{pricingNames.map((name) => {
									const field = capabilityField(caps.fields, name);
									return field === undefined ? null : (
										<FieldRow
											key={name}
											name={name}
											field={field}
											serverLabel={model.serverLabel}
											currencySymbol={currencySymbol}
											onEditField={editCapField}
										/>
									);
								})}
							</tbody>
						</ResolutionTable>
					) : (
						// Absence is a state, not a missing section: a server that reports no prices (or the 0/0 pair
						// that means the same thing) says so, and no number is invented to fill the gap.
						<AbsentNote reason={l10n.t("No prices declared for this model, so spend cannot be estimated.")} />
					)}
				</Section>
			</div>
		</SlideOver>
	);
}
