# Token counting — per-agent field reference

> **STATUS:** written against the actual code: extraction semantics = `src/core/normalize.ts`
> (the `normalizeUsage` dispatcher), stream shapes = `src/adapters/{codex,gemini}.ts`, transcript
> tap = `src/cli/lib.ts`, pricing = `src/core/pricing.ts`. Where two code paths disagree, both are
> documented and the divergence is flagged ⚠ for the orchestrator.

Canonical convention (`core/normalize.ts` records): **`inputTokens` is uncached-only**;
`cacheReadTokens`/`cacheWriteTokens` carry the prompt-cache traffic; `reasoningTokens` is
informational. No stored grand total — derive at render time.

---

## 1. Per-agent field reference

### Claude Code (transcript tap `claude`, stream tap ready)

| Native field | Where | Meaning |
|---|---|---|
| `message.usage.input_tokens` | each transcript/assistant line | uncached input (Claude convention: cache separate) |
| `message.usage.cache_read_input_tokens` | same | prompt-cache hits |
| `message.usage.cache_creation_input_tokens` | same | prompt-cache writes (both TTLs) |
| `message.usage.cache_creation.{ephemeral_5m_input_tokens,ephemeral_1h_input_tokens}` | same, and `result.usage` | cache writes split by TTL (#105); Claude Code writes with the **1h** TTL |
| `message.usage.output_tokens` | same | completions |
| `message.costUSD` / `obj.costUSD` | same | provider-computed cost, when present |
| `result.modelUsage["<model>"].{inputTokens,outputTokens,cacheCreationInputTokens,cacheReadInputTokens}` | final result payload | per-model turn totals (camelCase) |

**→ canonical:**
- Transcript tap (`monitors/transcripts.ts parseClaudeTranscript`): use fields as-is (input already
  uncached), `costUSD` preferred, else priced through the shared `Pricer` (`core/pricing.ts`).
  `usage.cache_creation.ephemeral_1h_input_tokens` becomes `cacheWrite1hTokens` (#105).
- Stream tap (`normalizeClaude`): accepts three shapes — a flattened `ClaudeModelUsage` entry
  (`model` + camelCase fields), a snake_case assistant-usage block, or the whole `result.modelUsage`
  map (entries summed into one record; model degrades to `"a+b"` when multiple models ran).
⚠ `ClaudeModelUsage` requires a `model` key *inside* each entry, but `result.modelUsage` entries
are keyed *by* model and typically omit it — the flattened path may not match real result maps.

### OpenCode (stream tap `opencode`, SQLite tap stubbed)

Event: `message.part.updated` with `part.type === "step-finish"`.

| Native field | Where | Meaning |
|---|---|---|
| `part.tokens.input` | step-finish part | prompt tokens — **opencode already reports this as uncached input** (`normalizeOpencode` uses it as-is) |
| `part.tokens.output` | same | completions, excluding reasoning |
| `part.tokens.reasoning` | same | reasoning tokens |
| `part.tokens.cache.read` / `.write` | same | cache read / write |
| `part.cost` | same | provider-computed cost |

SQLite tap (`statsFromDb` in `adapters/opencode.ts`): readonly `bun:sqlite` over candidate paths
(`~/.local/share/opencode/storage.db`, `~/.opencode/storage.db`, macOS App Support path); stub
probes for a usage-ish table and returns `[]` until the real schema mapping lands — `harness watch`
degrades to Claude-only tailing.

**→ canonical:** `inputTokens = input` (no adjustment — do NOT subtract cache here) ·
`cacheReadTokens = cache.read` · `cacheWriteTokens = cache.write` ·
`outputTokens = output` (reasoning kept separate in `reasoningTokens`, *not* re-joined).

### Codex CLI (stream tap `codex`)

Event: `codex exec --json` → `turn.completed` with `usage`.

| Native field | Where | Meaning |
|---|---|---|
| `usage.input_tokens` | turn.completed | prompt tokens **including** cache reads and cache writes (OpenAI accounting: input + output = total) |
| `usage.cached_input_tokens` | same | cache-read slice (subset of input) |
| `usage.cache_write_input_tokens` | same | cache-write slice (subset of input); absent in older Codex versions, read as 0 |
| `usage.output_tokens` | same | completions **including** reasoning |
| `usage.reasoning_output_tokens` | same | the reasoning slice |
| `usage.total_tokens` | same | CLI grand total |

**→ canonical (the former two-path split is closed — both paths now apply the same rule):**
`inputTokens = max(0, input_tokens − cached_input_tokens − cache_write_input_tokens)`,
`cacheReadTokens = cached_input_tokens`, `cacheWriteTokens = cache_write_input_tokens`. Every
Codex path uses the one helper, `codexUncachedInput` in `src/core/normalize.ts`: the live stream,
the session files, `ach audit` and the raw normalizer. Before 0.53.0 only the cache reads came
out, so cache writes were counted (and priced) twice.
`ach stats` corrects a usage line stored before that from the Codex counts kept in its `data`; a
line without them, and a run record until `ach audit --fix`, keep the old number.

**Rollout files (`~/.codex/sessions/**/rollout-*-<threadId>.jsonl`, #140/#142).** Two
cumulative per-thread formats: legacy `token_usage_record.thread_token_usage` and modern
`event_msg`/`token_count` `info.total_token_usage` (with `info.last_token_usage` = the latest
call and `info.model_context_window`). Real files write both, but they are not one counter: a
context-compaction call is in the legacy total only, so the modern total lags after it. The
reader counts ONE format per file (legacy when present, else modern), deltas consecutive
snapshots (Trap 2), skips repeated snapshots, and lets the other format only enrich the latest
record (`extra.codex.lastCall`, `extra.codex.contextWindow`, `contextWindowSource:'token_count'`).
When the token_count line states no window, the own turn's `event_msg`/`task_started`
`model_context_window` fills it (`contextWindowSource:'task_started'`); a window stated on the
usage line wins. `session_meta.context_window` is an identifier object (`window_id`), not a
size, and is never read as a window.
`turn_context` gives the observed `model` and `effort` per turn (`extra.codex.modelSource:
'turn_context'`). A spawned or forked child first replays its parent's history (session_meta,
turn_context, and for a fork the cumulative snapshots): the first `session_meta` is the session,
replayed lines are never attributed to it, and replayed snapshots only seed the baseline. Child
sessions are found from the parent's `SubAgentActivity` events (agent_path under the parent's)
and from the child's `parent_thread_id`; `ach stats` reconciles each tree and reports how many
are complete, child-inclusive, or missing children (unknown, never zero).

For `ach run --agent codex` the stream names no model, so after the run the driver reads the
thread's rollout: observed model/effort go into `usage.model` (requested values stay labelled
`requested`), records whose model was `unknown` get the observed one (pricing is not redone),
and `usage.tokens.coverage` / `complete` say whether the stream's totals include child sessions
(they never do: `parent-only`, with `childInclusive` totals when child rollouts exist).

### Prime Agent (stream tap `prime`)

Event: `prime-agent -p --mode json` → one `usage` block `{input, output, cacheRead, cacheWrite, cost}` per assistant message, taken from `message_end` or, when prime-agent skips that event, from the `turn_end` that repeats the message; counted once per message (keyed by `responseId`). `input` is taken as the uncached prompt slice (pi convention; unverified, because the observed sessions had `cacheRead` 0). A provider-reported `cost` of 0 is treated as unpriced (`n/a`), not $0. Subagent (`rlm.spawn`) usage is not in the stream, so at `agent_end` the adapter adds the child session files under `~/.prime/agent/session-artifacts/`.

### Antigravity CLI (stream tap `agy`)

Event: `agy -p --output-format stream-json` → a `step_update` of `step_type: agent_response`
in state `DONE` (or `ERROR`) carries that model call's `usage`; the final `result.usage` is the
run sum (checked on agy 1.5.6 and 1.5.13).

| Native field | Meaning |
|---|---|
| `usage.input_tokens` | uncached prompt slice (cache reads are NOT inside it) |
| `usage.cache_read_tokens` | cached prompt tokens |
| `usage.output_tokens` | completions, thinking included |
| `usage.thinking_tokens` | thinking slice of output (kept in `reasoningTokens`, not re-added) |
| `usage.total_tokens` | input + cache read + output |

**→ canonical:** one `usage` per call; `result.usage` only adds a residual when it exceeds the
per-call sum (so nothing counts twice). `cacheWriteTokens = 0`. The stream names a model only
when `--model` is passed (`init.model`); otherwise the adapter reads the call's model from agy's
own log (`~/.gemini/antigravity-cli/brain/<conversation>/.system_generated/logs/transcript.jsonl`,
`PLANNER_RESPONSE` row with the same `step_index`). The same log is the `ach stats` transcript
source; rows of a harness-launched run are skipped there so the run counts once.

### Gemini CLI (stream tap `gemini`)

Event: `--output-format stream-json` → `result` event with `stats`.

| Native field | Where | Meaning |
|---|---|---|
| `stats.input` | result.stats | explicit uncached prompt slice — **input = prompt − cached** pre-computed by the CLI |
| `stats.input_tokens` | result.stats | total prompt tokens **including** cached |
| `stats.cached` | result.stats | cached portion of the prompt |
| `stats.output_tokens` | same | completions |
| `stats.thoughts` | same | thinking tokens (billable output) |
| `stats.total_tokens`, `stats.duration_ms` | same | CLI total and wall-clock |

**→ canonical:** the adapter prefers `stats.input` and falls back to deriving it
(`max(0, input_tokens − cached)`); `cacheReadTokens = cached`; `cacheWriteTokens = 0` (Gemini
reports no write count); reasoning kept in `reasoningTokens` without re-joining output.
⚠ `normalizeGemini` (raw-payload path) parses a *different* shape —
`stats.models.<model>.tokens.{prompt, candidates, cached, thought}` (multi-model map, `thought`
re-joined into output) — while the adapter parses the flat `stats` above. Same CLI, two wire
shapes; reconcile on merge.

### Kiro (stream tap + auto-started MITM tap, both shipped)

| Native field | Where | Meaning |
|---|---|---|
| `tokenUsage.{inputTokens,outputTokens,cacheReadTokens?,cacheWriteTokens?}` | observed API responses | per-request usage |
| `meteringEvent` | observed events | credits consumed |

**→ canonical:** `normalizeKiro` maps `tokenUsage` fields as-is (Kiro's taxonomy already treats
input as uncached); the MITM tap's `meteringEvent` credits land in `extra.credits` — metering
units, **not USD**, never priced (see §3).

#### Kiro on 2.21.x — no source carries a token count

Measured 2026-09-12 against `kiro-cli 2.21.2` (engine v2, API-key auth) with one tapped Haiku
headless run plus kiro's own session store for two probe runs. Fixtures:
`tests/fixtures/kiro/session-store-auto.json`, `tests/fixtures/kiro/session-store-haiku.json`
(sanitized copies of `~/.kiro/sessions/cli/<nativeSessionId>.json`).

| Source | Token fields it exposes | Value observed |
|---|---|---|
| MITM tap — `metadataEvent` / `meteringEvent` frames | `tokenUsage.{uncachedInputTokens,cacheReadInputTokens,cacheWriteInputTokens,outputTokens,totalTokens}` | **all `0`** on 2.21.x; on 2.28.0 no frame carries `tokenUsage` at all (tap records get `extra.tokensAvailable = false`; context % arrives on `contextUsageEvent`, credits on `meteringEvent.usage`) |
| Session store — `session_state.conversation_metadata.user_turn_metadatas[i]` | `input_token_count`, `output_token_count`, `cache_read_input_token_count`, `cache_write_input_token_count` | **all `0`** |
| Stream / ACP `metadata` frames | *(no token field at all)* | — |
| v3-engine session store — `<sessions root>/<16hex>/sess_<id>/messages.jsonl` (2.28.0) | *(no token field at all)*; carries `session_metadata` `contextUsage.usagePercentage` and one `usage_summary` (`promptTurnSummaries[].usage` = credits) per prompt turn | — (fixture: `tests/fixtures/kiro/v3/`) |

**kiro-cli 2.28 reports no token counts on any surface** (wire, v2 store zeros, v3 store, ACP).
Credits and context % are real. The v3 store is read by `readKiroSessionStore` for `sess_<id>`
native session ids (`parseKiroV3Session`): credits are summed per unique `executionId` (one
`usage_summary` per prompt turn, so a rewritten record replaces rather than adds), the latest
`usagePercentage` is the context reading, and the store is tagged `hasTokenData:false` so it
never makes tokens "available" and never contributes zero totals.

So on this version **every token counter in every available source is zero**, and a zero there is
indistinguishable from "not reported". The harness therefore reports `usage.tokens.available =
false` and every renderer (`harness run` summary, `harness dash`, the HTML report) prints `n/a`
for input/output/cache — never `0`. USD follows: nothing maps credits to dollars, so
`usage.usd.available = false` and the cost cell is `n/a`, never `$0.0000`. Passing `--budget-usd`
to a kiro run emits
`budget: usd cap is not enforceable for kiro (credits only); wall/idle/maxTurns still apply`.

**What kiro *does* expose, and where it is read:**

| Signal | Source field | Surfaced as |
|---|---|---|
| credits (authoritative charge) | stream `metadata.meteringUsage[].value` (cumulative) > session store `metering_usage[].value` > tap `meteringEvent.credits` | `usage.credits.value` (authoritative); `RunRecord.totals.credits` is the sealed stream/tap sum and can be far too low on kiro V3, so it is provenance `estimated` when `usage.credits.incompleteSources` has `tap` (#158); every source kept in `usage.credits.sources` |
| effective model | session store `rts_model_state.model_info.model_id`, per-turn `model` | backfilled onto token records whose `model` was `"unknown"` (post-hoc: pricing is NOT re-run, USD stays unavailable) |
| context-window occupancy | `context_usage_percentage` / `final_context_usage_percentage` × `model_info.context_window_tokens` | `usage.context` (`source:'derived'`), rendered `ctx ≈ N tok (p%)`, `RunRecord.totals.contextTokens` |

The three credit sources are reconciled to **one** charge in `src/core/usage-availability.ts`
(authority order above, tolerance `1e-9`); they are never summed together, and any disagreement
becomes a run warning naming all three values. Context tokens are **derived, not billed** — the
`≈` and the separate column are deliberate, and a window taken from the fallback table is marked
`windowSource:'assumed'`. `usage.context.tokens` is an occupancy **estimate** (percentage × window,
window labelled by `windowSource`) and is never folded into token totals.

Window precedence (#137): kiro's session store `context_window_tokens` (`'session-store'`) >
a window **derived** from the v3 `session_info_update` `_meta.kiro` breakdown (`'derived'`) >
an assumed 200k (`'assumed'`; v2 runs without a store window — a v3 window is not reused across
runs). The derivation is `tokens / (percent/100)` of the category with the largest token count
(>= 1000 tokens, percent > 0), snapped to the nearest known size (128k, 200k, 256k, 400k, 1M, 2M)
within 15%. Do **not** sum the categories' tokens and divide by `usagePercentage`: category
`tokens` are client estimates that go stale (a later update can report `yourPrompts` as 0 tokens
at 2.3%), while their `percent` values track the real percentage. `usage.context.percentage`/`tokens`
are the END reading (last update); `startPercentage`/`startTokens` are the FIRST (v2: first
`metadata` frame before the reply; v3: first nonzero `context_usage` update), present only when
known. `usage.context.breakdown` (v3) is the first update's category → tokens map.

Nothing here is fabricated: a field the store does not carry comes back `undefined`, not `0`.
Re-derive by symbol: `parseKiroSessionStore` (`src/adapters/kiro-session-store.ts`),
`computeUsageAvailability` (`src/core/usage-availability.ts`).

---

## 2. Double-counting traps

**Trap 1 — iterations[] / aggregate double-read.** Claude streams carry per-assistant-message
usage *and* the final `result.modelUsage` aggregate; `normalizeClaude`'s map path additionally
sums entries itself. A tap that sums transcript messages *and* consumes the final result (or lets
two taps write the same run) counts the turn twice. Rule: one tap layer per run; the transcript
tap writes per-line records, the stream tap writes per-usage-event records, never both.

**Trap 2 — cumulative vs delta.** Codex's protocol exposes `total_token_usage`
(session-cumulative) alongside `last_token_usage` (this turn). Writing cumulative numbers into
per-turn rows makes every turn repeat the whole session and inflates dashboards quadratically.
Use the per-turn delta, or delta consecutive cumulative records. The stream tap consumes
`turn.completed` usage (per-turn); the rollout reader deltas consecutive cumulative snapshots.

**Trap 3 — cached-in-input asymmetry.** Three conventions:

| Provider | Cache inside reported input? | Canonical `inputTokens` |
|---|---|---|
| Claude | **No** (separate `cache_*_input_tokens`) | as-is |
| Codex/OpenAI | **Yes** (`cached_input_tokens` and `cache_write_input_tokens` ⊆ `input_tokens`) | `input − cached − written` |
| Gemini | **Yes** (`cached ⊆ input_tokens`) | `input` field if present, else `input_tokens − cached` |
| Prime Agent | **No** (assumed; separate `cacheRead`/`cacheWrite`) | as-is |

Adding cache reads on top of an input that already contains them double counts; forgetting to
subtract for codex overcounts fresh input. The former live instance (`adapters/codex.ts` emitting
unadjusted input) is closed — both codex paths subtract now (§1). Also never compare raw `input`
across providers without normalizing first.

**Trap 4 — reasoning-token placement.** Codex bills reasoning inside `output_tokens` (with the
slice repeated in `reasoning_output_tokens`); Gemini reports `thoughts` separately from
`output_tokens`; OpenCode keeps `reasoning` separate. `sumTokens` treats `reasoningTokens` as
informational — never add it to `outputTokens` for codex (already inside), and cost math uses
each provider's own billed categories. The desk host meter writes opencode's reasoning count to the raw line's `reasoningTokens` (informational, as a delta per step) and does not add it to `outputTokens` or to the priced total, matching `normalizeOpencode`.

**Trap 5 — per-step input re-sends context.** Every step re-sends the growing conversation, so a
multi-step run legitimately bills far more input than the final context size suggests. Not a bug;
a tap must not "correct" it by keeping only the last step.

## 3. Cost formula

`core/pricing.ts` (`Pricer.price`), per model record:

```
write1h  = clamp(cacheWrite1hTokens ?? 0, 0, cacheWriteTokens)
cost_usd = ( inputTokens                   × price.input
           + cacheReadTokens               × price.cache_read
           + (cacheWriteTokens − write1h)  × price.cache_creation
           + write1h                       × (price.cache_creation_1h ?? price.cache_creation)
           + outputTokens                  × price.output ) / 1_000_000
```

- Embedded fallback table (LiteLLM-verified per-1M USD): `claude-sonnet-4` 3/15/0.3/3.75/6,
  `claude-opus-4` 15/75/1.5/18.75/30, `claude-opus-5-5` and `claude-opus-5-6` 4/20/0.2/5/8, `claude-sonnet-5-6` 2/10/0.1/2.5/4, `gpt-5` 1.25/10/0.125/0,
  `gemini-2.5-pro` 1.25/10/0.31/0 (fields: input/output/cache_read/cache_creation/cache_creation_1h).
- **Cache writes are billed per TTL (#105).** Anthropic bills a 5-minute cache write at 1.25×
  input (`cache_creation`) and a 1-hour write at 2× input (`cache_creation_1h`; LiteLLM field
  `cache_creation_input_token_cost_above_1hr`). Claude Code writes its prompt cache with the 1h
  TTL, and its usage records split writes in `usage.cache_creation`. Every Claude parser (stream
  adapter, transcript monitor, normalizer, `ach audit`) carries the 1h count as
  `CanonicalTokenRecord.cacheWrite1hTokens`. `cacheWriteTokens` stays the total (5m + 1h), so
  every token counter is unchanged. When a record has no split (older CLIs, other agents), every
  write bills at the 5m rate. That fallback under-prices real Claude Code runs by 0.75× input per
  written token. A model with no 1h rate bills a 1h split at `cache_creation`. An override-file
  entry replaces the whole bundled entry, so an override without `cache_creation_1h` bills every
  write at its `cache_creation`.
- **Multi-model records and the TTL split.** `result.modelUsage` slices carry no TTL split. Only
  the aggregate `result.usage` does. The pricer applies the record-level 1h share
  (`cacheWrite1hTokens / Σ slice cacheWrite`, clamped to [0, 1]) to each slice's writes, unless a
  slice carries its own `cacheWrite1h`. This apportionment is an estimate. It only affects
  computed costs (`--cost-mode calculate`, `ach audit`), because `auto` prefers each slice's
  CLI-reported `costUsd`.
- **Two-step prices.** Claude Haiku 5.5 costs more when a request's prompt is over 100,000 tokens,
  and then every token of that request does, output included. The prompt is
  `inputTokens + cacheReadTokens + cacheWriteTokens`; exactly at the limit is still the lower
  step. The step is chosen per request, never per run: a parser that reads one usage row per
  request sets `CanonicalTokenRecord.requestPromptTokens` (the whole prompt of the request the
  record belongs to, also when the record is only a streamed piece of it).
  - A message can grow over the limit while it streams. A later piece then carries
    `extra.priorRequestTokens`, the tokens of the same request already recorded, and its cost
    includes what those still owe at the higher price, so the pieces add up to the price of the
    finished request. If Claude Code later rewrites a message as several requests, the pieces
    already priced in a live run stay as they were.
  - Codex reports running totals. A record is one request when it equals the call Codex names as its
    last; otherwise it is a total. Its prompt is `inputTokens + cacheReadTokens +
    cacheWriteTokens`, which is Codex's own `input_tokens`.
  - A stated cost of 0 for used tokens is no price on a two-step or removed-price model, since
    subscription logins state 0 for every run. Vendor-metered records, desk-host lines and
    `--cost-mode display` keep it, and so does every one-price model.
  - A record without `requestPromptTokens` is a total. At or under the limit its cost is exact,
    since no request in it can be longer. Over the limit the step is unknown: a cost stated by the
    CLI is used when there is one, else the cost uses the lower price and is marked as an
    **estimate**, with the reason, because it may be too low. See
    [PROVENANCE.md](PROVENANCE.md#cost-estimates).
  - In the data file an entry turns this on with `price_step_prompt_tokens` (a multiple of 1000)
    plus the per-token `*_above_<N>k_tokens` fields for that limit. A missing upper price is an
    error, not a 0. A local cost map uses the same fields (a broken map is
    ignored with a warning, as always). Entries that carry `*_above_*` fields
    without `price_step_prompt_tokens` are priced at their base rate.
  - Two-step models today: `claude-haiku-5-5` (100,000), and `gpt-5.6`, `gpt-5.6-sol`,
    `gpt-5.6-terra`, `gpt-5.6-luna` and `gpt-6-astra` (272,000). Each entry links the vendor page
    it was checked against (`source`).
- **Removed prices.** An old model whose price was taken out of the table keeps an entry with
  `price_removed: "<date>"` and its token limits. A run on it has no price: the cost is `n/a` with a
  warning, never 0 and never the price of a model with a shorter or similar name. Plain
  `claude-sonnet-4` and `gemini-3-pro` are other entries and keep their one price. A cost the CLI
  stated is still used, and the context meter still knows its window. A local cost map can price it:
  write the model as the table does (`claude-sonnet-4-5`, `gpt-5.5`), which also covers its other
  spellings (`claude-sonnet-4.5`, `gpt-5-5`).
- **Old runs under `ach audit`.** Driver transcripts written before #105 kept no split in their raw
  usage payload, so audit reprices them with every write at 5m, the same rule their recorded cost
  used. Both sit below the CLI-reported cost. A `claude-opus-5-5` run recorded before #105 still
  shows cost drift, because audit reprices it with the corrected rates (any pricing-table change
  surfaces that way). A replay whose two-step price is unknown has no cost to compare, so audit
  does not report cost drift for it.
- External LiteLLM-style cost maps are accepted via `createPricer(costMapPath)`, in per-1M fields
  or per-token fields (auto-scaled ×1e6); `resolveAlias` strips provider prefixes, date stamps,
  and `-latest/-preview` so `anthropic/claude-opus-4-20250514` matches `claude-opus-4`.
- Unknown model → `NaN` + warning surfaced in `RunResult.warnings` — cost is never silently 0
  (exception: credit-metered kiro records, below). When the CLI itself stated a finite `costUsd`
  for that usage event (claude on a model missing from the price table), the driver adds that
  reported figure to the run total and labels the source `reported`, so the RunRecord total and
  `ach stats` (which already prefers the reported cost) agree. The warning is still emitted.
- `ach stats` attributes driver NDJSON usage lines to a run by the `ach_chain.run` id they carry
  (`StatRecord.runId`), because those lines often have `sessionId: null`. The desk, cwd, branch
  and pr dimensions look up by run id first, then fall back to agent+session.
- **Reported beats computed (by default):** the transcript tap prefers `costUSD` when the row
  carries it; the driver accumulates computed cost otherwise. `ach stats` makes this a choice
  (below) instead of a silent blend.
- The CLI transcript tap prices unpriced rows through this same `Pricer` (`cli/ach.ts`) — the
  old `cli/lib.ts estimateCostUsd` prefix table is gone (that merge is closed).

### Offline pricing, snapshot stamp and refresh (#40)

Pricing never touches the network. The price table is `src/core/pricing-data.json`, a static
JSON import compiled into every distribution, layered over a small embedded table
(`FALLBACK_PRICES` in `src/core/pricing.ts`) and, optionally, a local cost-map file
(`AGENTIC_CODING_HARNESS_PRICING_OVERRIDE` or `createPricer(path)`). There is no price fetch and
no live refresh.

**Snapshot stamp.** The file carries two top-level non-model keys: `snapshotDate` (YYYY-MM-DD, when
the entries were last refreshed) and `sourceUrl` (the LiteLLM file they are extracted from).
`parsePriceMap` skips both keys. `ach stats --json` adds a `pricing` block:
`{ snapshotDate, sourceUrl, modelCount, ageDays, stale, staleDays, source }`, and the web
dashboard's `GET /api/stats` carries the same block. `source` is `bundled`, `cost-map` (a local
override file was layered on), or `embedded-fallback` (the bundled extract is empty or unreadable,
so only the embedded table prices; `ach` degrades to it rather than crashing). The pricer also
answers `sourceOf(model)` per exact key: `cost-map`, `bundled`, `embedded-fallback`, or null.
(The bundled file is a static import, so it cannot be "removed" at runtime; the
embedded-fallback path is exercised by passing an empty extract to `createPricer`.)

**Staleness.** When the snapshot is older than 180 days, `ach stats` prints one `[notice]` line on
stderr (stdout and `--json` stay clean). `AGENTIC_CODING_HARNESS_PRICING_STALE_DAYS=N` moves the
threshold; `0` silences the notice.

**`--offline`.** `ach stats`, `watch`, `dash` and `web` accept `--offline`. It installs a guard on
`globalThis.fetch`, `node:http`/`node:https` `request`/`get` (options override the URL host, as in
Node), `net.connect`/`net.createConnection`, `tls.connect` and `dns.lookup`, and re-syncs the ESM
named exports so `import { get } from "node:https"` is covered too. Any call to a non-loopback host
throws `OfflineViolation` naming the destination (`src/core/offline.ts`). `OfflineViolation` is a
`HarnessError` with code `OFFLINE_VIOLATION` (exit 1), so the CLI prints one clean `harness:` line
with no stack. `ach watch --offline` exits 1 on a violation instead of ignoring it. Unix-socket
(IPC) connects are not network calls and stay allowed. Loopback (`localhost`,
`127.0.0.0/8`, `::1`) stays allowed because it never leaves the machine (the web server's own
UI, the kiro IDE CDP port). `ach web --offline --source https://...` is refused up front; a
loopback `--source` is fine. The only outbound `fetch` sites in the code are the web HTTP run
source and the kiro IDE CDP probe, neither on a pricing path.

**CI guarantee.** The pricing and stats test files import `tests/support/no-network.mjs`, which
replaces `fetch`, `http`/`https` `request`/`get`, TCP `net.Socket.connect` and `dns.lookup` with
stubs that throw `NetworkBlocked` (unix-socket/IPC connects and `listen()` are untouched). Spawned
`ach` subprocesses inherit it through `NODE_OPTIONS`. A fetch added to a pricing or stats path
fails `npm test`. `tests/offline-pricing.test.ts` proves the guard itself trips.

**Refreshing the snapshot** (manual, no generator; by hand so a human reviews the diff):

1. Download LiteLLM's `model_prices_and_context_window.json` (the URL in `sourceUrl`).
2. Copy the entries for the models you care about into `src/core/pricing-data.json`, keeping keys
   sorted and the existing LiteLLM field names (`input_cost_per_token`, `cache_read_input_token_cost`,
   `max_input_tokens`, ...). Keep any hand-set entries for models LiteLLM lacks (those name
   their price page in `source`).
3. Run `node scripts/stamp-pricing-snapshot.mjs` (today, UTC) or pass `YYYY-MM-DD` for the date of
   the extract. It rewrites only the `snapshotDate` line.
4. `npm test` (`tests/bundled-pricing.test.ts` and the pricing suites), then commit.

### `ach stats --cost-mode` and cost provenance

Why the modes exist: a CLI-reported cost and our token × bundled-price math disagree in
practice. The bundled LiteLLM extract drifts from the vendor's live price list, cache tiers and
TTLs are billed differently from how they are logged, and enterprise or negotiated rates never
appear in any public table. Blending the two into one number hides which one is wrong. So
`ach stats --cost-mode <mode>` (env `AGENTIC_CODING_HARNESS_COST_MODE`; the flag wins; a bad
name errors with the valid list) lets you pick:

| mode | per-record cost | use it when |
|---|---|---|
| `auto` (default) | CLI-reported when present, else computed | historical behavior; best single number |
| `calculate` | always tokens × bundled price, even when a reported number exists; multi-model slices are priced from their own tokens, never from their reported `costUsd` | one consistent methodology across agents |
| `display` | CLI-reported verbatim; `null` when absent, never computed | reconciling with a vendor dashboard or invoice |

Every JSON bucket (`total`, `byAgent.*`, `byDay.*`) carries `costSource`: `"reported"` or
`"computed"` when all of its cost-bearing records share that source, `null` when none carried a
cost or when both contributed, plus `costBySource: {reported, computed}` (USD, `null` for a
source nothing used). A bucket whose records all lack a cost has `costUsd: null` in every mode
(before 0.53.0, `auto` said `0`); a bucket with no records, or one that really cost nothing, says
`0`. Every bucket also carries
`unpricedRecords` (0.11.1): how many of its records got no cost under the active mode (in `auto`,
an unknown model with nothing reported). They count in `records` and the token sums but not in
`costUsd`. When only some records have a cost, `costUsd` is a lower bound and the bucket also has
`costPartial: true`; text rows append `unpriced=N`, then `costPartial=true`, and `ach status` reports the
same count as `today.unpricedRecords`. When no record in a text row has a cost, the row shows
`cost=n/a`. A bucket with estimated costs in it carries
`estimatedRecords`, present only when > 0. One deliberate change
from pre-0.11.0 `auto`: a harness-state line that carried NO `costUsd` used to contribute `$0`
(the store defaulted it); it is now priced from its tokens like any other unreported record, and
labelled `computed`. Machine
transcripts (`scanAll`) carry no reported cost, so they are computed-only; harness-state records
are reported when their line carried `costUsd`.

**Disagreements:** whenever a record has both values and they differ by more than 1%
(`|reported − computed| / max(|reported|, |computed|)`), stats prints a `[warn] cost
disagreement:` line on stderr with both values and the delta (first 10, then a count), adds a
`disagree` row to the table, and reports the count as `total.costDisagreements`, in every mode.

Driver runs: `RunRecord.totals.costSource` is `"computed"` when `cumulativeCost` came only from
token math, `"reported"` when it came only from CLI-reported multi-model slice costs, and absent
when both (or neither) fed it. The number itself is unchanged.

Every bucket and every RunRecord also carries a sibling `provenance` map
(`reported | computed | estimated` per field). There, a blended cost is labelled `computed`, and
the dash, web UI, stats table and report mark computed numbers with `*` and estimated ones with
`≈`. See [PROVENANCE.md](PROVENANCE.md) for the per-number table.

### Credit metering (kiro) and multi-model runs

- **Kiro: credits are the only signal.** Under the tap kiro-cli runs `--agent-engine v2` (v3's
  model-catalog fetch dies behind mitmproxy); the v2 wire exposes no model id and no usable token
  counts, so `meteringEvent` credits are the metering unit. They ride `extra.credits` — kiro
  units, **never USD** (the pricer returns 0 silently for credit-metered records instead of
  spamming an unknown-model warning). A/A-verified: the tap's records match kiro's own session
  file (`~/.kiro/sessions/cli/<uuid>.json`, `metering_usage`) bit-for-bit; credits surface in the `harness run`
  summary, the registry `totals.credits`, and dash's CREDITS column.
- **Multi-model records price per-slice.** Claude aggregates mix models (a haiku sub-agent probe
  inside an opus run), and pricing the aggregate at one rate underprices (observed $0.0214 vs the
  true $0.1028). The pricer sums per-model slices from `extra.raw.models` — each slice's
  CLI-reported `costUsd` when present, else its tokens at its own model's rates; one unpriceable
  slice voids the record (NaN + warning, never a partial sum). The record's model label is the
  dominant slice by cost (fallback `multi`), never first/last key order.

---

## 4. Normalized usage/cost on the run result (#7)

`RunResult.usage.cost` (type `ReportedUsageCost`, computed in
`src/core/usage-availability.ts`) is the one normalized shape consumers read
instead of re-parsing adapter stdout:

```ts
result.usage.cost = {
  costAvailability: 'reported' | 'unavailable',
  reportedCostUsd: number | null,   // null exactly when "unavailable"
  tokens?: {                        // run totals, canonical field names
    inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens,
    reasoningTokens?
  }
}
```

- **`reported` only when the provider itself stated a USD figure** — claude
  `result.total_cost_usd` (whole-run) and opencode `step-finish` `cost`
  (per-step, summed). Codex and Gemini emit token usage but no native cost;
  kiro is credits-only. In those cases: `'unavailable'` + `null` — never the
  pricer's estimate (`usage.usd`) and never kiro credits laundered into USD.
  This is the figure as stated: a subscription login states 0, so a `reported` 0 does not mean the
  run was free. `usage.usd` is the cost to show.
- `tokens` totals follow the same truth rules as the registry counters:
  placeholder records (`extra.tokensAvailable === false`, kiro 2.21.x) are
  skipped, and the key is omitted entirely when nothing usable remains. For
  kiro the session store's per-turn counts win when it carries real ones.
- Provider comparison/scoring is out of scope by design: the field surfaces
  the numbers, it never ranks them.

---

## 5. Context-window pressure for every agent (#21)

Kiro's occupancy comes from its session store (§1). For **claude, codex,
gemini, agy and opencode** the driver runs a context meter
(`createContextMeter`, `src/core/context-meter.ts`) over the event stream and
fills `usage.context` when the kiro path left it unavailable.

**Occupancy** = `inputTokens + cacheReadTokens + cacheWriteTokens` of the
latest usage record (canonical `inputTokens` is uncached-only, so this is the
full prompt the model saw). **Window** = `max_input_tokens` for the model in
the bundled LiteLLM extract (`src/core/pricing-data.json`, extract of
2026-09-10; alias-resolved with the pricer's `resolveAlias`). An explicit
window tag on the model id (`claude-sonnet-4-5[1m]`) wins over the table.
Model resolution order: the usage record's model → a model named by a
step/message event → the RunSpec `model`.

| Field | Meaning |
|---|---|
| `estimated: true` | Computed by the meter (usage ÷ bundled table), not reported by the provider. `false` when the window was reported. |
| `windowSource: 'assumed'` | Window from the bundled table. |
| `windowSource: 'reported'` | Window the agent reported for this run (`usage.extra.modelContextWindow`, e.g. codex rollout `model_context_window`); wins over the table and the `[1m]` tag (#141). |
| `windowSource: 'derived'` | kiro v3: window derived from the `context_usage` breakdown (#137). |
| `basis: 'last-call'` | Latest single model call: claude assistant-message usage, opencode step-finish, or native latest-call usage on `usage.extra.lastTokenUsage` (e.g. codex rollout `last_token_usage`). A real occupancy reading, with `percentage`. |
| `basis: 'turn-total'` | Only aggregate usage was seen: a record summed over a turn's model calls (codex `turn.completed`, gemini `result.stats`, a claude `result` with no per-message usage). **Cumulative tokens, not occupancy** (#141): repeated input across calls is not what currently fits in the window. `tokens`/`cumulativeTokens` carry the count, `percentage` is **absent** (never a >100% figure, never clamped), and every surface renders occupancy `n/a` beside a labelled cumulative count (dash `n/a (cum 3.0k)`, report `ctx n/a · cumulative 3,000 tok`, CLI `ctx n/a (cumulative 3,000 tok, not occupancy)`, web `Σ3.0k cum` with no bar). Pre-#141 records that stored a turn-total percentage render the same way. |
| `cumulativeTokens` | input + cache tokens of the latest aggregate (turn-total) record; present only on a turn-total reading (equals `tokens`). Not occupancy. |
| `toolOutputTokens` / `toolOutputShare` | Estimated (chars ÷ 4) size of every tool result seen in the stream, and its share of `tokens` (capped at 1; last-call only). **Omitted, not 0**, when the run had no tool events. |

**Native latest-call usage (#141).** An agent that reports its own per-call
usage and window rides them on a `usage`/`message`/`model_call_end` event's
`usage.extra`: `lastTokenUsage: { inputTokens, cacheReadTokens?,
cacheWriteTokens? }` (canonical, non-overlapping fields: `inputTokens` is the
uncached slice) and `modelContextWindow: number`. The meter then reports
`basis: 'last-call'` even for a turn-total agent, and `windowSource:
'reported'`. Each latest-call reading **replaces** the previous one, so a
smaller call after compaction lowers the reading; the meter never takes a max
over the run. A reported window persists for the rest of the run.

**Codex runs (`ach run --agent codex`).** The `codex exec --json` stream only
reports turn totals, so on its own a codex run is `turn-total`. After the run
the driver reads the thread's rollout (above) and feeds the newest parent
record of THIS run's turns that has `extra.codex.lastCall` to the meter as
native latest-call usage (`inputTokens = lastCall.input`, uncached; cache read
and write alongside; `modelContextWindow = extra.codex.contextWindow` when
stated), before the final snapshot is sealed. So the run summary, registry
record, report, `ach stats --json` context rows and `totals.contextTokens` show
a `last-call` reading with a reported window when the rollout has one; a
rollout without per-call usage leaves the run `turn-total` (n/a, cumulative).
Child sessions never contribute (their context is their own), and the reading
is not written to the transcript, so tokens, cost and the hash chain are the
stream's. The web feed's per-frame gauge runs over the transcript only, so its
codex frames stay turn-total; the run-detail verdict shows the last-call reading.

- **Unknown model and no reported window → `available: false`** (dash/report
  render `n/a`); the meter never guesses a window. Codex's stream names no model, so a codex run
  without `--model` is `n/a`; the same holds for gemini (its `init` model is
  not bridged today). agy runs name their model, but no model agy lists today
  (`gemini-4-*`, `gemini-3.8-flash-*`, `gemini-pro-orchestrator*`) has a known window, so their gauge is `n/a` too.
- **Overflow warning:** a `budget.alert` event at 85% with metric `context`,
  persisted in `RunRecord.alerts` for dash/web. It uses the shared cooldown
  state in `alerts.json` (see [Budget alerts](BUDGET-ALERTS.md)). It fires only
  on a known `last-call` basis; cumulative usage is not evidence of pressure.
- **`ach stats --json`** gains an additive `runs` array, one row per registry
  run (`<stateDir>/runs`), filtered by `--agent` / `--days`:

  ```ts
  {
    runId, agent, startedAt, status: string | null, model: string | null,
    contextPercentage: number | null,   // occupancy; null = unknowable or turn-total, never 0
    contextTokens: number | null,       // occupancy; null for turn-total
    cumulativeTokens: number | null,    // #141: aggregate usage, not occupancy
    windowTokens: number | null,
    windowSource: 'session-store' | 'derived' | 'assumed' | 'reported' | null,
    basis: 'last-call' | 'turn-total' | null,
    estimated: boolean,
    toolOutputShare?: number            // omitted when no tool events
  }
  ```
- **Claude `<synthetic>` messages** (text the CLI writes itself, e.g. "Credit
  balance is too low", with all-zero usage) are not model calls: the meter
  skips their usage and never adopts `<synthetic>` as the model.
- **Per-frame readings in `ach web`:** the server runs one meter per run
  socket over the transcript in order and stamps each event it sends with an
  additive `ctx` field (`src/web/context-frames.ts`): `tokens`, `basis`,
  `fresh` (this event fed the reading; tool rows carry it forward with
  `fresh:false`), `seq` (ordinal of the distinct reading), `delta` of that
  reading against the previous distinct one (on every frame of the reading;
  the feed draws `+Δ` once per `seq`, on the first drawn row), the
  `input`/`cacheRead`/`cacheWrite` breakdown on fresh frames, and
  `window`/`pct`/`warnAt` when the window is known and the basis is
  `last-call` (a turn-total frame never carries them; the feed shows
  `Σ<tokens> cum` with no bar). No meter (kiro, custom
  agents), no usage yet, or the #59 `ach.seal` record → no field. The feed
  only renders it. Compaction is not marked: no adapter bridges a compaction
  event (claude's `system` lines other than `init` are dropped in
  `adapters/claude.ts`), and the feed does not guess one from a drop.

---

## 6. `ach stats` dimensions: model, project, cache-hit ratio (#27, #43, #69)

Implemented in `src/cli/stats-dims.ts` (`aggregateDims`) and
`src/core/cache-ratio.ts` (`cacheHitRatio`); the base `aggregate()` in
`src/cli/lib.ts` and its `total`/`byAgent`/`byDay` shapes are unchanged.

**Cache-hit ratio.** `cacheRead / (input + cacheRead + cacheWrite)` on
canonical records, where `input` is uncached-only for every provider (§2). A
cache write is prompt the provider processed uncached, so it counts as a miss.
For Gemini, and for Codex versions that report no cache writes, `cacheWrite` is 0 and the ratio equals the provider's own
`cached / prompt`. No prompt tokens → `null` (`n/a`), never `NaN`; a provider
without caching reports a real `0%`. Shown as `cacheHit=` on every `ach stats`
line, as `cacheHitRatio` in `--json` (top-level `{total, byAgent, byDay}` plus
a field on every `byModel`/`byProject` row), in the dashboard run header, and
in `/trio` metrics (run card plus one card per model from
`/api/runs/:runId/observability` `byModel`).

**Cache panel and TTL (#83).** `--json` also carries a top-level `cache`
panel (`cacheRead`, `cacheCreation`, `input`, `ttl`, plus `bySession`), and the
observability endpoint a per-run `cache` panel. The TTL is always tier-labeled
(`est` 5m default, `reported` from a vendor expiry or the `cacheWrite1hTokens`
split, `measured` from observed write-to-read gaps); see
[CACHE-TTL.md](CACHE-TTL.md). Cost math does not read it.

**`byModel` (always in `--json`; printed with `--by model`).** Keys are
runtime-scoped `agent/model`, so `claude/gpt-5` and `opencode/gpt-5` stay two
rows. A record carrying per-model slices (`extra.raw.models`, the claude
`result.modelUsage` split) contributes one row per slice: the CLI-reported
slice `costUsd` when present, else the slice priced at its own model's rates.
Rows therefore sum to the run's token and cost totals. A record without
slices belongs to its `model` when that names one model; an absent,
`multi`, `unknown`, or joined (`a+b`, the `usage_raw` lane) label goes to the
explicit `agent/unattributed` row, never to a guessed dominant model.
An unpriceable model keeps its tokens, gets `costUsd: null`, and is listed in
`unpricedModels` plus a stderr warning; its cost is excluded from `total`. A model
priced in only some records is listed too, and its row has `costPartial: true`.
Here `unpricedRecords` counts the row's slices.
`--by model` adds `byModelDay` (`{day: {key: row}}`) and the model × day
table; compose with `--days N`. `--merge-models` (with
`--model-alias FROM=TO`, repeatable) is the only way scoped rows combine into
bare model rows; `--json` then echoes `mergedModels: true` and
`modelAliases`.

**`byPr` (`--by pr`, #48).** Key is the PR number recorded on the run
(`pr` on the run record, from `ach run --pr`, `AGENTIC_CODING_HARNESS_PR`, or a
branch-name pattern) as a string; rows from runs with no recorded PR (older records,
transcript-only rows) key on `none`. Joined to usage rows by agent + session id like
`byProject`; no network access.

**`byDesk` (`--by desk`, #204).** Key is `<stack>/<name>` of the desk or lane a row belongs to. Rows written by a desk host carry `extra.desk` and use it directly; rows of a driver-engine per-turn child run (`desk.kind` `turn`) map through the run registry (agent + session id, then `parentRunId`) to their desk. Everything else keys on `(none)`. Totals are unchanged.

**`byProject` (`--by project` or `--project NAME`).** The key is the
repository root of the run's `cwd`: the outermost enclosing directory holding
`.git` (so a nested worktree groups with its repo), never the home directory
or `/`; a non-git or vanished directory keys on the cwd itself; no cwd →
`unknown`. The cwd comes from the run registry (`runs/*.json`, joined by
agent + session id) for harness-state records, and from the transcript itself
for machine records (claude line `cwd`, codex `session_meta.cwd`). Aliases
rename a root (or any directory containing it) to a friendly name; sources
layer env `AGENTIC_CODING_HARNESS_PROJECT_ALIASES` (JSON object) →
`--project-aliases FILE.json` → `--project-alias PATH=NAME` (later wins, `~`
expands). `--project NAME` filters by alias name or root path before
aggregating and composes with `--agent`/`--days`.
