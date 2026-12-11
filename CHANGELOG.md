# Changelog

On Pi 1.5+, after `pi update --extensions` (or `--all`), the next fresh interactive launch shows entries newer than the
last version Pi recorded for this package under "Extension Updates". Pi records the version silently the first time
it sees this file, so notes start with the update after that.
Older history is in the [git log](https://github.com/jiangge/pi-cache-optimizer/commits/master).

## [2.10.13] - 2026-12-11

### Fixed

- Cache-hit counts: successful responses that report zero input, cache-read and cache-write tokens (missing usage) are no longer counted as cache misses; responses reporting cache reads with zero input still count as hits, and raw-usage fallbacks no longer report fewer prompt tokens than cached tokens (#35, thanks @hzluoty).
- Trellis session-overview churn is stripped in the prompt inputs that carry it instead of by returning a forced system prompt. When a Trellis session overview was present or the skill-list fallback ran, v2.10.12 forced the prompt, which dropped sections that Pi or later extensions add in the same run (Pi's `codemode` and MCP `mcp_servers` sections, the `model` section); these are now kept (#35). An empty `## RECENT COMMITS` block no longer swallows the next heading. Doctor reports an overview left in an input the extension does not edit.
- Skill compression on structured hosts also compresses verbose skill lists copied into `appendSystemPrompt`, context files and custom sections, without forcing the prompt; doctor names a copy it cannot edit instead of "the compressed list would not be shorter".
- A model that declares only `promptCache.short` gets Pi cache warming at the short tier when the optimizer's long retention would not reach the provider (#35), including OpenAI-compatible proxies without `supportsLongCacheRetention: true`. Where Pi still sends long retention after the optimizer's own gate (Anthropic, Bedrock, Radius, official OpenAI, endpoints with `supportsLongCacheRetention: true`, Anthropic-format cache control, OpenAI Responses explicit cache mode), long stays forced and doctor explains that warming then needs a documented `promptCache.long`.
- `/cache-optimizer fix prompt-cache` writes `{"short":300}` when the forced long retention has no effect for the model, instead of refusing, and never adds a `long` lifetime where long retention has no effect (Anthropic with `supportsLongCacheRetention: false`). Doctor warns when `promptCache.long` is declared but long retention has no effect.

### Changed

- Validated against Pi 1.9.1. `google-interactions` (Google AI Ultra) is treated as a Pi built-in transport.
- On OpenAI Completions, for short-only models no longer forced to long retention, Pi's own `prompt_cache_key` is replaced by the extension's session-hash fallback key (or no key is sent when that fallback is turned off), so the first request after upgrading may miss the provider cache once.

## [2.10.12] - 2026-12-07

### Fixed

- Anthropic cache controls are now traversed recursively through tools, system and message content (including nested single objects), so cache breakpoints are no longer missed in nested payloads.
- Stats persistence is deferred after a failed refresh instead of overwriting state without coordination; persistence resumes after the next successful refresh.
- Model, provider, API and name strings shown in diagnostics are sanitized (control characters stripped, length capped) before display.
- Command errors and atomic-file cleanup logs now report only fixed error categories or codes, without filesystem paths or details.
- Rollback backups are bound to their receipts and normalized target paths; rollback validates the backup marker, file mode and owner before restoring.

## [2.10.11] - 2026-12-03

### Fixed

- Extension providers no longer fail because of the optimizer's long cache retention (#34, thanks @brglng). The optimizer set `PI_CACHE_RETENTION=long` for the whole Pi process, and pi-devin (api `devin-connect`) reads that variable itself and refuses Devin models whose catalog retention is not 24h before any request hook can intervene. `long` is now forced only while the current model runs on one of Pi's built-in transports (`KnownApi`: OpenAI Completions/Responses/Codex, Azure Responses, Anthropic, Bedrock, Google Generative AI/Vertex, Mistral, `pi-messages`; custom `models.json` providers and proxies on these apis included). For any other api the variable is put back to its startup value (unset, `short`, or whatever you set). It is re-synced on session start, model change, each agent run and turn, just before the provider request headers, and on `/cache-optimizer enable|disable`.
- `/cache-optimizer doctor` now warns when your own `PI_CACHE_RETENTION=long` (which is still never removed) meets an extension provider that may reject it, shows `long retention: not forced for extension provider api <api>` when the optimizer leaves the variable alone, and shows `long retention: forced (native virtual model; …)` when a native virtual model keeps the forced `long`.
- A child Pi started from a Pi whose optimizer forced `long` no longer mistakes the inherited value for your own setting (the optimizer marks its forced value with `PI_CACHE_OPTIMIZER_FORCED_RETENTION=1`), so the `prompt_cache_retention` gate and doctor no longer report `user-requested-long` for it.

### Changed

- Extension providers with their own api id no longer get the forced `long`, including pi-devin models whose retention is 24h and extension providers that delegate to a built-in transport internally. Set `PI_CACHE_RETENTION=long` yourself to keep it for them.

### Known limits

- Native virtual models (`pi-virtual`) still force `long`, because Pi picks the physical model after every hook that could see it; a virtual model routed to pi-devin can still hit #34. Select the physical model directly, or run `/cache-optimizer disable` (applies to this Pi process).
- Legacy / registry routers are judged by the route they report when the hooks run; a router that fails over to an extension provider inside a single request still sends the forced `long`, and a router with its own api whose route cannot be resolved gets no forced `long` (a silent loss of long retention).
- Another extension calling an extension provider directly through `ctx.modelRegistry`, and several SDK sessions sharing one process, are outside the sync points.
- A child Pi inherits the forced-retention marker; to keep your own `long` there, run `env -u PI_CACHE_OPTIMIZER_FORCED_RETENTION PI_CACHE_RETENTION=long pi`.

## [2.10.10] - 2026-12-02

### Fixed

- `compat.promptCacheKeyMode: "disabled"` set in `models.json` now also stops this extension from adding its own `prompt_cache_key` when a provider extension supplies the model without it. Pi itself may still send a key for such a model, because it applies only `modelOverrides` compat to models an extension provider defines; `/cache-optimizer fix prompt-cache-key` now says so instead of reporting the key as already omitted. A mode other than `"auto"` or `"enabled"` from an extension provider is treated like `"disabled"`, as Pi does.
- Native virtual models: same-id providers are compared on the final `prompt_cache_key` action, so providers that all omit the key, or a mode difference while the cache-key fallback is off, no longer make the extension skip its other request changes.
- On Pi 1.6.1+, a rate-limited or server-error response that Pi retries (when `retry.provider.maxRetries` is set) no longer uses up the request's identity, so a later error notice and `/cache-optimizer fix` name the right model.

### Changed

- On Pi 1.6.1+, HTTP error diagnostics (`prompt_cache_key` or retention rejected with 400, proxy blocking with 403) also run for OpenAI-compatible providers, because Pi now reports their error responses to extensions. A 403 with a JSON body (for example no balance or a model not allowed) no longer triggers the 403 proxy-blocking advice (session-affinity headers or the OpenAI SDK's User-Agent).
- Validated against Pi 1.7.0. `compat.supportsReasoningReplay` is now a known `models.json` key.

## [2.10.9] - 2026-11-26

### Fixed

- Memory: the extension no longer keeps an ended session in memory (its extension instance and its last session context). Before, Pi kept every session ended by `/new`, `/resume` or `/fork` until `/reload`, and SDK hosts running several sessions kept every finished one. Thanks @o7w7o (#33).
- When one extension instance serves a second session after a shutdown, it publishes its prompt-cache hints for other extensions again.

## [2.10.8] - 2026-11-22

### Fixed

- Native virtual models: when several credentialed providers share the routed model id and only some set `compat.promptCacheKeyMode: "disabled"`, the extension no longer adds a `prompt_cache_key` depending on catalog order; such requests are left unchanged. Providers whose mode is `"enabled"`, `"auto"` or unset are still treated alike. Thanks @qsgy-edge (#32).

## [2.10.7] - 2026-11-21

### Fixed

- Pi 1.6.0's built-in llama.cpp models are recognised again, so they no longer get proxy and session-affinity advice meant for third-party OpenAI-compatible gateways. Pi 1.6.0 stopped setting `compat.supportsDeveloperRole: false` on them. A same-id `llama.cpp` provider that sets cache or routing overrides (`promptCacheKeyMode`, `cacheControlFormat`, `openRouterRouting`, `vercelGatewayRouting`) is no longer treated as the built-in one.

### Changed

- Validated against Pi 1.6.0. Its `models.json` compat keys are unchanged.

## [2.10.6] - 2026-11-13

### Changed

- Supports Pi 1.5.1 and 1.5.2, whose default `cacheWarming` is now `idle`. `/cache-optimizer doctor` reports Pi's actual default, reads the mode from global settings as Pi does, and notes when only project settings set `cacheWarming` (Pi ignores it there).
- Zero-price warming (the `warm` answer for models whose prices are all zero) now covers refreshes between agent runs only when you set `"cacheWarming": "idle"` in global settings yourself. With Pi's new idle default it covers agent runs only, as before, so upgrading Pi does not start paid idle refreshes on channels that bill despite zero prices.
- A model whose `compat.promptCacheKeyMode` is `"disabled"` (Pi 1.5.1+) no longer gets a `prompt_cache_key` from this extension, and the 400-error hint recommends that setting. `/cache-optimizer fix prompt-cache-key` makes no change for such a model.
- Pi's global `settings.json` is read the way Pi reads it (strict JSON, BOM stripped; an unreadable or invalid file means Pi's defaults), so a comment in the file no longer counts as an explicit `cacheWarming` choice.
- `models.json` key hints know the Pi 1.5.1 compat keys `promptCacheKeyMode`, `requiresNonNullAssistantContent`, `requiresToolsWithToolHistory` and `supportsMessageThreads`.
- Validated against Pi 1.5.2.

## [2.10.5] - 2026-11-04

### Fixed

- Skill-list compression works on Pi 1.5. Pi 1.5 reworded the path rule in its skills preamble, so the verbose `<available_skills>` list was no longer recognised and compression silently stopped (`/cache-optimizer doctor` only reported an unrecognised format). Both the Pi 1.5 wording and the earlier wording are recognised, and the compressed preamble keeps the wording Pi rendered.
- A subagent whose inherited prompt was rendered by a different Pi version (one copy of the skill list in each wording) no longer ends up with a forced system prompt: every copy is compressed as a section edit.

### Changed

- `models.json` key hints know the Pi 1.4 compat keys `imageInput` and `sendImageOptInHeader`, and the hint text no longer names a Pi version.
- Validated against Pi 1.5.0.

## [2.10.4] - 2026-10-20

### Added

- Misspelled `models.json` keys (for example `model0verrides`), which Pi silently ignores, are flagged in compat warnings, `/cache-optimizer doctor` and `fix`, with the key they probably meant. Hint only; nothing is renamed ([#30](https://github.com/jiangge/pi-cache-optimizer/issues/30)).

## [2.10.3] - 2026-10-20

### Fixed

- The verbose skill list is also compressed inside an inherited `customPrompt`, so subagents of an idle parent are no longer forced onto a full system prompt ([#31](https://github.com/jiangge/pi-cache-optimizer/pull/31), thanks @xulongwu4).

## [2.10.2] - 2026-10-18

### Fixed

- A session's usage is no longer lost on exit when its final stats write failed; the write is retried once at shutdown.

## [2.10.1] - 2026-10-18

### Fixed

- Footer stats no longer lose the previous session's usage for the day when a host keeps one extension instance across sessions (a second `session_start`).

## [2.10.0] - 2026-10-18

### Changed

- Incremental footer refresh: a tiered shard index and a non-blocking, coalesced refresh, so footer refreshes after tool calls and messages no longer block Pi ([#28](https://github.com/jiangge/pi-cache-optimizer/issues/28)). Turn it off with `/cache-optimizer config stats-incremental off` or `PI_CACHE_OPTIMIZER_STATS_INCREMENTAL=0`.
