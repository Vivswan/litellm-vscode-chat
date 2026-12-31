import type { CapabilityCatalogLookup, ModelCapabilitiesRecord } from "../../shared/config/capabilityResolution";
import type { ModelParametersRecord } from "../../shared/config/parameterResolution";
import type { ModelResolutionTable } from "../../shared/config/resolutionTable";
import { getModelCapabilitiesConfig, getModelParametersConfig } from "../../shared/config/settings";
import { logOnce } from "../../shared/conversion/messages";
import type { ServerConfig } from "../../shared/servers";
import { hostApiTypeProbe } from "./apiTypeProbe";
import type { CapabilityOverrideOptions } from "./capabilityOverrides";
import { applyCapabilityOverrides, synthesizeDeclaredModels } from "./capabilityOverrides";
import type { PreAttachModelInfo } from "./groupModels";
import type { ServedModelSets } from "./statusWindow";

/**
 * The label+URL identity entry configuration resolves against for one served server.
 *   an unlabeled group, or a server no longer in the status window -> undefined
 */
export interface EntryIdentity {
	readonly label: string;
	readonly baseUrl: string;
}

export interface ServedModelDecoratorOptions {
	/** Per-entry modelCapabilities resolver, matched by label and normalized base URL. */
	getEntryModelCapabilities: (label: string, baseUrl: string) => ModelCapabilitiesRecord | undefined;
	/** Per-entry modelParameters resolver, the request path's own, matched like getEntryModelCapabilities. */
	getEntryModelParameters: (label: string, baseUrl: string) => ModelParametersRecord | undefined;
	/** Per-entry discovery.declared model IDs, matched like getEntryModelCapabilities. */
	getEntryDeclaredModels: (label: string, baseUrl: string) => readonly string[] | undefined;
	/** The OpenRouter catalog lookup, read at serve time so a refreshed snapshot reaches the next attach. */
	getCatalogLookup: () => CapabilityCatalogLookup;
	/** The shared flat resolution table; the same cache requests and the dashboard read. */
	resolution: ModelResolutionTable;
	// Facade-bound: this module never touches a logger directly, since the provider facade is the single logging
	// boundary.
	log: (message: string, data?: unknown) => void;
	logAdvisory: (message: string, data?: unknown) => void;
}

/**
 * Applied outside the discovery cache on purpose, so a configuration edit reaches the next serve without a cache clear
 * and a removed declared ID disappears immediately.
 */
export class ServedModelDecorator {
	private readonly _options: ServedModelDecoratorOptions;

	/** One line per session, at the first serve pass: whether the host exposes LanguageModelChatApiType. */
	private readonly _logApiTypeProbe: (message: string, data?: unknown) => void;

	constructor(options: ServedModelDecoratorOptions) {
		this._options = options;
		this._logApiTypeProbe = logOnce((message, data) => options.log(message, data));
	}

	/**
	 * The injected resolver answers only when `entryLabel` and the base URL identify the same declared entry, mirroring
	 * the request path's entry-parameters match.
	 */
	private capabilityOptions(server: ServerConfig, entryLabel: string | undefined): CapabilityOverrideOptions {
		return {
			globalCapabilities: getModelCapabilitiesConfig((message, data) => this._options.logAdvisory(message, data)),
			entryCapabilities:
				entryLabel !== undefined ? this._options.getEntryModelCapabilities(entryLabel, server.baseUrl) : undefined,
			globalParameters: getModelParametersConfig((message, data) => this._options.logAdvisory(message, data)),
			entryParameters:
				entryLabel !== undefined ? this._options.getEntryModelParameters(entryLabel, server.baseUrl) : undefined,
			entryDeclaredModels:
				entryLabel !== undefined ? this._options.getEntryDeclaredModels(entryLabel, server.baseUrl) : undefined,
			catalog: this._options.getCatalogLookup(),
			resolution: this._options.resolution,
			log: (message, data) => this._options.log(message, data),
			// Advisory notes bypass the issue-report buffer.
			logAdvisory: (message, data) => this._options.logAdvisory(message, data),
		};
	}

	/**
	 * Everything a serve pass hands out from one discovery result and the CURRENT configuration: the discovered infos
	 * with capability overrides applied, plus the declared models discovery did not list (inert against the discovered
	 * raw-ID set, suppressed on collision with a registered ID, so the two sets are disjoint by construction). Only the
	 * discovered set anchors stale serving.
	 */
	decorate(
		discovered: { readonly infos: readonly PreAttachModelInfo[]; readonly discoveredRawIds: readonly string[] },
		server: ServerConfig,
		entryLabel: string | undefined
	): ServedModelSets {
		// Diagnostics for the session's first issue report; a busy session's history may have evicted the line by a later one.
		this._logApiTypeProbe("LanguageModelChatApiType probe", hostApiTypeProbe);
		const opts = this.capabilityOptions(server, entryLabel);
		const overridden = applyCapabilityOverrides(discovered.infos, server, opts);
		const declared = synthesizeDeclaredModels(
			new Set(discovered.discoveredRawIds),
			new Set(overridden.map((info) => info.id)),
			server,
			1,
			opts
		);
		return { discovered: overridden, declared };
	}
}
