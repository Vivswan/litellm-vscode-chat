import type { LanguageModelChatInformation } from "vscode";
import { ThemeIcon } from "vscode";
import { guessedMaxTokensDefault, type ServerDeclaredCapabilities } from "../../shared/config/capabilityResolution";
import { type Endpoint, endpointOrDefault } from "../../shared/config/endpoints";
import { transportClassificationOf } from "../../shared/errorClassification";
import type { FailureCause, FailureTexts } from "../../shared/failureCause";
import { failureTexts } from "../../shared/failureCause";
import { MirroredError } from "../../shared/mirroredError";
import type {
	NonSecretOptionalFieldId,
	NonSecretOptionalFields,
	OptionalEntryFieldId,
	RejectedCredentialField,
	SecretFieldCarrier,
	SecretFieldId,
} from "../../shared/serverEntry";
import {
	NON_SECRET_OPTIONAL_FIELD_IDS,
	OPTIONAL_ENTRY_FIELDS,
	presentCarriers,
	SECRET_FIELD_IDS,
} from "../../shared/serverEntry";
import type { NormalizedBaseUrl } from "../../shared/util/baseUrl";
import { canonicalBaseUrl, canonicalUrl } from "../../shared/util/baseUrl";
import { displayUrl } from "../../shared/util/displayUrl";
import { fingerprint } from "../../shared/util/fingerprint";
import { HEADER_NAME_PATTERN, type HeaderValue, headerValue, usableHttpText } from "../../shared/util/headers";
import { isRecord } from "../../shared/util/json";
import { collectKnownSecretValues, urlPasswordsOf } from "../../shared/util/knownSecrets";
import type { OAuthConfig, VirtualKeyConfig } from "../transport/auth";
import { oauthCredentialFingerprint } from "../transport/auth";

/**
 * The host stores one configuration object per named group and hands the exact LanguageModelChatInformation objects a
 * provider returned back to provideLanguageModelChatResponse and provideTokenCount, so LiteLLM facts ride on the model
 * objects themselves. The group's connection does not: a model carries its group's identity, and the provider resolves
 * the live connection from it at request time, so no credential value is ever handed to the host.
 */

export interface GroupServer {
	baseUrl: NormalizedBaseUrl;
	/** Empty string for keyless groups. */
	apiKey: HeaderValue | "";
	/** Non-secret. Part of the group's identity (see groupIdentity and groupClientId). */
	label?: string;
	/** Client-credentials authentication; present only when the configuration names a token URL and client ID. */
	oauth?: OAuthConfig;
	/** Gateway virtual key; present only when the configuration names both a header and a value. */
	virtualKey?: VirtualKeyConfig;
	/**
	 * Set by overlayEntryCredentials when a declared entry at this label and URL owns the group. Owned, the group's
	 * identity is the rotation-stable label plus URL (the setting is truth); unowned, it stays the client ID, since no
	 * declarative source exists that would make one labeled external twin stand in for another.
	 */
	entryOwned?: true;
}

interface LiteLLMModelMetadataBase {
	/**
	 * The raw LiteLLM model ID this entry routes to (the request's `model` field), stamped by the mints (registration
	 * and declared-model synthesis), which are the only places that know it: synthetic variants like `foo:cheapest`
	 * and `foo:groq` carry their routed ID here.
	 */
	readonly rawModelId: string;
	readonly supportsPromptCaching: boolean;
	/**
	 * The request's max_tokens when nothing configures one, decided where the limit was derived (registration, or the
	 * capability walk on a rebuild); the chat path reads it and applies no cap of its own.
	 */
	readonly defaultMaxTokens: number;
	/**
	 * Gates the input_audio message conversion. Optional because model objects round-trip through the host and older
	 * metadata lacks it (absent reads as false).
	 */
	readonly supportsAudioInput?: boolean;
	/**
	 * Gates the reasoning_content replay on assistant history (the resolved replay_reasoning_content capability).
	 * Optional for the same round-trip reason as supportsAudioInput; absent reads as false.
	 */
	readonly replayReasoningContent?: boolean;
	/**
	 * Which LiteLLM endpoint carries the model's chat requests (the resolved endpoint capability). Optional for the
	 * same round-trip reason; absent reads as chat.
	 */
	readonly endpoint?: Endpoint;
	/** True for a declared model (an entry's discovery.declared; discovery does not list it). */
	readonly declared?: boolean;
}

/**
 * The `never` pins the serve boundary: a served copy, stamped with one group's identity and possibly stale-decorated
 * (markStale), does not compile into the discovery cache (groupDiscovery.ts), StatusWindow.record (statusWindow.ts),
 * or a dashboard snapshot, which hold the configuration-free form.
 */
export interface PreAttachModelInfo extends LanguageModelChatInformation {
	readonly litellm: LiteLLMModelMetadataBase & {
		/**
		 * Required, so an entry without a baseline is unrepresentable; attach drops it, since the chat path reads
		 * patched values.
		 */
		readonly serverDeclared: ServerDeclaredCapabilities;
		readonly group?: never;
	};
}

/**
 * A model entry stamped with the identity of the group that served it, for the host round trip: attachGroup is the
 * sole constructor. No field of this type can hold a credential value; the request path resolves the live connection
 * from `group`.
 */
export interface AttachedModelInfo extends LanguageModelChatInformation {
	readonly litellm: LiteLLMModelMetadataBase & {
		readonly group: string;
		readonly serverDeclared?: never;
	};
}

export type LiteLLMModelInfo = PreAttachModelInfo | AttachedModelInfo;

/** The credential slice of a group server: what the entry-credentials overlay replaces as one unit. */
export type GroupCredentials = Pick<GroupServer, "apiKey" | "oauth" | "virtualKey">;

/**
 * Whether a group authenticates at all: the one "credentials configured" reading, which the status report
 * (hasApiKey), the dashboard rows, and the issue report's apiKeyConfigured all answer by. A virtual-key header
 * alone counts; it is the whole authentication of a LiteLLM virtual key behind a gateway.
 */
export function groupHasCredentials(server: GroupCredentials): boolean {
	return server.apiKey.length > 0 || server.oauth !== undefined || server.virtualKey !== undefined;
}

/**
 * The primary credential form, by the auth grammar's rank (oauth > apiKey > virtualKey; serverSync/setting.ts): the
 * kind the status report and the dashboard rows name, so an API key with a virtual-key companion reads "API key".
 */
export function groupCredentialKind(server: GroupCredentials): "oauth" | "apiKey" | "virtualKey" | undefined {
	if (server.oauth !== undefined) {
		return "oauth";
	}
	if (server.apiKey.length > 0) {
		return "apiKey";
	}
	return server.virtualKey !== undefined ? "virtualKey" : undefined;
}

/**
 * Wholesale, never merged: the entry's resolved credential set is the complete truth, so an entry that dropped its
 * OAuth unit (or virtual key) must strip the baked one rather than keep authenticating with it. The destructure is a
 * canary: when GroupServer grows a field it stops compiling, so the field-by-field copies here and in groupDiscovery's
 * ServerConnection get visited.
 */
function overlayGroupCredentials(server: GroupServer, credentials: GroupCredentials): GroupServer {
	const { baseUrl, label, apiKey: _key, oauth: _oauth, virtualKey: _vk, entryOwned: _owned, ...unconsumed } = server;
	void (unconsumed satisfies Record<string, never>);
	return {
		baseUrl,
		apiKey: credentials.apiKey,
		...(label !== undefined ? { label } : {}),
		...(credentials.oauth !== undefined ? { oauth: credentials.oauth } : {}),
		...(credentials.virtualKey !== undefined ? { virtualKey: credentials.virtualKey } : {}),
		entryOwned: true,
	};
}

/**
 * Why a declared entry's credentials did not resolve. secretsUnreadable and secretsMismatched are the sync engine's own
 * skip reasons (syncFailureOf); unusable is a configuration the group parser refuses; misconfigured is an entry the
 * setting still carries in a shape the parser rejects, whose row says it is not used until fixed; a refusal carries
 * the fields the user-facing text names, never zero of them.
 */
type CredentialsUnavailable =
	| { readonly reason: "secretsUnreadable" | "secretsMismatched" | "unusable" | "misconfigured" }
	| {
			readonly reason: "credentialsRefused";
			readonly fields: readonly [RejectedCredentialField, ...RejectedCredentialField[]];
	  };

/**
 * The entry-credentials resolver's answer for a labeled group, overlaid onto the connection handed in: at serve time
 * the host-baked set a rotation retires, at request time the status window's recorded set.
 *   external (no declared entry at this label and normalized base URL) -> the connection handed in stays; a leftover group
 *   resolved                                                           -> the entry's current set overlays it
 *   unavailable(reason)                                                -> a classified failure, never the handed-in key
 */
export type GroupCredentialsResolution =
	| { readonly kind: "external" }
	| { readonly kind: "resolved"; readonly credentials: GroupCredentials }
	| ({ readonly kind: "unavailable" } & CredentialsUnavailable);

/**
 * The refused fields of a narrowing as the non-empty tuple the unavailable states carry, or undefined when nothing was
 * refused: the one shape every owner (entryCredentials.ts, usage/spendClient.ts) builds its refusal from.
 */
export function refusedCredentialFields(
	rejections: readonly CredentialRejection[]
): readonly [RejectedCredentialField, ...RejectedCredentialField[]] | undefined {
	const [first, ...rest] = rejections;
	return first === undefined ? undefined : [first.field, ...rest.map((rejection) => rejection.field)];
}

/** The cause a credentials resolution's unavailable arm names, for the status and the error that carries it. */
function credentialsCause(unavailable: CredentialsUnavailable): FailureCause {
	return unavailable.reason === "credentialsRefused"
		? { kind: "credentialsRefused", fields: unavailable.fields }
		: { kind: "credentials", reason: unavailable.reason };
}

/**
 * The one failure a serve or request raises for a declared entry whose credentials did not resolve: a mirrored error
 * for the chat surface, carrying the cause the status records instead of the text.
 */
class EntryCredentialsUnavailableError extends MirroredError {
	constructor(
		readonly failure: FailureCause,
		texts: FailureTexts,
		reason: CredentialsUnavailable["reason"]
	) {
		super(texts.display, {
			englishMessage: texts.english,
			logClassification: `EntryCredentialsUnavailable(${reason})`,
		});
		this.name = "EntryCredentialsUnavailableError";
	}
}

/**
 * The cause a failed serve records: a credentials failure carries its own, a transport failure its classification,
 * anything else is unclassified (the log rendering still names it).
 */
export function failureCauseOf(error: unknown): FailureCause {
	if (error instanceof EntryCredentialsUnavailableError) {
		return error.failure;
	}
	const classification = transportClassificationOf(error);
	return classification !== undefined ? { kind: "transport", classification } : { kind: "unclassified" };
}

/** The extension layer's resolver of a declared entry's current credentials; see GroupCredentialsResolution. */
export type EntryCredentialsResolver = (label: string, baseUrl: string) => Promise<GroupCredentialsResolution>;

export interface OverlaidGroup {
	readonly server: GroupServer;
	readonly failure?: MirroredError;
}

/**
 * The one overlay for both consumers of a labeled group's credentials.
 *   serve path   (groupDiscovery.ts claimServe)   -> the failure rides on the claim as the discovery preflight failure
 *   request path (provider/index.ts)              -> the failure is thrown before anything is sent
 */
export async function overlayEntryCredentials(
	server: GroupServer,
	resolve: EntryCredentialsResolver | undefined
): Promise<OverlaidGroup> {
	if (server.label === undefined || resolve === undefined) {
		return { server };
	}
	let resolution: GroupCredentialsResolution;
	try {
		resolution = await resolve(server.label, server.baseUrl);
	} catch {
		resolution = { kind: "unavailable", reason: "secretsUnreadable" };
	}
	switch (resolution.kind) {
		case "external":
			return { server };
		case "resolved":
			return { server: overlayGroupCredentials(server, resolution.credentials) };
		case "unavailable":
			return {
				server: { ...server, entryOwned: true },
				failure: new EntryCredentialsUnavailableError(
					credentialsCause(resolution),
					failureTexts(credentialsCause(resolution), server.baseUrl),
					resolution.reason
				),
			};
	}
}

/** Client-cache IDs for group servers, disjoint from any other server id shape (see isGroupClientId). */
const GROUP_CLIENT_ID_PREFIX = "group:";

/**
 * A fixed-arity JSON tuple, injective because escaping keeps every value inside its slot, hashed so no ID embeds
 * credential material; the readable URL suffix is the credential-free spelling (userinfo stripped). A credential
 * rotation mints a new client ID for the same logical group; a labeled group's logicalGroupId (statusWindow.ts) does
 * not change, so its status entry survives the rotation.
 *
 *   credential fingerprint -> two groups may share a base URL with different credentials
 *   entry label            -> two DECLARED entries may share the URL and every credential, and without it
 *                             both would share one client ID, the dashboard's handle to a group (getGroupServer)
 */
export function groupClientId(server: GroupServer): string {
	const identity = JSON.stringify([
		server.baseUrl,
		server.label ?? null,
		server.apiKey,
		server.oauth ? oauthCredentialFingerprint(server.oauth) : null,
		server.virtualKey ? [server.virtualKey.header, server.virtualKey.value] : null,
	]);
	return `${GROUP_CLIENT_ID_PREFIX}${fingerprint(identity)}:${displayUrl(server.baseUrl)}`;
}

/**
 * Accepts unknown because callers also classify persisted status entries, which older extension versions may have
 * written with arbitrary shapes.
 */
export function isGroupClientId(serverId: unknown): boolean {
	return typeof serverId === "string" && serverId.startsWith(GROUP_CLIENT_ID_PREFIX);
}

type RawOptionalFields = { readonly [K in OptionalEntryFieldId]?: unknown };

/**
 * The raw non-secret fields in the shape the settings parser gives an entry (present only with usable text), so the
 * unit builders below read their carriers through presentCarriers, the one owner of the carrier reading, and a unit
 * this parser narrows onto the wire is one entryUsesSecretField attributes to the entry.
 */
function usableNonSecretFields(raw: RawOptionalFields): NonSecretOptionalFields {
	const fields: { -readonly [K in NonSecretOptionalFieldId]?: string } = {};
	for (const id of NON_SECRET_OPTIONAL_FIELD_IDS) {
		const value = usableHttpText(raw[id]);
		if (value !== undefined) {
			fields[id] = value;
		}
	}
	return fields;
}

/**
 * OAuth is present as one typed unit or not at all: a usable token URL and client ID make the unit, anything less
 * degrades to absent. The secret is taken verbatim (an empty one means a public client) and scopes are optional; it
 * rides the token request's body (transport/auth.ts), never a header, so no header rule applies to it.
 */
function narrowOAuth(raw: RawOptionalFields): OAuthConfig | undefined {
	const fields = usableNonSecretFields(raw);
	const carriers = presentCarriers("oauthClientSecret", fields);
	// The token URL in its one spelling, like baseUrl: the credential fingerprint hashes it, so a host group created
	// under the user's spelling must mint the identity the canonical entry expects.
	const tokenUrl = carriers === undefined ? undefined : canonicalUrl(carriers.oauthTokenUrl);
	if (carriers === undefined || tokenUrl === undefined) {
		return undefined;
	}
	return {
		tokenUrl,
		clientId: carriers.oauthClientId,
		clientSecret: typeof raw.oauthClientSecret === "string" ? raw.oauthClientSecret : "",
		...(fields.oauthScopes !== undefined ? { scopes: fields.oauthScopes } : {}),
	};
}

/**
 * A credential the narrowing dropped, named by field so the dashboard can point at the entry's auth field and the log
 * can classify it. `header` is the virtual key's configured header name (user configuration, never a value);
 * `fingerprint` identifies the configured value for once-only logging and never reveals it.
 */
export interface CredentialRejection {
	readonly field: RejectedCredentialField;
	readonly header?: string;
	readonly fingerprint: string;
}

type CredentialRejectionReport = (rejection: CredentialRejection) => void;

/** One log line per distinct rejected value, so the host's repeated group refreshes do not spam the log. */
const loggedRejections = new Set<string>();

/**
 * The serve path's log for the host-baked configuration (provider/index.ts): the classification, the virtual key's
 * header name for typo hunting, never a value. A declared entry's own copy is judged in entryCredentials.ts instead.
 */
export function logCredentialRejections(
	log: (message: string, data?: unknown) => void,
	rejections: readonly CredentialRejection[]
): void {
	for (const rejection of rejections) {
		const key = `${rejection.field}:${rejection.fingerprint}`;
		if (loggedRejections.has(key)) {
			continue;
		}
		loggedRejections.add(key);
		if (rejection.field === "apiKey") {
			log("Ignoring the configured API key: the value cannot be sent as an HTTP header");
		} else {
			log("Ignoring the configured virtual key: the header name or value cannot be sent as an HTTP header", {
				header: rejection.header,
			});
		}
	}
}

/**
 * The key rides two headers (transport/clients.ts buildDefaultHeaders). A pasted trailing newline is the common case
 * and is repaired by trimming; a value still refused has no unambiguous repair and drops the key.
 */
function narrowApiKey(raw: RawOptionalFields, report?: CredentialRejectionReport): HeaderValue | undefined {
	if (typeof raw.apiKey !== "string") {
		return undefined;
	}
	const sendable = headerValue(raw.apiKey);
	if (sendable !== undefined) {
		return sendable;
	}
	report?.({ field: "apiKey", fingerprint: fingerprint(raw.apiKey) });
	return undefined;
}

/**
 * A rejection names the header so typos are diagnosable; the value never leaves the narrowing. A header with no value
 * is a missing secret and a value with no header is a dormant one (a stored blob the entry no longer uses); the
 * secret-location view already shows both, so neither is a rejection: a rejection is a unit the entry configured and
 * cannot send. The value is read by the one credential trim rule (headerValue), so a pasted newline is repaired and a
 * Latin-1 byte survives, exactly as for the API key.
 */
function narrowVirtualKey(raw: RawOptionalFields, report?: CredentialRejectionReport): VirtualKeyConfig | undefined {
	if (raw.virtualKeyHeader === undefined && raw.virtualKeyValue === undefined) {
		return undefined;
	}
	const carriers = presentCarriers("virtualKeyValue", usableNonSecretFields(raw));
	const sendable = typeof raw.virtualKeyValue === "string" ? headerValue(raw.virtualKeyValue) : undefined;
	if (
		carriers !== undefined &&
		sendable !== undefined &&
		sendable.length > 0 &&
		HEADER_NAME_PATTERN.test(carriers.virtualKeyHeader)
	) {
		return { header: carriers.virtualKeyHeader, value: sendable };
	}
	if (carriers !== undefined && raw.virtualKeyValue !== undefined) {
		const value = typeof raw.virtualKeyValue === "string" ? raw.virtualKeyValue : "";
		report?.({
			field: "virtualKeyValue",
			header: carriers.virtualKeyHeader,
			fingerprint: fingerprint(`${carriers.virtualKeyHeader}\u0000${value}`),
		});
	}
	return undefined;
}

/**
 * How one secret field rides a GroupServer: the credential slot it fills, the non-secret fields that ride along
 * without deciding the unit's presence (the ones that decide it are its SECRET_FIELD_CARRIERS), and the narrowing
 * from the raw fields to the slot's value, undefined leaving the slot absent. Discriminated on the slot, so a unit's
 * narrowing must produce its own slot's type.
 */
type CredentialUnit = {
	[S in keyof GroupCredentials]-?: {
		readonly slot: S;
		readonly passengers: readonly NonSecretOptionalFieldId[];
		readonly narrow: (raw: RawOptionalFields, report?: CredentialRejectionReport) => GroupCredentials[S] | undefined;
	};
}[keyof GroupCredentials];

/**
 * The parser's reading of the secret-field vocabulary, total over SecretFieldId: a secret field without a unit here
 * does not compile, so buildGroupArgs (serverSync/engine.ts) cannot send one the parser drops. narrowGroupCredentials
 * reads this table, never the field names.
 */
const CREDENTIAL_UNITS = {
	apiKey: { slot: "apiKey", passengers: [], narrow: narrowApiKey },
	oauthClientSecret: { slot: "oauth", passengers: ["oauthScopes"], narrow: narrowOAuth },
	virtualKeyValue: { slot: "virtualKey", passengers: [], narrow: narrowVirtualKey },
} as const satisfies Record<SecretFieldId, CredentialUnit>;

/**
 * Every descriptor field is a secret, a carrier of one, or a passenger of one; a field outside all three would ride
 * buildGroupArgs' configuration and vanish here, so it fails this check until a unit claims it.
 */
type ClaimedField =
	SecretFieldId | SecretFieldCarrier<SecretFieldId> | (typeof CREDENTIAL_UNITS)[SecretFieldId]["passengers"][number];
void ({} satisfies Record<Exclude<OptionalEntryFieldId, ClaimedField>, never>);

type CredentialSlots = { -readonly [S in keyof GroupCredentials]?: GroupCredentials[S] };

function fillSlot<S extends keyof GroupCredentials>(
	slots: CredentialSlots,
	unit: {
		readonly slot: S;
		readonly narrow: (raw: RawOptionalFields, report?: CredentialRejectionReport) => GroupCredentials[S] | undefined;
	},
	raw: RawOptionalFields,
	report: CredentialRejectionReport
): void {
	const value = unit.narrow(raw, report);
	if (value !== undefined) {
		slots[unit.slot] = value;
	}
}

/**
 * The narrowing's whole answer: what rides, and the configured units that cannot. Every owner of a declared entry's
 * connection reads both halves (entryCredentials.ts, usage/spendClient.ts, serverSync/engine.ts, the draft probe), so
 * none can take the credentials and send without the key the rejections name; provider/index.ts logs the rejections of
 * a host-baked copy instead, because an external group has no entry to refuse for.
 */
export interface NarrowedGroupCredentials {
	readonly credentials: GroupCredentials;
	readonly rejections: readonly CredentialRejection[];
}

/**
 * The credential half of a group server from the raw optional fields (an absent key is the empty string, GroupServer's
 * no-key value). Exported so the usage client (usage/spendClient.ts) narrows by this very table and cannot diverge on
 * which credentials travel.
 */
export function narrowGroupCredentials(raw: RawOptionalFields): NarrowedGroupCredentials {
	const slots: CredentialSlots = {};
	const rejections: CredentialRejection[] = [];
	for (const field of SECRET_FIELD_IDS) {
		fillSlot(slots, CREDENTIAL_UNITS[field], raw, (rejection) => rejections.push(rejection));
	}
	return { credentials: { ...slots, apiKey: slots.apiKey ?? "" }, rejections };
}

/**
 * Every credential value a host group's configuration carries, for the output door: an adopted group is in no
 * `servers` entry for the collector to read, so the provider registers these as it serves. Raw as well as narrowed:
 * a credentialed URL mistyped into the header-name slot is dropped by the narrowing, and the rejection log names
 * that header.
 */
function groupKnownSecrets(configuration: Record<string, unknown>, server: GroupServer): readonly string[] {
	const isString = (value: unknown): value is string => typeof value === "string";
	const rawStrings = Object.values(configuration).filter(isString);
	const secrets = [
		...SECRET_FIELD_IDS.map((field) => configuration[field]).filter(isString),
		...rawStrings.flatMap(urlPasswordsOf),
		server.apiKey,
		server.oauth?.clientSecret,
		server.virtualKey?.value,
		...urlPasswordsOf(server.baseUrl),
		...(server.oauth === undefined ? [] : urlPasswordsOf(server.oauth.tokenUrl)),
	].filter(isString);
	return collectKnownSecretValues([{ secrets, headers: {}, carriers: [] }], []);
}

/**
 * A host group configuration as parsed: the connection it describes, the credentials it configured but cannot send,
 * and every credential value it carries, for the output door (provider/index.ts registers them before its first line
 * about the group).
 */
export interface ParsedGroupConfiguration {
	readonly server: GroupServer;
	readonly rejections: readonly CredentialRejection[];
	readonly knownSecrets: readonly string[];
}

/**
 * Malformed OAuth or virtual-key fields degrade to absent, not to a failed group, and unknown fields pass for
 * forward compatibility. The credentials come off CREDENTIAL_UNITS, so the fields this parser carries are the fields
 * that table claims.
 */
export function parseGroupConfiguration(configuration: unknown): ParsedGroupConfiguration | undefined {
	if (!isRecord(configuration)) {
		return undefined;
	}
	// The host hands back whatever spelling created the group (older versions wrote the user's text), so this boundary
	// canonicalizes too: a group created at "HTTP://Host" is the entry now declared at "http://host".
	const rawBaseUrl = usableHttpText(configuration.baseUrl);
	const baseUrl = rawBaseUrl === undefined ? undefined : canonicalBaseUrl(rawBaseUrl);
	if (baseUrl === undefined) {
		return undefined;
	}
	// The entry label the sync engine stamps into the configuration; not an OPTIONAL_ENTRY_FIELDS member because it is
	// a required field of the declared entry itself, read explicitly here like baseUrl.
	const label = usableHttpText(configuration.label);
	const raw: { -readonly [K in OptionalEntryFieldId]?: unknown } = {};
	for (const { id } of OPTIONAL_ENTRY_FIELDS) {
		raw[id] = configuration[id];
	}
	const narrowed = narrowGroupCredentials(raw);
	const server = { baseUrl, ...narrowed.credentials, ...(label !== undefined ? { label } : {}) };
	return { server, rejections: narrowed.rejections, knownSecrets: groupKnownSecrets(configuration, server) };
}

/** `detail` is dropped so the host fills it with the group name. */
export function attachGroup(info: PreAttachModelInfo, group: string): AttachedModelInfo {
	const { detail: _detail, ...rest } = info;
	return {
		...rest,
		litellm: {
			rawModelId: info.litellm.rawModelId,
			supportsPromptCaching: modelSupportsPromptCaching(info),
			defaultMaxTokens: modelDefaultMaxTokens(info),
			supportsAudioInput: modelSupportsAudioInput(info),
			replayReasoningContent: modelReplaysReasoningContent(info),
			endpoint: modelEndpoint(info),
			...(info.litellm.declared === true ? { declared: true } : {}),
			group,
		},
	};
}

/**
 * Attached-only in and out, so decorated copies cannot enter the discovery cache, the status window, or a
 * dashboard snapshot, and the next successful sweep clears the decoration by construction. The banner
 * names the LAST SUCCESSFUL sync, never the failure, so repeated failures cannot look freshly checked.
 */
export function markStale(infos: readonly AttachedModelInfo[], lastSyncedDisplay: string): AttachedModelInfo[] {
	const warningText = {
		connectivity: `The server is unreachable; showing the models from its last successful sync at ${lastSyncedDisplay}.`,
	};
	return infos.map((info) => ({
		...info,
		statusIcon: new ThemeIcon("warning"),
		warningText,
	}));
}

/**
 * Model objects come back across the host boundary, so only their shape is trustworthy, not their type. This is the
 * chat path's one parse of `model.litellm`.
 */
export interface ParsedModelMetadata {
	/**
	 * The identity of the group that served the model, or undefined when the model object carries none - a state the
	 * provider never serves, which the request path fails loudly on.
	 */
	readonly group: string | undefined;
	/**
	 * A model object whose round trip lost the stamp falls back to its exposed ID, which group registrations mint raw
	 * anyway.
	 */
	readonly rawModelId: string;
	/** The host's token limits as the model object carries them; the request path reads them from here only. */
	readonly maxInputTokens: number;
	readonly maxOutputTokens: number;
	readonly supportsPromptCaching: boolean;
	readonly supportsAudioInput: boolean;
	readonly replayReasoningContent: boolean;
	/** The endpoint the request path sends to; absent or malformed metadata reads as chat. */
	readonly endpoint: Endpoint;
	/** The registered imageInput capability, re-narrowed like the litellm fields; gates image message conversion. */
	readonly imageInput: boolean;
	/** See LiteLLMModelMetadataBase.defaultMaxTokens. */
	readonly defaultMaxTokens: number;
	/**
	 * The Configure Model menus the served schema offers, in schema order: the host hands the extension's own model
	 * object back, schema included, so this is what the picker showed. A pick for a menu outside it is stale (the host
	 * merges saved picks without checking them against the current schema) and contributes nothing.
	 */
	readonly pickerMenus: readonly string[];
}

/** The group identity is compared with the window's, never derived from, so any usable string is taken as-is. */
export function parseModelMetadata(model: LiteLLMModelInfo): ParsedModelMetadata {
	const rawModelId = model.litellm?.rawModelId;
	return {
		group: usableHttpText(model.litellm?.group),
		rawModelId: typeof rawModelId === "string" && rawModelId.length > 0 ? rawModelId : model.id,
		maxInputTokens: model.maxInputTokens,
		maxOutputTokens: model.maxOutputTokens,
		supportsPromptCaching: modelSupportsPromptCaching(model),
		supportsAudioInput: modelSupportsAudioInput(model),
		replayReasoningContent: modelReplaysReasoningContent(model),
		endpoint: modelEndpoint(model),
		imageInput: model.capabilities?.imageInput === true,
		defaultMaxTokens: modelDefaultMaxTokens(model),
		pickerMenus: Object.keys(model.configurationSchema?.properties ?? {}),
	};
}

export function modelSupportsPromptCaching(model: LiteLLMModelInfo): boolean {
	return model.litellm?.supportsPromptCaching === true;
}

/** Re-narrowed like every host round trip: absent (older metadata) or malformed reads as false. */
function modelSupportsAudioInput(model: LiteLLMModelInfo): boolean {
	return model.litellm?.supportsAudioInput === true;
}

function modelReplaysReasoningContent(model: LiteLLMModelInfo): boolean {
	return model.litellm?.replayReasoningContent === true;
}

/** Absent (older metadata) or a word outside the vocabulary reads as chat, the route every model took before. */
function modelEndpoint(model: LiteLLMModelInfo): Endpoint {
	return endpointOrDefault(model.litellm?.endpoint);
}

function modelDefaultMaxTokens(model: LiteLLMModelInfo): number {
	const stamped: unknown = model.litellm?.defaultMaxTokens;
	if (typeof stamped === "number" && stamped > 0) {
		return stamped;
	}
	// Metadata minted before the stamp existed carries the word the cap decision used to read instead.
	//   "provider", "user" -> was sent whole
	//   anything else      -> was capped as a guess
	const legacy: unknown = isRecord(model.litellm) ? model.litellm.outputLimitSource : undefined;
	return legacy === "provider" || legacy === "user"
		? model.maxOutputTokens
		: guessedMaxTokensDefault(model.maxOutputTokens);
}

/** The host never hands the group NAME to the extension, so the URL host stands in. */
export function groupServerLabel(baseUrl: string): string {
	try {
		return new URL(baseUrl).host;
	} catch {
		return baseUrl;
	}
}
