# Models

English | [简体中文](zh-cn/models.md) | [繁體中文](zh-tw/models.md)

Everything about models in one place: how they get into the picker, how configuration keys select them, what you can override and send, and how to see exactly what the extension resolved. New here? Read top to bottom. Coming back for something specific:

- [How models appear](#how-models-appear) - discovery, declared models, what registers and what does not
- [Model matching](#model-matching) - the key grammar every model-keyed record uses, and how matching records combine
- [Capabilities](#capabilities) - what a model can do: the field vocabulary, overrides, fallbacks, the OpenRouter catalog, pricing, token limits, the endpoint
- [Parameters](#parameters) - what a request asks for: the pass-through contract, the `max_tokens` exception, forcing, precedence
- [The picker](#the-picker) - how models surface in Copilot Chat, and the per-model Configure menu
- [Copilot model slots](#copilot-model-slots) - which of Copilot's own utility, completion, embeddings, and instant-apply slots can point at LiteLLM models
- [Multimodal input](#multimodal-input) and [what comes back](#thinking-sources-generated-media-and-token-usage) - attachments, thinking, sources, generated media, token usage
- [Inspectors](#inspectors) - the dashboard views that show which source produced every resolved field

Three ideas carry the whole page. **Capabilities** describe what a model _can do_ - they are resolved once, at registration time, and drive what the model is offered for. **Parameters** are what a request _asks of it_ - they are resolved per request and go out on the wire. A **declaration** says a model _exists_ when discovery cannot see it. The three never mix: a capability is never sent as a request field, and a parameter never changes what a model is registered as.

## How models appear

### Discovery

The extension asks each configured server what it serves - on activation, when settings change, and whenever VS Code re-resolves its model providers:

- Discovery reads `/v1/model/info` first - the rich endpoint carrying token limits, pricing, and capability flags - and falls back to the plain `/v1/models` listing when that call fails, returns no data array, or returns entries none of which are usable. A well-formed empty list registers zero models without falling back.
- Once `/v1/model/info` has answered, discovery also reads LiteLLM's `/model_group/info` for each model's resolved Thinking Effort levels. That call is advisory: a server without the endpoint loses nothing but the menu's server signal.
- Discovery requests are idempotent GETs, so transient failures are retried. `discovery.timeout` (default 30 seconds) is each attempt's clock, so a request with its retries may take about three times it - not a whole-pass bound: the model-info listing, the `/v1/models` fallback, the `/model_group/info` read, and any OAuth token exchange each run their own attempts, so a pass may take up to their sum. Details on the retry rules: [Troubleshooting](troubleshooting.md#timeouts-and-retries).
- A server _expected_ to fail an endpoint (a gateway with no model listing) says so in its entry's `discovery.expectedFailures`: single attempt, an info-level log line, no error noise. See [Servers](servers.md#discovery-and-expected-failures).
- Results are reused for `discovery.cacheTtl` (default 1 hour), because VS Code re-resolves providers often - sometimes several times per second. Failures are never cached, simultaneous refreshes share one request, and "LiteLLM: Sync Models Now" bypasses the cache when you need a fresh list immediately.
- When a background refresh fails but the last successful discovery is within `discovery.staleServeWindow` (default ten minutes), the last known models stay available, flagged stale (a warning icon with a hover note) instead of vanishing from the picker mid-session. Raise the window for a server that sleeps or restarts for longer; set it to `0` to drop a failing server's models on the first failed refresh.

### Declared models

Discovery is not the only way in: a server entry's `discovery.declared` lists exact model IDs to register even when the server cannot list them, and it goes inert for any ID discovery starts listing. Declaring a model and describing it are separate steps - a declared model's [capabilities](#capabilities) resolve from the same sources as every discovered model's, and it says "declared" on its row in the [dashboard's models list](dashboard.md#models). The full story, including the one-object recipe for a discovery-less gateway, is at [Servers - Declared models](servers.md#declared-models).

### What registers

Every chat-capable model a reachable server reports appears in the picker. Three exclusions apply:

- Models whose `model_info.mode` names a non-chat endpoint (`embedding`, `image_generation`, `audio_speech`, `audio_transcription`, `rerank`, `moderation`, `completion`) are left out on purpose: a chat request to the first six can only fail, and `completion` models are the inline-completions feature's targets. Models with no declared mode always register, and an entry's [`discovery.includeModes`](servers.md#non-chat-modes) admits the modes a proxy labels loosely (LiteLLM bridges chat requests to `completion` models).
- Deployments the proxy has paused (`model_info.blocked`) are skipped.
- Nothing else is filtered: a model with no capability data at all still registers, its gaps filled by the [capability sources](#capability-precedence) below.

A `mode` of `responses` is not an exclusion: the model registers, and the [endpoint capability](#the-endpoint)'s server level reads `responses` for it (an override still wins).

### Load-balanced pools

When several deployments serve one model name (a load-balanced pool), it registers once with the pool's limits: reported figures collapse to the strictest, a reported output never passes the window of a deployment that reported none, and a deployment that reported no input budget derives one as its window minus the merged output. For the [`max_tokens` exception](#the-max_tokens-exception), the merged output counts as declared only when every deployment declared one.

The same conservative merge applies beyond token limits: the pool advertises a capability only when every deployment does - one deployment declaring tool calling off removes it from the pool, a modality (vision, audio) survives only when every deployment has it, and the Thinking Effort control appears only when every deployment advertises reasoning (its server-declared level menu narrowing to the levels every deployment flags).

Pricing shows only where every deployment declares the identical per-field cost (where they disagree, the proxy's routing decides what a request actually costs, so the picker shows nothing rather than a wrong number), and the picker's provider name follows the first deployment. A capability the merge dropped can be restored with a [`models.capabilities` override](#capabilities).

### Provider routes and aggregates

A model reported with a `providers` array of routes behind it registers differently. Either discovery endpoint can carry such entries; a stock LiteLLM proxy usually does not, and a proxy that load-balances several deployments of one model name does not produce this either (those deployments merge into the single entry above).

- When at least one route supports tools (a single route is enough), each tool-capable route registers its own picker entry (named `via <provider>`), plus `(cheapest)` and `(fastest)` aggregates that let LiteLLM pick the route per request; no unsuffixed base entry registers in that case.
- When no route supports tools, a single base entry registers instead, without the aggregates.
- The aggregates advertise the tool-capable routes' pooled token limits: the strictest reported figures, a reported output bounded by the window of a route that reported none, and a route's unreported input budget derived as its window minus the merged output.

These entries register under their own IDs - `<id>:cheapest`, `<id>:fastest`, and `<id>:<provider>` - and that suffixed ID is what [matcher keys](#model-matching) match, not the base ID the server reports: an exact key like `gpt-4` reaches none of them, while a glob (`gpt-4*`) covers the whole family. The [dashboard's models list](dashboard.md#models) copy action gives the exact suffixed ID.

## Model matching

The two model-keyed records - `models.parameters` and `models.capabilities`, global and per-entry alike - select models with the same key grammar. Keys match the model's exact ID as your server reports it (a route-backed model's entries match under their [suffixed IDs](#provider-routes-and-aggregates)), which the picker does not show; the [dashboard's models list](dashboard.md#models) has a per-row copy action for it.

**A key matches exactly unless it says otherwise:**

| Key              | Matches                                 | Notes                                                                                                                                                                                             |
| ---------------- | --------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `"gpt-5"`        | only the ID `gpt-5`                     | not `gpt-5.7`, not `gpt-5-turbo`                                                                                                                                                                  |
| `"gpt-5*"`       | every ID starting with `gpt-5`          | glob; the `*` must be last                                                                                                                                                                        |
| `"/gpt-[45].*/"` | whatever the regular expression matches | slash-wrapped, matched against the whole ID; add `i` after the closing slash for case-insensitive (`"/GPT-5.*/i"`); any other flag or an invalid pattern is reported in the dashboard and ignored |
| `"*"`            | every model                             | your defaults live here                                                                                                                                                                           |
| `""`             | nothing                                 | invalid; reported and ignored                                                                                                                                                                     |

Keys are compared character for character: nothing is trimmed (a leading space is part of the key), and exact and glob keys are case-sensitive - `/re/i` is the only case-insensitive form. A few consequences for unusual IDs and imperfect records:

- An ID containing `/` (say `anthropic/claude-4`) is matched by a plain exact key. A key reads as a regex only when it _starts_ with `/` **and** ends with `/` followed by nothing but letters - the flags position, where only `i` (or nothing) is supported: `"/anthropic/claude"` reads `claude` as flags and is invalid and reported, while a slash-leading key whose tail has a non-letter (`"/team/gpt-4"`) is not regex-shaped at all and stays a plain exact key. Where a slash-leading ID's own text would read as a regex, match it with the slash escaped in the body (`"/\\/anthropic.*/"`).
- A key ending in `*` always reads as a glob, so an ID that literally ends in `*` needs a regex with the star escaped: `"/gpt-5\\*/"`.
- A `*` anywhere but the end of a key (`"gpt*5"`) is not a glob and not a literal - the key is invalid, reported, and ignored, like an empty key or a malformed regex.
- A record key starting with `_` is a directive, never a matcher, so an ID that starts with `_` can only be matched by a regex key.
- A key that matches none of your current models is not an error: it simply never applies, and sits ready should such a model appear. Only a malformed key (invalid regex, unsupported flag, `""`) is reported - and its record then never matches anything.
- Writing the same key twice in one record is a JSON problem, not a matcher one: VS Code's editor warns about the duplicate, and only the last occurrence survives parsing - the extension never sees the first.

Keys are model matchers and nothing else - **there is no server scoping at the global level**. Configuration meant for one server lives in that server entry's own `models.parameters` / `models.capabilities` records, which use the same grammar ([Servers](servers.md#per-server-model-configuration)). For a server added through VS Code's own model management (no entry), [adopt it](servers.md#external-servers-and-adoption) first.

The native settings GUI cannot edit object settings, so the [dashboard](dashboard.md) gives both records matcher tables: one row per matcher with the fields as chips, matcher inputs that suggest your discovered model IDs, an Edit as JSON toggle that accepts a pasted record, and edits land only when you press Apply. Editing the JSON in settings.json directly works the same.

### Which record applies

Specificity orders the matching keys: an exact key is more specific than a glob (between globs, the longer literal prefix wins), a glob than a regex (between regexes, the one later in the record wins), and everything beats `"*"`. The tiers are strict: any glob outranks any regex, however narrow the regex reads, and `"/.*/"` outranks `"*"` even though the two match the same models - it ranks as a regex. Ties barely exist: two different globs matching the same ID always differ in prefix length (equal prefixes would make them the same key), and between regexes the later-in-the-record rule decides - the same order that places the later regex nearer the model in the inheritance chain below.

**By default, the most specific matching record wins wholesale** - its fields apply, and no other record leaks in. Two directives control the flow - the giver marks fields, the receiver decides - and the receiving side always wins:

| Directive                                | Side     | Meaning                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| ---------------------------------------- | -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `"_inheritable": true \| ["field", ...]` | giver    | Mark all/listed fields inheritable: any more-specifically-matched model whose own record does not say otherwise inherits them (for fields it leaves unset; the nearest inheritable value wins per field)                                                                                                                                                                                                                                                                                                                                                      |
| `"_inherit_from": ["key", ...]`          | receiver | Inherit from exactly the named records - all their literal fields, nearest-first - and nothing else. Naming is full intent: the named record needs no `_inheritable`, its own inheritance settings do not carry over, and barriers between it and this record are bypassed. Entries are exact record keys and must also match the model - a named record that does not match contributes nothing for that model (inheritance has sources, not includes); naming a key that does not exist is flagged in the dashboard, and the rest of the list still applies |
| `"_inherit_from": true`                  | receiver | Inherit everything that reaches this record - the full view of the next broader match, marked inheritable or not; barriers still apply                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `"_inherit_from": false`                 | receiver | Inherit from nothing - fully self-contained. And since broader fields can only reach more specific records through this record's resolved view, nothing flows past it either: `false` is the barrier                                                                                                                                                                                                                                                                                                                                                          |

Inheritable fields travel along the specificity chain and must pass _through_ every record between their source and the model: each record passes upward only what it accepts itself. A record with `"_inherit_from": false` therefore cuts the line - it shields itself _and_ everything more specific from all broader records. The one way around a barrier is naming: an `"_inherit_from"` list reaches its records directly, barriers or not.

Worked example - the same family, configured two ways:

```jsonc
"litellm-vscode-chat.models.parameters": {
  "*":        { "temperature": 0.7, "top_p": 0.9, "_inheritable": true },
  "gpt-5*":   { "temperature": 0.3, "_inheritable": true, "_inherit_from": false },
  "gpt-5.6":  { "max_tokens": 8192 },
  "claude*":  { "max_tokens": 4000 },
  "claude-4": { "temperature": 1.0 }
}
```

| Model                   | Result                                           | Why                                                                                                                                                                                        |
| ----------------------- | ------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `gpt-5.6`               | `max_tokens: 8192, temperature: 0.3`             | silent, so it inherits what reaches it: `gpt-5*` marks `temperature` inheritable; the catch-all's `top_p` dies at `gpt-5*`'s barrier                                                       |
| `gpt-5`, `gpt-5.7`, ... | `temperature: 0.3`                               | best match is `gpt-5*`, which is self-contained - the catch-all's fields stop here                                                                                                         |
| `claude-4`              | `temperature: 1.0, top_p: 0.9`                   | own `temperature` wins; `top_p` crosses the silent `claude*` record untouched on its way from the catch-all. `claude*`'s own `max_tokens` does not follow: it was never marked inheritable |
| `claude-4.1`            | `max_tokens: 4000, temperature: 0.7, top_p: 0.9` | best match is `claude*`, applied wholesale, plus the catch-all's inheritable fields it leaves unset                                                                                        |
| anything else           | `temperature: 0.7, top_p: 0.9`                   | the catch-all is the best match itself                                                                                                                                                     |

The `claude-4` row is the pass-through rule in action: a record with no directives is transparent - inheritable fields cross it unchanged, still carrying their source's markings, while its own unmarked fields stay put.

An `"_inherit_from"` list curates the ancestry explicitly - and it is also the one way around a barrier:

```jsonc
"gpt-5.6": { "max_tokens": 8192, "_inherit_from": ["gpt-5*"] }
// -> max_tokens 8192 + temperature 0.3 (exactly the named record, nothing else)

"gpt-5.6": { "max_tokens": 8192, "_inherit_from": ["gpt-5*", "*"] }
// -> max_tokens 8192, temperature 0.3, top_p 0.9 - naming "*" reaches around the barrier
```

#### Edge cases

- `"_inherit_from": []` names no records, so it inherits nothing - the empty list behaves exactly like `false`, barrier included.
- The order of an `"_inherit_from"` list does not matter, and naming a record twice adds nothing: when two named records set the same field, the more specific one wins - "nearest-first" is specificity order, not list order.
- A record naming itself in `"_inherit_from"` is a no-op: it contributes its own literal fields, which the record already has - own fields always beat inherited ones.
- `"_inherit_from": false` on the `"*"` record changes nothing: the catch-all is the broadest match, so there is nothing broader to inherit or to block. Its `_inheritable` marking still gives as usual - `_inherit_from` only governs what a record receives.
- `"_inherit_from": true` reads the next broader match's _resolved view_: that record's own fields plus whatever it accepted from further out. If that record is itself a barrier, its view is just its own fields - `true` does not see past it.
- Only fields flow. A directive is an instruction on its own record: a broader record's [`_openrouter_model`](#the-openrouter-catalog), `_inheritable`, or `_inherit_from` never travels with inheritance. What an inherited field carries along is its source's `_inheritable`, `_fallback`, or `_force` marking - nothing more.
- Chains never cross levels: an entry record's `"_inherit_from"` names keys in that entry's own record, a global one names global keys. Each level resolves its whole chain independently, and only then does the entry result beat the global result field by field. Naming a key that exists only at the other level is the same as naming a nonexistent one: flagged in the dashboard, with the rest of the list still applying.

Two independent rules sit outside this flow: a server entry's record beats the global record field by field (each resolved with its own matching first), and a flowing field keeps its source record's [`_fallback`](#fallback-values-_fallback) or [`_force`](#forcing-parameters-_force) marking.

Resolution never happens per request: each model's flat result is computed once and cached - recomputed only when settings, entries, or the model list change - and requests only merge runtime values on top. The [inspectors](#inspectors) and the Diagnostics section's [Resolved models view](dashboard.md#diagnostics) render that same cached table - the fastest way to debug a matcher, and exactly what will be sent.

### Migrated from prefix keys

Keys in 0.4.4 and earlier were implicit prefixes: `"gpt-5"` also matched `gpt-5.7` and `gpt-5-turbo`. The upgrade migration of the 0.4.5 to 0.6.x builds appended `*` to every existing key (and turned the old match-everything `""` into `"*"`), so migrated configs keep matching exactly what they matched before; a config moved by hand needs the same `*` on each key that was a prefix. Keys written since use the exact-by-default rule.

Older versions also allowed server-URL-scoped keys in the global records (`"https://litellm.example.com/gpt-4"`). Their home is now the matching server entry's record; a scoped key still in a global record can never match a model ID, so it is inert, and the dashboard flags it with a hint to move it into a server entry. The full rename story: [Settings](settings.md#renamed-and-removed-settings).

## Capabilities

Capabilities are registration-time facts: they decide what a model is offered for (tools, images, reasoning), its token limits, which attachments are sent, and which endpoint carries its requests. They never change what a request asks a model to do - that is [Parameters](#parameters)' job.

Capabilities are **source-invariant**: the resolution below neither knows nor cares whether a model was discovered or [declared](#declared-models). A declared model with no server data simply resolves from the remaining sources - and [matching](#model-matching) treats its ID exactly like a discovered one, so a `"*"` record's inheritable fields or fallbacks reach declared models too.

### Capability fields

The `models.capabilities` records (global setting and [per-entry field](servers.md#per-server-model-configuration)) correct and extend what the server reports. Like `models.parameters`, the vocabulary is **open**: it is your server, and its `model_info` may carry fields this extension has never heard of, so any field name is accepted and applied. What differs between fields is only what they drive.

**The core seven** decide registration; they always resolve (built-in defaults backstop them - `max_input_tokens` by the context-minus-output derivation instead) and take positive integers or booleans:

| Field                       | Type    | What it controls                                                                             |
| --------------------------- | ------- | -------------------------------------------------------------------------------------------- |
| `context_length`            | number  | The model's context window                                                                   |
| `max_input_tokens`          | number  | The input budget; when nothing sets it, context length minus max output tokens               |
| `max_output_tokens`         | number  | The output limit, and the `max_tokens` fallback ([the exception](#the-max_tokens-exception)) |
| `supports_function_calling` | boolean | Tool-using requests (agent mode)                                                             |
| `supports_vision`           | boolean | Whether image attachments are sent                                                           |
| `supports_reasoning`        | boolean | The Thinking Effort control in the picker                                                    |
| `supports_audio_input`      | boolean | Whether audio attachments are sent                                                           |

**The consumed fields** are everything else the extension reads somewhere; each is validated for its kind, and an invalid value is flagged with the next-best source winning instead, exactly like the core:

| Field                                                                                                                                                                 | Type                      | What it drives                                                                                                                                                                                                                                                                                                                                                                                                                            |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `input_cost_per_token`, `output_cost_per_token`                                                                                                                       | cost                      | [Pricing](#pricing) in the picker and the dashboard                                                                                                                                                                                                                                                                                                                                                                                       |
| `cache_read_input_token_cost`, `cache_creation_input_token_cost`                                                                                                      | cost                      | The cache pricing figures                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `long_context_input_cost_per_token`, `long_context_output_cost_per_token`, `long_context_cache_read_input_token_cost`, `long_context_cache_creation_input_token_cost` | cost                      | Long-context tier pricing. Write these synthesized names; discovery resolves LiteLLM's threshold-suffixed wire keys (`input_cost_per_token_above_200k_tokens`, ...) into them for you                                                                                                                                                                                                                                                     |
| `supports_prompt_caching`                                                                                                                                             | boolean                   | Whether prompt-cache markers are placed on a chat-completions request - one of the capabilities that change what a request contains (`replay_reasoning_content` and `endpoint` are the others). The feature stays double-gated: the [`chat.promptCaching` setting](settings.md#prompt-caching) must be on too. A model on the [Responses endpoint](#the-endpoint) sends none regardless                                                   |
| `supports_pdf_input`, `supports_response_schema`                                                                                                                      | boolean                   | Nothing yet: both resolve and display in the [capability inspector](#inspectors) but gate no behavior - PDFs are sent to every model regardless ([multimodal input](#multimodal-input))                                                                                                                                                                                                                                                   |
| `replay_reasoning_content`                                                                                                                                            | boolean                   | Whether every replayed assistant message carries a `reasoning_content` field: the model's own unsigned reasoning from that turn, or an empty string when the turn had none. DeepSeek's thinking mode refuses a tool-using request without it. Discovery turns it on when LiteLLM reports `litellm_provider: deepseek`; set it yourself for a DeepSeek model served under another provider name, or off for a model that rejects the field |
| `supported_openai_params`                                                                                                                                             | string array              | `reasoning_effort` in the list is the second signal for the Thinking Effort control, beside `supports_reasoning`; whichever of the two resolved at the higher precedence level decides, the flag winning ties                                                                                                                                                                                                                             |
| `reasoning_effort_levels`                                                                                                                                             | string array              | The Thinking Effort menu's levels, in menu order ([per-model configuration](#per-model-configuration)). Any level name works - the menu offers your strings verbatim and sends them as-is. Decides only the menu's contents, never whether the control exists                                                                                                                                                                             |
| `endpoint`                                                                                                                                                            | `"chat"` or `"responses"` | Which LiteLLM endpoint carries the model's chat requests: `chat` is `/v1/chat/completions`, `responses` is `/v1/responses` ([the endpoint](#the-endpoint)). Absent reads as `chat`                                                                                                                                                                                                                                                        |

Cost fields take non-negative per-token cost numbers; writing a zero pair yourself means genuinely free ([pricing](#pricing)).

**Everything else** - any other field not starting with `_` - is an open extra: kept as written (any name works, even awkward ones like `toString`), resolved through the same matching, precedence, and inheritance as every other field, and shown with provenance in the [capability inspector](#inspectors) and the [Resolved models view](dashboard.md#resolved-models). Its values come only from your records: discovery reads the server's report for the core and consumed fields only, so a custom server-side field never supplies a value - its _name_ still counts as typo evidence below. Registration does not consume open extras yet; a future version may.

Validation is advisory, never gating. A field name the extension does not consume gets a "not a field this extension knows" note in the inspector only when there is real evidence it may be a typo: the server's own `/model/info` key set is known, non-empty, and does not contain the field. Without that evidence - a declared-only entry, an expected `modelInfo` failure, the `/models` fallback - there is no note at all. Either way the value is applied as an override as-is: you are always right about your own server.

### What the server reports

Discovery reads capabilities from model info:

| Capability              | Read from model info                                                                                                                                                                                           | Notes                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| ----------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Tool calling            | `supports_function_calling` (or `supports_tool_choice`); provider routes carry `supports_tools`                                                                                                                | On when undeclared; off only on an explicit `false`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| Vision                  | `supports_vision`                                                                                                                                                                                              |                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| Audio input             | `supports_audio_input`                                                                                                                                                                                         |                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| Reasoning               | `supports_reasoning`, or `reasoning_effort` among `supported_openai_params`                                                                                                                                    | An explicit `supports_reasoning: false` wins                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| Reasoning effort levels | LiteLLM's resolved `supported_reasoning_efforts` from `/model_group/info`; on a proxy from before that field, its `supports_<level>_reasoning_effort` flags and `reasoning_effort_levels` list from model info | The proxy's list is the Thinking Effort menu (`null` is the proxy saying unknown). Without the field the extension applies LiteLLM's own flag rule: a declared list wins whole; otherwise Medium and High always, Minimal and Low unless `false`, Extra High and Max only when `true`, Off unless `false` (Azure's gpt-5 family needs `true`). With no flag at all the menu falls back to its built-in list                                                                                                                                                                                                                                                                                              |
| Prompt caching          | `supports_prompt_caching`                                                                                                                                                                                      | Overridable like every field; the feature stays double-gated by `chat.promptCaching` ([Settings](settings.md#prompt-caching)) and reaches chat-completions requests only ([the endpoint](#the-endpoint))                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| Reasoning replay        | `litellm_provider`, or a providers-array entry's `provider`, equal to `deepseek`                                                                                                                               | Not a model info flag: discovery sets `replay_reasoning_content` from the provider name on both listing shapes. A model name load-balanced over deepseek and non-deepseek deployments reports nothing, so your record decides. A provider group whose entries mix deepseek and other providers resolves it to `false`, since every contributor must demand it, so a `_fallback` value does not apply there; write a plain override instead                                                                                                                                                                                                                                                               |
| Endpoint                | `mode`, or the `supported_endpoints` list, a single path included                                                                                                                                              | Authored like reasoning replay, on either listing: a `/v1/models` entry reports its own top-level `mode` (LiteLLM's listing shape), and one carrying a `model_info` object reports like a `/v1/model/info` entry. `mode` decides first: `responses` (LiteLLM's mark for o1-pro and other Responses-native models) or `chat`. The `supported_endpoints` list is read only when `mode` is neither: a Responses path with no chat path reads `responses`, a chat path reads `chat`; nothing otherwise. A pool mixing the two, or a chat deployment beside an unknown one, reports `chat`; a pool of responses deployments reports `responses`; a responses deployment beside an unknown one reports nothing |
| Pricing                 | the eight cost fields (`input_cost_per_token`, ...)                                                                                                                                                            | An input/output pair of exactly 0/0 is LiteLLM's stamp for "no pricing data" and reads as no report at all ([pricing](#pricing))                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| Token limits            | model info's token limit fields                                                                                                                                                                                | See [Token limits](#token-limits)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |

A wrong flag on the server side is worth fixing there: the extension trusts the declaration in both directions, offering what is declared and withholding what is not. When the server is not yours to fix, override the flag instead.

One asymmetry: an explicit `supports_vision: false` or `supports_audio_input: false` from the server is treated the same as no report, so an [implicit catalog match](#the-openrouter-catalog) can turn the capability back on for a well-known model ID. To keep images or audio off such a model, write the `false` yourself in `models.capabilities` - an override always wins - or disable the catalog.

### Overrides

A plain capability field says "the server is wrong (or silent) - use this": your value beats the server's, field by field.

```json
{
  "litellm-vscode-chat.models.capabilities": {
    "gpt-4": { "context_length": 128000, "supports_vision": true },
    "my-gateway-model": { "max_output_tokens": 32000 }
  }
}
```

A server entry can carry the same record scoped to its own models (`models.capabilities`, same [matcher grammar](#model-matching), no URL scoping needed since the entry already names its server); entry fields beat global ones per field. The dashboard's server form has a matching "for this server" section. Details: [Servers](servers.md#per-server-model-configuration).

### Fallback values: `_fallback`

An override says "the server is wrong"; a fallback says "in case the server is silent". The `_fallback` directive turns fields of a record into gap-fillers that apply _below_ server-reported values:

```jsonc
"litellm-vscode-chat.models.capabilities": {
  "*": {
    "_fallback": true,             // every field in this record is a fallback
    "context_length": 131072,      // used only when the server reports none
    "max_output_tokens": 8192
  },
  "qwen*": {
    "_fallback": ["supports_vision"],  // only the listed fields fall back
    "supports_vision": true,           // fills a gap; a server "false" wins
    "context_length": 32768            // not listed: a plain override, beats the server
  }
}
```

- `_fallback: true` makes every field in the record a fallback; `_fallback: ["field", ...]` only the listed ones, leaving the rest ordinary overrides. Any field the record sets can carry the mark - core, cost, or open extra alike.
- A fallback `max_output_tokens` still counts as user-set for the [`max_tokens` exception](#the-max_tokens-exception): the 4096 clamp is lifted.
- An inherited field arrives with its source's marking: a fallback stays a fallback wherever [inheritance](#which-record-applies) carries it, and a receiving record cannot re-mark fields it did not write (its own `_fallback` list may only name its own fields; the same source-side rule governs [`_force`](#forcing-parameters-_force)). Want an inherited fallback as a hard override on one model? State it there: `"gpt-5.6": { "context_length": 200000 }` - an own, unlisted field is an override, and only that model stops following the source.
- A directive list may only name fields present in its own record: naming an absent field is reported as an invalid directive, that name is skipped, and the rest of the list still applies (the same rule the receiver re-marking restriction builds on). And a known directive in the wrong record type - `_fallback` in a parameters record, `_force` in a capabilities record - is reported and ignored, while truly unknown `_` keys stay silently ignored for forward compatibility.

Like every directive, the underscore key is an instruction to the extension - it is never sent anywhere.

### The OpenRouter catalog

The extension bundles a snapshot of [OpenRouter](https://openrouter.ai)'s public model catalog and fills capability fields nothing else provides from it. The catalog carries capabilities only - token limits, vision, tools, reasoning - and never pricing: no cost field ever comes from it, explicit directive or implicit match alike ([pricing](#pricing)). Two ways a model meets the catalog:

- **Explicit**: `"_openrouter_model"` names the catalog entry for models whose ID the catalog would never guess:

  ```json
  {
    "litellm-vscode-chat.models.capabilities": {
      "my-alias": { "_openrouter_model": "anthropic/claude-sonnet-4" }
    }
  }
  ```

  Fields derived this way rank _above_ what the server reports - the directive says the server's data is not to be trusted for this model. Your explicit fields in the same record still win over the catalog's. An unknown catalog ID shows a warning in the [capability inspector](#inspectors) and the model falls back to the other sources; it is never an error. The dashboard's capability editor offers a search picker for the ID.

  And like every directive, `_openrouter_model` belongs to the record it sits in: it is never inherited - only fields flow between records - and a more specific matching record shadows it along with the rest of the record's fields, so restate the directive there if that model still needs it.

- **Implicit**: without a directive, a model whose own ID matches a catalog entry exactly (or matches the part after the `vendor/` prefix, when only one entry does) still backfills from the catalog - but only as the weakest source above the built-in defaults, so it can never displace server-reported data or your settings.

Where the data comes from, and the one network implication:

- The snapshot ships inside the VSIX and refreshes about weekly from `https://openrouter.ai/api/v1/models` - a public, unauthenticated model list. The request carries no prompts, no usage, no account data, and nothing about your servers; the refreshed copy is cached in VS Code's global storage, and a failed refresh falls back silently to the cached or bundled snapshot.
- Refresh on demand with the "LiteLLM: Refresh OpenRouter Catalog" command, or the Refresh button on the setting's dashboard row, which also shows the catalog's size and when it was last updated. A failed manual refresh reports in the row status - no popups.
- **Opting out**: set `litellm-vscode-chat.models.openRouterCatalog` to `false` to stop the periodic refresh (all catalog network) and the implicit matching; the dashboard row goes inert with a hint. Explicit `_openrouter_model` directives keep working offline from the bundled or cached snapshot - they are your stated intent and need no network.

### Capability precedence

Per field, the highest source that sets it wins - the same walk for every field, core, cost, and open extra alike. Within each record level, [the matching rules](#which-record-applies) pick among matching keys:

1. Entry `models.capabilities`
2. Global `models.capabilities`
3. Fields derived from an explicit `_openrouter_model` directive
4. What the server reports - the core and consumed fields only (absent for declared models; a 0/0 input/output cost pair reads as no pricing report at all - [pricing](#pricing))
5. `_fallback` fields (entry above global, the matching rules within each)
6. An implicit OpenRouter catalog match
7. Built-in defaults for the core: tools on, vision/audio/reasoning off, 128000 context, 16000 max output (or half the resolved context when that is smaller, so the input keeps the other half); `max_input_tokens` has no default of its own and instead derives as context length minus max output. Other fields have no default and simply stay absent when nothing above sets them, except `endpoint`, which reads as `chat` when absent

Two consequences worth knowing:

- A `max_output_tokens` you set yourself (levels 1, 2, or 5) counts as user-declared and goes out as-is when it becomes the wire value (`max_tokens` on chat, `max_output_tokens` on Responses); so does a server limit every deployment declared, a provider-less `/v1/models` row excepted. Any catalog-derived value, the built-in floor, and that row count as guesses: the request default caps at 4096 ([the exception](#the-max_tokens-exception)). To lift the cap, write `max_output_tokens` yourself.
- The catalog levels (3 and 6) carry capabilities only, never cost fields, so a price can only come from the server's report or from you ([pricing](#pricing)).

### Pricing

What a model costs comes from exactly two places - LiteLLM's `/model/info` report and your own `models.capabilities` cost fields - resolved through the [precedence](#capability-precedence) above:

- The server's report is the baseline, with one reading rule: an input/output cost pair of exactly 0/0 is LiteLLM's stamp for models with no pricing data, so it counts as undeclared - no price is shown, and stray cache or long-context costs beside the stamp are dropped with it.
- Your cost fields beat the server's field by field, like any capability override; `_fallback`-marked ones fill in only where the server reports nothing.
- A 0/0 pair _you_ write is different from the server's stamp: you said the model is free, so it prices as genuinely free - $0 in / $0 out and the cheapest badge.
- The OpenRouter catalog never supplies pricing, so a well-known model ID on a free deployment cannot inherit the public rate card.

### Token limits

Three numbers bound every request, resolved through the precedence above:

- `context_length` is the model's whole window.
- `max_input_tokens` is the input budget Copilot packs prompts against; when nothing sets it, it derives as context length minus max output tokens. A server cap under a window the server declared apart from it is served as the smaller of the cap and the window minus the resolved output.
- `max_output_tokens` bounds the reply, and doubles as the wire output limit when no parameter sets one: `max_tokens` on chat, `max_output_tokens` on Responses ([the exception](#the-max_tokens-exception)).

For a [load-balanced pool](#load-balanced-pools), the registered limits are the pool's (the strictest reported figures; a deployment that reported no input budget derives one as its window minus the merged output) - and your own override still beats the merge: a `max_output_tokens` you set counts as declared even when the deployments disagree, whereas the merged server value counts as declared only when every deployment declared one.

#### Migrated from the removed default settings

Versions up to 0.4.4 had three global fallback settings: `defaultContextLength`, `defaultMaxOutputTokens`, and `defaultMaxInputTokens`. They are gone; their values belong in a `"*"` record (the upgrade migration of the 0.4.5 to 0.6.x builds wrote it, and a hand move writes the same):

```jsonc
"litellm-vscode-chat.models.capabilities": {
  "*": {
    "_inheritable": true,
    "_fallback": ["context_length", "max_output_tokens"],
    "context_length": 100000,      // was defaultContextLength
    "max_output_tokens": 8000,     // was defaultMaxOutputTokens
    "max_input_tokens": 90000      // was defaultMaxInputTokens - a plain override
  }
}
```

The first two ride `_fallback` because the old settings only filled gaps below the server's report. The record is also marked `_inheritable: true`, because the old defaults applied to every model no matter what else you had configured: without the marking, any model with a more specific record of its own would lose the defaults wholesale; with it, they follow every model that does not opt out - each field still a fallback wherever it lands, since [inherited fields keep their source's marking](#fallback-values-_fallback).

`defaultMaxInputTokens` always outranked the server's input limit, so it moves as a plain override - same behavior, new home. Full rename table: [Settings](settings.md#renamed-and-removed-settings).

### The endpoint

`endpoint` names which LiteLLM endpoint carries a model's chat requests: `chat` (`/v1/chat/completions`, the default) or `responses` (`/v1/responses`). Discovery sets it from the server's `mode` or `supported_endpoints` ([what the server reports](#what-the-server-reports)); override it per model like any capability:

```json
{
  "litellm-vscode-chat.models.capabilities": {
    "gpt-6*": { "endpoint": "responses" }
  }
}
```

A `supported_endpoints` entry is read as LiteLLM reads it: whitespace and edge slashes trimmed, case folded, one leading slash restored, then one `/openai`, one `/v1beta`, and one `/v1` prefix peeled in that order, then everything through the last colon dropped and a leading slash restored, so `/v1/models/<name>:responses` names Responses. What remains must be `/chat/completions` or `/responses` whole, so an Azure deployment path does not count.

The word selects the path under the entry's API root and the wire shape; the root's version segment stays the base URL's and `apiVersion`'s business ([Settings](settings.md#server-entry-properties)). What changes with it:

| On the wire            | `chat`                                                                                                          | `responses`                                                                                                 |
| ---------------------- | --------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| Path                   | `/chat/completions`                                                                                             | `/responses`                                                                                                |
| The conversation       | `messages`                                                                                                      | `input` items                                                                                               |
| Output limit           | `max_tokens`                                                                                                    | `max_output_tokens`, the same [`max_tokens` resolution](#the-max_tokens-exception) under the Responses name |
| Tools                  | `{ "type": "function", "function": { "name", "parameters" } }`                                                  | `{ "type": "function", "name", "parameters" }`                                                              |
| Thinking Effort        | `"reasoning_effort": "high"`                                                                                    | `"reasoning": { "effort": "high", "summary": "auto" }`                                                      |
| A mapped level         | as written ([what a level sends](#what-a-level-sends-_picker))                                                  | as written; nothing is translated                                                                           |
| Reasoning across turns | `reasoning_content` on replayed assistant messages, when [`replay_reasoning_content`](#capability-fields) is on | `"store": false` and `"include": ["reasoning.encrypted_content"]` on every request                          |
| Your own parameters    | chat-shaped, as written                                                                                         | Responses-shaped, as written; nothing is translated                                                         |

The keys the provider owns on each endpoint are under [the pass-through contract](#the-pass-through-contract). How a conversation becomes `input` items:

| In the chat                                         | On Responses                                                                                  |
| --------------------------------------------------- | --------------------------------------------------------------------------------------------- |
| System text                                         | `system` input items; the `instructions` field is not used                                    |
| Assistant text and tool calls (chat's `tool_calls`) | message and `function_call` items                                                             |
| Tool results (chat's `tool` messages)               | `function_call_output` items; an image in a result rides a following user message, as on chat |
| Images and PDFs in user turns                       | sent, under the same [gates](#multimodal-input)                                               |
| Audio attachments                                   | not sent: the API has no audio input part                                                     |

Reasoning on a Responses model:

- **Summaries show as thinking.** Reasoning summaries the server returns stream as thinking parts; the Thinking Effort control asks for them with its `"summary": "auto"`.
- **The request opts out of a stored response.** `store` false asks the server not to keep the response for later retrieval, and `include` asks for the reasoning as encrypted content instead. The encrypted reasoning replays across a turn's tool calls. Across user turns, Copilot replays an earlier turn's reasoning only for a model that declares the Responses capability and served that turn; this extension declares none today.

Three chat-completions mechanisms do not apply on Responses: prompt-cache markers (`cache_control`; whether a prefix is cached there depends on the provider's and LiteLLM's configuration, [prompt caching](settings.md#prompt-caching)), the parser that recovers tool calls a model wrote as text, and `replay_reasoning_content`.

The capability drives chat requests only. The one-shot features (commit message, pull request description, consult, review comments) use chat completions and inline completions use `/completions`; neither reads the endpoint.

On the LiteLLM side, `/v1/responses` is native for `openai` and `azure` deployments and bridged through chat completions for providers without a Responses API of their own ([LiteLLM: Responses API](https://docs.litellm.ai/docs/response_api)). An `openai/` deployment with a custom `api_base` is forwarded natively, so a backend there that only speaks chat completions needs the bridge switched on: `use_chat_completions_api: true` in its `litellm_params`, or the `openai/chat_completions/` model prefix.

A 404 on a Responses request usually means the proxy or the model has no `/v1/responses`: set `endpoint: chat` back for that model ([Troubleshooting](troubleshooting.md#the-server-did-not-recognize-this-request--answered-404---it-responded-but-does-not-serve-the-litellm-api)). Requests on either endpoint are never retried ([timeouts and retries](troubleshooting.md#timeouts-and-retries)).

## Parameters

Parameters are what a request asks for: `temperature`, `max_tokens`, `reasoning_effort`, anything your LiteLLM deployment and model provider accept. The extension never decides them for you.

### The pass-through contract

When you configure nothing - or nothing that matches a given model - your model provider's own defaults apply: the extension injects no default temperature, no allow-list, nothing. What you do configure goes out as written, except the keys the provider owns, which follow the model's [endpoint](#the-endpoint):

| Endpoint    | Provider-owned keys                                                                                       |
| ----------- | --------------------------------------------------------------------------------------------------------- |
| `chat`      | `model`, `messages`, `stream`, `stream_options`, `max_tokens`, `tools`, `tool_choice`                     |
| `responses` | `model`, `input`, `stream`, `max_tokens`, `max_output_tokens`, `tools`, `tool_choice`, `store`, `include` |

- Every other key passes through unchanged, on either endpoint; the extension does not restrict which parameters you can set, and translates none: a Responses model takes Responses-shaped parameters (`"reasoning": { "effort": "high" }` where a chat model takes `reasoning_effort`).
- A provider-owned key in your records is ignored (the [inspector](#inspectors) shows it muted); what goes out under that key, if anything, is the provider's own doing. `max_tokens` is the one you may set all the same: the [`max_tokens` exception](#the-max_tokens-exception) fills it only when nothing of yours does, and on Responses the value goes out as `max_output_tokens`.
- Keys starting with `_` are extension directives ([`_force`](#forcing-parameters-_force), [`_picker`](#what-a-level-sends-_picker)) and are never sent.

### The session id

One header is the extension's own, and it is not a parameter: `x-litellm-session-id`, which a LiteLLM proxy groups requests by on its Logs page. It is on by default, one session per chat, the way Claude Code and opencode send theirs. [`chat.sessionId`](settings.md#reference) picks another grouping or turns it off.

| `chat.sessionId` | The session id                                                                                                                                                                                                                                                                              |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `on`             | A hash of the chat's own id when the chat client passes one, as Copilot does; else of the window's id and the last question before the assistant's first answer, or of the opening image when there is no question. Without the id, two chats that open alike in one window share a session |
| `folder`         | A hash of the open folder's path. No folder open sends nothing                                                                                                                                                                                                                              |
| `window`         | A hash of the VS Code window's own id, which changes when the window closes                                                                                                                                                                                                                 |
| `off`            | No header                                                                                                                                                                                                                                                                                   |

The one-shot features send the same header, so a commit message, a PR description, a review, a consult answer, or an inline completion counts toward the folder's or the window's session like a chat turn does. Under `on` they ride the window's session: a one-shot request has no chat to be identified by.

A compacted chat keeps its session. Copilot passes every turn of a chat its conversation id, the compaction it runs in the background included, so the session hashed from it outlives the compaction and a restart of VS Code.

The summarization request Copilot's `/compact` command makes carries no id and opens with the chat's question, or with its summary. The extension remembers under which session it last saw each opening question, 256 of them, and files the request there.

When no opening question of the request was ever filed, or its filing has been forgotten, the request rides the old hash. When another chat with the same text filed the question last, it rides that chat's session.

The hashes keep every question and path out of the header, and nothing has to be turned on in the proxy: LiteLLM writes the value to its spend log's session column as it arrives.

Anything on the server entry already named `x-litellm-session-id` wins: a credential or a custom header there keeps its value. A custom `x-litellm-trace-id` header displaces this id from the request's session. Whether the spend log row then still shows this id depends on the proxy's `request_correlation_in_logs` and `missing_session_id` settings.

### The `max_tokens` exception

The one field the extension fills in on its own is `max_tokens` (sent as `max_output_tokens` on a [Responses model](#the-endpoint), by the same chain). When neither runtime options, nor a [mapped level](#what-a-level-sends-_picker), nor any parameters record sets it, the request carries the model's resolved max output tokens:

- **as-is** when the number is declared: reported by the server (for a [pooled model](#load-balanced-pools), only when every deployment declared one), or set by you in `models.capabilities` - an override or a `_fallback` value;
- **capped at 4096** when it is a guess, a cap on the request default alone (the advertised limit stays whole): a catalog value (explicit `_openrouter_model` directive or implicit match), the built-in default, a pooled model's limit while a deployment declared none, or a provider-less `/v1/models` row's limit (LiteLLM lists the widest limit behind the name, a configured one first).

Set `max_tokens` anywhere in the [precedence chain](#parameter-precedence) and the exception never engages: the value goes out exactly as written - the extension never edits or clamps a user-set parameter, even when it exceeds the model's resolved `max_output_tokens` (the capability keeps governing registration and the input budget, not the request). Setting `max_output_tokens` in [capabilities](#capability-fields) instead does not bypass the exception - it feeds it: the fallback fires with your number, which counts as declared, so the 4096 cap never applies.

### Where parameters come from

Four sources can set a parameter for a request, listed here from lowest to highest:

1. **The global setting** - `litellm-vscode-chat.models.parameters`, keyed by [matchers](#model-matching):

   ```json
   {
     "litellm-vscode-chat.models.parameters": {
       "gpt-5*": { "temperature": 1 },
       "claude-opus": { "max_tokens": 16000, "temperature": 0.5 }
     }
   }
   ```

   Useful for models with hard requirements (gpt-5 rejecting any `temperature` but 1) or house defaults (a `"*"` key). Common parameters: `max_tokens`, `temperature`, `top_p`, `frequency_penalty`, `presence_penalty`, `stop`, `response_format`, `reasoning_effort`, `seed`.

2. **Entry parameters** - a server entry's `models.parameters`, same grammar, applied above the global record field by field; the home for server-specific values ([Servers](servers.md#per-server-model-configuration)). A request picks up an entry's parameters only when the provider group it runs through matches the entry on both label and base URL; external groups with no entry, and stale groups left behind by a label or `baseUrl` edit, get only the global setting - the dashboard says so under the server's row ([Troubleshooting](troubleshooting.md#per-server-model-parameters-are-inactive)).

3. **Picker configuration** - the per-model [Configure menu](#per-model-configuration) in Copilot's picker: the Thinking Effort level. The choice counts as user-set and is forwarded like any configured parameter: a level a [`_picker`](#what-a-level-sends-_picker) directive maps sends the parameters it names, any other level goes out under its wire key, and nothing else of the picker's reaches the request.

4. **Runtime options** - what the chat client (Copilot, or another extension calling the model) sets on the request itself.

### Forcing parameters: `_force`

Runtime options normally win - the chat client asked for something specific. The `_force` directive flips that for chosen fields, for gateways or models where your value must always win:

```jsonc
"litellm-vscode-chat.models.parameters": {
  "gpt-5*": {
    "_force": ["temperature"],   // or true to force every field in the record
    "temperature": 1,            // wins even over Copilot's runtime options
    "top_p": 0.9                 // not listed: ordinary, runtime options still win
  }
}
```

- `_force: true` forces every field in the record; `_force: ["field", ...]` only the listed ones.
- Like [`_fallback`](#fallback-values-_fallback), the marking is source-side: a forced field stays forced wherever [inheritance](#which-record-applies) carries it, and a record's own `_force` list may only name its own fields - to force an inherited field, mark it at its source (or restate it locally and force that).
- Provider-owned fields can no more be forced than set, and the force refusal spans both endpoints: a `_force` naming a key [either endpoint owns](#the-pass-through-contract) (`messages` and `input` alike) is reported in the dashboard and that name drops out of the force list, whatever endpoint the model uses; the field itself then follows the pass-through rule of the model's endpoint.
- `max_tokens` is the one owned key that CAN be forced: a forced value beats runtime options and, being user-set, is never capped by the [`max_tokens` exception](#the-max_tokens-exception).
- Forced fields from an entry record beat forced fields from the global record.

### Parameter precedence

When several sources set the same parameter for one request, the higher one wins. Within each record level, [the matching rules](#which-record-applies) pick among matching keys:

1. Forced fields ([`_force`](#forcing-parameters-_force)) - entry above global
2. Runtime options - the chat client's own request settings
3. Picker configuration - the per-model [Configure menu](#per-model-configuration)
4. Entry `models.parameters`
5. Global `models.parameters`

Any parameter left unset by all five falls through to your model provider's defaults, with the [`max_tokens` exception](#the-max_tokens-exception) above. To see how the layers resolved for a specific model, use the [inspectors](#inspectors).

## The picker

Each server entry becomes a provider group in Copilot's model picker, named after its label, with the server's models under it. Entries show the provider name the server declares (model info's `litellm_provider`, or a provider route's name) and fall back to `litellm` when it declares none; the `(cheapest)` and `(fastest)` [aggregates](#provider-routes-and-aggregates) always show `litellm`. The [dashboard's models list](dashboard.md#models) shows the same data with the exact IDs.

### Per-model configuration

Some models offer a Configure menu in the picker - this is the "picker configuration" level of the [parameter precedence](#parameter-precedence). Today it carries one control, Thinking Effort, on models that advertise reasoning support:

1. Select the model in the picker.
2. Click the "Thinking Effort" label next to the model name in the chat input.
3. Pick a level; VS Code remembers the choice for that model.

What each choice sends:

- Every request then carries the level: as `reasoning_effort` on a chat model, inside a `reasoning` object on a [Responses model](#the-endpoint). "Off" goes out as the level `none`, which turns thinking off on models that support that. A level your [`_picker`](#what-a-level-sends-_picker) directive names sends the parameters you wrote for it instead.
- "Provider default" (the initial state) sends nothing and lets your provider decide.

The menu's levels resolve per model like any capability field ([precedence](#capability-precedence)), highest source first:

1. A `reasoning_effort_levels` list in your [`models.capabilities` records](#capabilities) (entry over global). Any strings work - the vocabulary is open, and a picked level is sent as-is. An empty list you write yourself empties the menu down to Provider default.
2. The server's own resolution, where LiteLLM declares it: `supported_reasoning_efforts` from `/model_group/info`, already intersected across a [pooled model](#load-balanced-pools)'s deployments. A proxy from before that field gets LiteLLM's flag rule applied here instead ([capability fields](#capability-fields)), deployment by deployment and then intersected the same way; the cost-map lookups LiteLLM makes server-side are not available here, so a deployment with no flags on the wire reads as unknown and leaves the pool unreported.
3. A `_fallback`-marked list from your records, filling where the server reports nothing.
4. The built-in list: Off, Minimal, Low, Medium, High, Extra High, Max.

```json
"litellm-vscode-chat.models.capabilities": {
  "grok-*": { "reasoning_effort_levels": ["low", "high", "max"] }
}
```

If a picked level still turns out wrong for the model (say, Max where the provider stops at High), the request fails with the server's own error message; pick a different level and retry. The list decides only the menu: whether the control exists at all stays with `supports_reasoning` and `supported_openai_params` above.

Reasoning parameters beyond the effort level (a `thinking` block, a `reasoning` object, budgets) are not menu material. They stay in the [`models.parameters` pass-through](#parameters), unless a [`_picker`](#what-a-level-sends-_picker) entry ties them to a level.

Temperature stays free-form in `models.parameters` on purpose: the Configure menu can only render fixed choices, so the extension does not add temperature presets there.

### What a level sends: `_picker`

A `_picker` directive in a [`models.parameters` record](#where-parameters-come-from) says what each Thinking Effort level sends, under the key `reasoningEffort`. One backend reads a numeric effort and a thinking switch from its chat template instead of `reasoning_effort`:

```jsonc
"litellm-vscode-chat.models.parameters": {
  "local-vllm-model": {
    "_picker": {
      "reasoningEffort": {
        "none":   { "chat_template_kwargs": { "enable_thinking": false } },
        "low":    { "chat_template_kwargs": { "reasoning_effort": 30 } },
        "medium": { "chat_template_kwargs": { "reasoning_effort": 60 } },
        "high":   { "chat_template_kwargs": { "reasoning_effort": 75 } }
      }
    }
  }
}
```

Picking High now sends `{ "chat_template_kwargs": { "reasoning_effort": 75 } }` and no `reasoning_effort` key. Picking Extra High, which this record does not name, still sends `reasoning_effort: "xhigh"` as before.

- **As written, on either endpoint.** A Responses model takes Responses-shaped fields here too, and nothing is translated. Nesting is plain JSON, and `{}` sends nothing for that level.
- **The menu stays the capability's.** Its levels come from [`reasoning_effort_levels`](#per-model-configuration) and the server, never from the directive: a level listed only under `_picker` is not added, and a model without reasoning support shows no menu however much the directive maps. The picker describes a mapped level by what it sends.
- **The picker's precedence.** A mapped level beats the records below it and loses to runtime options and [forced fields](#forcing-parameters-_force). Its object replaces a same-named record field wholesale, like every layer does, so a key you also want under a level is repeated inside it. A `max_tokens` inside it is the output cap, in the picker's slot of the [`max_tokens` chain](#the-max_tokens-exception).
- **The record that spells it owns it.** Like every directive, `_picker` is never inherited: the most specific matching record's mapping applies, and an entry record's replaces a global one. An entry mapping spelled unusably removes the global one rather than reaching past to it, the [`_fim_template`](settings.md#record-directives) rule.
- **Keys the request never sends are dropped.** A provider-owned field other than `max_tokens`, or an underscore key, leaves a level's object and shows as not sent. A level named `default` or empty, or one whose value is not an object, makes the mapping unusable, which the dashboard reports.
- **One menu today.** VS Code's picker shows only the Thinking Effort menu, so a key other than `reasoningEffort` under `_picker` is reported in the dashboard and ignored. The directive's shape is ready for the day the picker shows more menus.
- **The [inspector](#inspectors)** lists the mapping with what every level sends and the record that declares it.

### Pricing in the picker

- The effective per-token costs - the server's report plus your overrides ([pricing](#pricing)) - are converted to the per-million-token figures the model picker and the [dashboard](dashboard.md)'s models list display, along with cache and long-context tier costs where declared.
- A _server-reported_ cost pair of exactly zero is treated as undeclared rather than free, because LiteLLM stamps zeros onto models with no pricing data. A zero pair you wrote yourself displays as free - $0 in / $0 out, with the cheapest badge.
- The cheapest/fastest aggregates carry no _server_ pricing - there the proxy's routing decides what a request actually costs - though a user cost record matching the aggregate's [suffixed ID](#provider-routes-and-aggregates) still prices it.

What requests actually cost, per server and against budgets, lives in [Usage](usage.md#the-usage-panel).

## Copilot model slots

The chat picker is not the only place Copilot chooses a model. A handful of slots drive its background work - utility tasks, inline completions (ghost text), workspace embeddings, instant apply - and some of them can be repointed at the models this extension registers. One thing to know before touching any of them: **every setting in this section is owned by VS Code or the GitHub Copilot Chat extension, not by this one**. Their IDs, allowed values, and what each slot accepts are version-dependent; this page documents them as observed, and when one does nothing on your build, check its current spelling in the Settings editor first.

| Slot                                                                      | Setting                                                  | LiteLLM models                                               |
| ------------------------------------------------------------------------- | -------------------------------------------------------- | ------------------------------------------------------------ |
| Utility tasks: chat titles, summaries, settings search                    | `chat.utilityModel`                                      | Yes, in the dropdown                                         |
| Small, fast utility tasks: commit messages, rename and branch suggestions | `chat.utilitySmallModel`                                 | Yes, in the dropdown                                         |
| Inline completions (ghost text)                                           | `github.copilot.selectedCompletionModel`                 | Version-dependent                                            |
| Workspace embeddings (semantic search)                                    | `github.copilot.chat.workspace.preferredEmbeddingsModel` | No ([embedding-mode models never register](#what-registers)) |
| Instant apply: short-context edits                                        | `github.copilot.chat.instantApply.shortContextModelName` | Version-dependent                                            |

The two utility slots are the dependable ones. Their dropdowns in the Settings UI list every model registered outside Copilot itself - this extension's included - and write the chosen model's qualified identifier for you, so set them there rather than typing the value. A fast, inexpensive model is the right pick for `chat.utilitySmallModel`.

The other three take a model identifier string in settings.json, and the vocabulary is different: they expect Copilot's internal model names, not the qualified identifiers the utility dropdowns store - which is much of why they are best-effort at best for models from this extension:

- `github.copilot.selectedCompletionModel` selects the completions model, also reachable through the Copilot menu's "Configure Inline Suggestions" > "Change Completions Model". VS Code's documentation scopes inline completions to Copilot-provided models, so builds differ on whether a model from this extension is accepted here; a silently ignored value is Copilot enforcing that scope, not a failure of the model.
- `github.copilot.chat.workspace.preferredEmbeddingsModel` names the embeddings model behind semantic search - documented for completeness, since this extension registers chat models only ([embedding-mode models never register](#what-registers)) and the slot therefore cannot point at a LiteLLM model. `github.copilot.chat.instantApply.shortContextModelName` names the short-context model instant apply uses. Both are experiment-backed Copilot Chat settings whose older `github.copilot.chat.advanced.*` spellings still appear in the wild.

A window reload (`Developer: Reload Window`) is often needed before a repointed slot takes effect.

**Where `chat.byokUtilityModelDefault` fits.** This setting decides what handles utility tasks when no explicit utility model is set and the _main_ chat model is a BYOK model - which is exactly when you are chatting on a LiteLLM model; it has no effect while the main model is Copilot's own. "Main Agent Model" (`mainAgent`) routes utility flows to the LiteLLM model you are chatting with, keeping them on your proxy and your pricing; "GitHub Copilot" (`copilot`, the default) keeps Copilot's models handling them; "None" (`none`) turns the default off. Either is a legitimate choice - and a model named in `chat.utilityModel` or `chat.utilitySmallModel` always beats this fallback.

## Multimodal input

What an attachment becomes on the wire depends on its type and the model's resolved [capabilities](#capabilities):

| Attachment                                                   | Capability gate                                                                                       | On other models                                                                               |
| ------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------- |
| Images (attachments, and images replayed from earlier turns) | Sent only to models that declare vision support                                                       | The text goes through and the images are dropped, with a note in the "LiteLLM" output channel |
| PDFs (sent as file blocks on user messages)                  | Not capability-gated (`supports_pdf_input` resolves and displays but gates nothing yet)               | A model that cannot take PDFs fails with its server's own error message                       |
| Audio (WAV, MP3; sent as audio input blocks)                 | Sent only to models that declare audio input support, and never on a [Responses model](#the-endpoint) | Dropped with an output-channel note                                                           |
| Text-decodable files (plain text, JSON, source files)        | None: decoded and sent as text everywhere                                                             | -                                                                                             |

Tool results forward text, plus images on vision models. Binary content in assistant history has no wire shape; only its text survives replay.

## Thinking, sources, generated media, and token usage

Beyond plain text, four things can come back in (or about) a reply:

- **Thinking.** Models that stream reasoning content (thinking blocks, `reasoning_content` deltas, a Responses model's reasoning summaries) show it in Copilot's thinking UI as it arrives, on VS Code builds that expose the thinking-part API. On a build without it, the reasoning is dropped with a note in the output channel, and a reply consisting only of reasoning fails with an error telling you to update VS Code; see [Troubleshooting](troubleshooting.md#common-issues).
- **Sources.** Models whose LiteLLM route returns citations or search results (web-search-enabled routes) get a Sources list at the end of the reply, deduplicated by URL.
- **Generated media.** Models that generate media in chat stream it back into the reply: generated images render in place as they arrive, and generated audio arrives as one clip per utterance, with its transcript streamed as ordinary text. Media the extension cannot decode, or that the VS Code build cannot display, is dropped with an output-channel note.
- **Token usage.** A chat-completions request asks the server for token usage; on Responses the counts arrive with the final event without an opt-in. The returned counts (prompt, completion, total, plus cached and reasoning token details where reported) are passed to Copilot for its usage display. Only these counts are taken; the raw usage record is never forwarded or logged wholesale. Server-side spend and budgets are a separate feature: [Usage](usage.md#the-usage-panel).

## Inspectors

Every rule on this page is observable. The [dashboard](dashboard.md)'s models list gives each model an Inspect action opening one panel with two provenance sections:

- **Parameters** ([effective parameters](dashboard.md#effective-parameters)): every parameter that would go out, its resolved value, and the source that set it - which record, which matcher key - with shadowed values shown beneath the winner, the [`_picker`](#what-a-level-sends-_picker) mapping with what each level sends, plus the output limit the request would carry under its endpoint's name (`max_tokens` or `max_output_tokens`) and why.
- **Capabilities** ([effective capabilities](dashboard.md#effective-capabilities)): every capability field with its resolved value and source - an entry or global record key, an `_openrouter_model` derivation, the server's report, a `_fallback` fill, a catalog match, or the built-in default - again with the shadowed values beneath.

The inspector also surfaces the diagnostics named on this page: invalid matcher keys, invalid values, unknown catalog IDs, and `_force` on unforceable keys - plus the advisory note on capability fields the extension does not know, shown only against real `/model/info` evidence and never blocking the value from applying ([capability fields](#capability-fields)). When a matcher does something surprising, start here - the answer is one Inspect click away.
