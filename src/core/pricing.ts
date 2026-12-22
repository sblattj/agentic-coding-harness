import { readFileSync } from 'node:fs';
import bundledPricingData from './pricing-data.json' with { type: 'json' };
import { z } from 'zod';
import type { CanonicalTokenRecord } from './types.js';

/** Per-1M-token USD prices. */
export interface ModelPrice {
  input: number;
  output: number;
  cache_read: number;
  /** Cache write at the 5-minute TTL (Anthropic: 1.25x input). */
  cache_creation: number;
  /**
   * Cache write at the 1-hour TTL (Anthropic: 2x input), issue #105. Billed
   * for a record's cacheWrite1hTokens; absent = the model has no 1h tier and
   * every write is billed at cache_creation.
   */
  cache_creation_1h?: number;
  /** Second price step: used for every token of a request whose whole prompt is over the limit. */
  above?: PriceStep;
}

/**
 * The prices of a request whose prompt (input + cache reads + cache writes) is
 * longer than `prompt_tokens`. Exactly at the limit is still the lower step.
 */
export interface PriceStep extends Omit<ModelPrice, 'above'> {
  prompt_tokens: number;
}

/** What {@link Pricer.detail} knows about one record's cost. */
export interface PriceDetail {
  /** Same number as {@link Pricer.price}; NaN = unpriced. */
  costUsd: number;
  /** Some of the cost was stated by the agent CLI. */
  reported: boolean;
  /** Some of the cost is token x price math. */
  computed: boolean;
  /**
   * Set when the cost is an estimate, with the reason: the record is a total
   * over a two-step model's limit, so which requests paid the higher step is unknown.
   */
  estimate?: string;
}

/** One model's share of a priced record or run (issue #67). costUsd null = unpriced. */
export interface ModelCost {
  model: string;
  costUsd: number | null;
  /** input + output + cacheRead + cacheWrite tokens attributed to this model. */
  tokens: number;
  /** True when costUsd is an estimate (see {@link PriceDetail.estimate}). */
  estimated?: true;
}

/** Accumulated per-model costs ordered by cost desc; unpriced (null) models last, ties by name. */
export function sortModelCosts(m: Map<string, { costUsd: number | null; tokens: number; estimated?: true }>): ModelCost[] {
  return [...m.entries()]
    .map(([model, v]) => ({ model, costUsd: v.costUsd, tokens: v.tokens, ...(v.estimated ? { estimated: true as const } : {}) }))
    .sort((a, b) => {
      if ((a.costUsd === null) !== (b.costUsd === null)) return a.costUsd === null ? 1 : -1;
      return (b.costUsd ?? 0) - (a.costUsd ?? 0) || a.model.localeCompare(b.model);
    });
}

/** Options for {@link Pricer.price}. */
export interface PriceOptions {
  /**
   * Pure token × price math: ignore every CLI-reported per-model slice cost
   * (extra.raw.models[].costUsd) and price each slice from its own tokens.
   * `ach stats --cost-mode calculate` and the disagreement check use this.
   */
  computedOnly?: boolean;
}

export interface Pricer {
  /**
   * Price one canonical record in USD. Unknown model -> NaN (warning recorded,
   * never silent 0). By default a multi-model record sums its slices' CLI-
   * reported costUsd where present (see {@link pricedSources}); pass
   * `{ computedOnly: true }` for pure token math. The second parameter is
   * optional, so a custom Pricer that ignores it still type-checks.
   */
  price(record: CanonicalTokenRecord, opts?: PriceOptions): number;
  /**
   * {@link price} plus where the number came from and whether it is only an
   * estimate. Optional, so a custom Pricer still type-checks; read it through
   * {@link priceDetail}, which falls back to price().
   */
  detail?(record: CanonicalTokenRecord, opts?: PriceOptions): PriceDetail;
  /** Prompt-token limit of a model's lower price step; undefined for a one-price or unknown model. */
  stepLimit?(model: string): number | undefined;
  /**
   * True when a stated cost of 0 says nothing about this model's price: it has
   * two price steps, or its price was removed. Read it through
   * {@link statedCostUsd}. Optional: a custom Pricer without it takes every 0 as stated.
   */
  zeroIsNotStated?(model: string): boolean;
  /**
   * Per-model cost split of one record (issue #67): one entry per
   * extra.raw.models slice, or a single entry for the record's own model.
   * `costUsd` is null when that model is unpriced (the unknown-model warning
   * is recorded exactly as {@link price} does) — never a fabricated number.
   * Empty for vendor-metered or model-less records. Optional, so a custom
   * Pricer that lacks it still type-checks.
   */
  priceByModel?(record: CanonicalTokenRecord, opts?: PriceOptions): ModelCost[];
  /** Strip provider prefixes and date/-latest suffixes: "anthropic/claude-sonnet-4-20250514" -> "claude-sonnet-4". */
  resolveAlias(model: string): string;
  /** Warnings accumulated so far (and drained): unpriced models, malformed map entries, family-fallback estimates. */
  drainWarnings(): string[];
  /** Provenance of this pricer's table (issue #40). Optional so a custom Pricer still type-checks. */
  meta?(opts?: { now?: number; env?: Record<string, string | undefined> }): PricingMeta;
  /** Which layer prices an exact model key: cost-map, bundled extract, or the embedded table; null = no exact entry. */
  sourceOf?(model: string): PricingSource | null;
}

// Embedded fallback: LiteLLM-verified (flagships) plus plausible per-1M USD
// prices for the newer entries, all subject to override by the bundled
// pricing-data.json extract and any external map. Claude cache writes carry
// both TTL tiers: cache_creation is the 5m rate (1.25x input) and
// cache_creation_1h the 1h rate (2x input) that Claude Code actually uses
// (issue #105).
const FALLBACK_PRICES: Record<string, ModelPrice> = {
  'claude-sonnet-4': { input: 3, output: 15, cache_read: 0.3, cache_creation: 3.75, cache_creation_1h: 6 },
  'claude-sonnet-5': { input: 2, output: 10, cache_read: 0.2, cache_creation: 2.5, cache_creation_1h: 4 },
  // claude-sonnet-5-5: Anthropic list rates (page below). Cache reads are 0.05x
  // input, not the 0.1x of claude-sonnet-5 that issue #103 copied.
  'claude-sonnet-5-5': { input: 2, output: 10, cache_read: 0.1, cache_creation: 2.5, cache_creation_1h: 4 },
  // claude-sonnet-5-6 and claude-opus-5-6: Anthropic list rates,
  // https://platform.claude.com/docs/en/about-claude/pricing (read 2026-12-21).
  'claude-sonnet-5-6': { input: 2, output: 10, cache_read: 0.1, cache_creation: 2.5, cache_creation_1h: 4 },
  'claude-haiku-4-5': { input: 1, output: 5, cache_read: 0.1, cache_creation: 1.25, cache_creation_1h: 2 },
  // claude-haiku-5-5: two steps. A request whose prompt is over 100,000 tokens
  // pays the `above` prices for all of its tokens,
  // https://platform.claude.com/docs/en/about-claude/pricing (read 2026-12-21).
  'claude-haiku-5-5': {
    input: 0.1, output: 0.5, cache_read: 0.01, cache_creation: 0.125, cache_creation_1h: 0.2,
    above: { prompt_tokens: 100_000, input: 0.5, output: 2.5, cache_read: 0.05, cache_creation: 0.625, cache_creation_1h: 1 },
  },
  'claude-opus-4': { input: 15, output: 75, cache_read: 1.5, cache_creation: 18.75, cache_creation_1h: 30 },
  'claude-opus-4-8': { input: 5, output: 25, cache_read: 0.5, cache_creation: 6.25, cache_creation_1h: 10 },
  'claude-opus-5': { input: 5, output: 25, cache_read: 0.5, cache_creation: 6.25, cache_creation_1h: 10 },
  // claude-opus-5-5: actual Anthropic list rates (issue #105), not the -5
  // mirror #103 shipped — it reproduces CLI-reported costs to the micro-dollar.
  'claude-opus-5-5': { input: 4, output: 20, cache_read: 0.2, cache_creation: 5, cache_creation_1h: 8 },
  'claude-opus-5-6': { input: 4, output: 20, cache_read: 0.2, cache_creation: 5, cache_creation_1h: 8 },
  'claude-fable-5-1': { input: 10, output: 50, cache_read: 0.25, cache_creation: 12.5, cache_creation_1h: 20 },
  'claude-fable-5-2': { input: 8, output: 40, cache_read: 0.2, cache_creation: 10, cache_creation_1h: 16 },
  'gpt-5': { input: 1.25, output: 10, cache_read: 0.125, cache_creation: 0 },
  // gpt-5.6 (GPT-5.6 Sol): https://developers.openai.com/api/docs/pricing (read 2026-12-21).
  'gpt-5.6': {
    input: 5, output: 30, cache_read: 0.5, cache_creation: 6.25,
    above: { prompt_tokens: 272_000, input: 10, output: 45, cache_read: 1, cache_creation: 12.5 },
  },
  'gemini-2.5-pro': { input: 1.25, output: 10, cache_read: 0.125, cache_creation: 0 },
  'gemini-3-pro': { input: 2, output: 12, cache_read: 0.2, cache_creation: 0 },
  'gemini-3-flash': { input: 0.5, output: 3, cache_read: 0.05, cache_creation: 0 },
  // Negative-control null adapter (issue #55, src/adapters/null.ts): no real
  // model backs a null run, so every rate is 0 — deterministic $0 cost with
  // no "unknown model" pricer warning, and no reuse of kiro's credits-only
  // carve-out below.
  'null': { input: 0, output: 0, cache_read: 0, cache_creation: 0 },
  // Claude Code writes model "<synthetic>" on assistant messages it generates
  // locally ("Not logged in", API error notices, "No response requested."):
  // no model call happened, nothing is billable (issue #116). A zero-rate
  // pseudo-model prices them $0 with no unknown-model warning, on both the
  // single-model and per-model-breakdown paths. The Claude transcript reader
  // also drops them at parse time so they never reach a breakdown.
  '<synthetic>': { input: 0, output: 0, cache_read: 0, cache_creation: 0 },
};

/**
 * External LiteLLM-style cost map. Accepts either per-1M fields
 * (input/output/cache_read/cache_creation) or LiteLLM per-token fields
 * (*_cost_per_token), which are detected and scaled by 1e6.
 */
const ExternalPrice = z
  .object({
    input: z.number().nonnegative().optional(),
    output: z.number().nonnegative().optional(),
    cache_read: z.number().nonnegative().optional(),
    cache_creation: z.number().nonnegative().optional(),
    cache_creation_1h: z.number().nonnegative().optional(),
    input_cost_per_token: z.number().nonnegative().optional(),
    output_cost_per_token: z.number().nonnegative().optional(),
    cache_read_input_token_cost: z.number().nonnegative().optional(),
    cache_creation_input_token_cost: z.number().nonnegative().optional(),
    cache_creation_input_token_cost_above_1hr: z.number().nonnegative().optional(),
    // Turns on the second price step, read from the per-token
    // `*_above_<N>k_tokens` fields. Without it those fields are ignored.
    price_step_prompt_tokens: z.number().int().positive().multipleOf(1000).optional(),
    // Date an old model's price was taken out of the bundled extract. The entry
    // stays for its context window; the model is unpriced (see removedModels).
    price_removed: z.string().optional(),
  })
  .passthrough();

export function resolveAlias(model: string): string {
  let m = model.trim().toLowerCase();
  // Strip one or more provider prefixes: anthropic/, openai/, gemini/,
  // google/, vertex_ai/, openrouter/... (anything before the last '/').
  m = m.replace(/^(?:[a-z0-9_-]+\/)+/, '');
  // Strip a trailing date stamp: claude-sonnet-4-20250514 -> claude-sonnet-4.
  m = m.replace(/-(?:19|20)\d{6}$/, '');
  // Strip rolling/preview channels.
  m = m.replace(/-(?:latest|preview|stable)$/, '');
  // Strip a trailing context-window tag: claude-opus-5[1m] -> claude-opus-5.
  m = m.replace(/\[[^\]]*\]$/, '');
  return m;
}

/**
 * Ways to write a model id, most literal first: as given, with a Vertex
 * `@date` as `-date`, and without its `@...` or `:...` suffix, each also with
 * the version written the vendor's way; then the same without a Bedrock vendor
 * prefix (`us.anthropic.`). Used only to recognise a
 * removed model or to find it in a local cost map; other models keep one spelling.
 */
function modelSpellings(model: string): string[] {
  const id = model.trim().toLowerCase().replace(/^(?:[a-z0-9_-]+\/)+/, '');
  const noTag = (s: string): string => s.replace(/\[[^\]]*\]$/, '');
  // As the vendor writes the version: claude-sonnet-4.5 and claude-4.5-sonnet -> claude-sonnet-4-5, gpt-5-5 -> gpt-5.5.
  const vendorVersion = (s: string): string =>
    s
      .replace(/\s*\([^)]*\)$/, '')
      .replace(/^claude-(\d)[.-](\d)-(opus|sonnet|haiku)(?![a-z])/, 'claude-$3-$1-$2')
      .replace(/^(claude-[a-z]+-\d)\.(\d)(?!\d)/, '$1-$2')
      .replace(/^gpt-(\d)-(\d)(?!\d)/, 'gpt-$1.$2');
  const out = new Set<string>();
  for (const s of [id, id.replace(/^(?:[a-z-]+\.)?(?:anthropic|openai|google)\./, '')].map(noTag)) {
    for (const v of [s, s.replace('@', '-'), noTag(s.replace(/[@:].*$/, ''))]) {
      out.add(v);
      out.add(vendorVersion(v));
    }
  }
  return [...out];
}

/**
 * Env var naming a local pricing-override JSON file (a LiteLLM-style cost
 * map, per-1M or per-token fields) layered over the bundled data at pricer
 * creation. A missing file is a no-op (unset-equivalent); a present but
 * malformed file warns once and never crashes. An explicit costMapPath
 * argument to {@link createPricer} wins over this env var.
 */
export const PRICING_OVERRIDE_ENV = 'AGENTIC_CODING_HARNESS_PRICING_OVERRIDE';

function loadExternalMap(path: string): Record<string, ModelPrice> {
  return parsePriceMap(JSON.parse(readFileSync(path, 'utf8')));
}

function parsePriceMap(raw: unknown): Record<string, ModelPrice> {
  // Snapshot stamps (snapshotDate, sourceUrl) are not models: drop them
  // before validation so a stamped extract or a stamped user map still parses.
  const body =
    typeof raw === 'object' && raw !== null && !Array.isArray(raw)
      ? Object.fromEntries(Object.entries(raw).filter(([k]) => !PRICING_META_KEYS.includes(k as never)))
      : raw;
  const parsed = z.record(z.string(), ExternalPrice).parse(body);
  const map: Record<string, ModelPrice> = {};
  for (const [key, entry] of Object.entries(parsed)) {
    // Kept for its context window only: no price, never a 0.
    if (entry.price_removed !== undefined) continue;
    const per1m = (perToken: number | undefined) =>
      perToken === undefined ? undefined : perToken * 1_000_000;
    const price: ModelPrice = {
      input: entry.input ?? per1m(entry.input_cost_per_token) ?? 0,
      output: entry.output ?? per1m(entry.output_cost_per_token) ?? 0,
      cache_read: entry.cache_read ?? per1m(entry.cache_read_input_token_cost) ?? 0,
      cache_creation: entry.cache_creation ?? per1m(entry.cache_creation_input_token_cost) ?? 0,
    };
    const oneHour = entry.cache_creation_1h ?? per1m(entry.cache_creation_input_token_cost_above_1hr);
    if (oneHour !== undefined) price.cache_creation_1h = oneHour;
    if (entry.price_step_prompt_tokens !== undefined) price.above = parsePriceStep(key, entry, entry.price_step_prompt_tokens);
    map[key.toLowerCase()] = price;
    map[resolveAlias(key)] = price;
  }
  return map;
}

/** Lower-cased ids of the entries whose price was removed (`price_removed`). */
function removedModels(raw: unknown): Set<string> {
  return new Set(
    Object.entries(raw as Record<string, unknown>)
      .filter(([, e]) => (e as { price_removed?: unknown } | null)?.price_removed !== undefined)
      .map(([k]) => k.toLowerCase()),
  );
}

/** The second step of a two-step entry. A missing price is an error, never a silent 0 or lower-step price. */
function parsePriceStep(model: string, entry: Record<string, unknown>, limit: number): PriceStep {
  const suffix = `_above_${limit / 1000}k_tokens`;
  // Rounded to 1e-6 USD per 1M so 5e-7 per token reads as 0.5, not 0.49999999999999994.
  const read = (name: string): number | undefined => {
    const v = entry[`${name}${suffix}`];
    return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.round(v * 1e12) / 1e6 : undefined;
  };
  const need = (name: string): number => {
    const v = read(name);
    if (v === undefined) throw new Error(`"${model}" sets price_step_prompt_tokens but has no valid ${name}${suffix}`);
    return v;
  };
  const oneHour = read('cache_creation_input_token_cost_above_1hr');
  if (oneHour === undefined && entry.cache_creation_input_token_cost_above_1hr !== undefined) need('cache_creation_input_token_cost_above_1hr');
  return {
    prompt_tokens: limit,
    input: need('input_cost_per_token'),
    output: need('output_cost_per_token'),
    cache_read: need('cache_read_input_token_cost'),
    cache_creation: need('cache_creation_input_token_cost'),
    ...(oneHour !== undefined ? { cache_creation_1h: oneHour } : {}),
  };
}

/** Top-level non-model keys in pricing-data.json (and any stamped cost map). */
export const PRICING_META_KEYS = ['snapshotDate', 'sourceUrl'] as const;

/** Env var: snapshot age (days) past which stats prints a staleness notice; `0` silences it. */
export const PRICING_STALE_DAYS_ENV = 'AGENTIC_CODING_HARNESS_PRICING_STALE_DAYS';
export const DEFAULT_PRICING_STALE_DAYS = 180;

/**
 * Where the price table came from: `bundled` (pricing-data.json plus the
 * embedded table), `cost-map` (a local override file was layered on top), or
 * `embedded-fallback` (the bundled extract is missing, empty or unreadable,
 * so only the small embedded table prices anything).
 */
export type PricingSource = 'bundled' | 'cost-map' | 'embedded-fallback';

/** Pricing-table provenance for `ach stats --json` (`pricing` block) and the web /api/stats. */
export interface PricingMeta {
  /** ISO date (YYYY-MM-DD) the bundled extract was stamped, or null when unstamped. */
  snapshotDate: string | null;
  sourceUrl: string | null;
  /** Models in the bundled extract (not aliases). */
  modelCount: number;
  /** Whole days between snapshotDate and now; null when unstamped. */
  ageDays: number | null;
  /** True when ageDays exceeds staleDays (never when staleDays is 0 or unstamped). */
  stale: boolean;
  /** Effective threshold in days; 0 = notice silenced. */
  staleDays: number;
  source: PricingSource;
}

interface BundledPricing {
  prices: Record<string, ModelPrice>;
  /** Models that must show no price: never priced by a shorter or similar name. */
  removed: Set<string>;
  snapshotDate: string | null;
  sourceUrl: string | null;
  modelCount: number;
  /** False when the extract is empty or failed to parse: the embedded table stands alone. */
  ok: boolean;
}

function loadBundled(raw: unknown): BundledPricing {
  const str = (k: string): string | null => {
    const v = (raw as Record<string, unknown> | null | undefined)?.[k];
    return typeof v === 'string' && v !== '' ? v : null;
  };
  try {
    const prices = parsePriceMap(raw);
    const removed = removedModels(raw);
    const modelCount = Object.entries(raw as Record<string, unknown>).filter(
      ([k]) => !PRICING_META_KEYS.includes(k as never) && !removed.has(k.toLowerCase()),
    ).length;
    return { prices, removed, snapshotDate: str('snapshotDate'), sourceUrl: str('sourceUrl'), modelCount, ok: modelCount > 0 };
  } catch {
    return { prices: {}, removed: new Set(), snapshotDate: null, sourceUrl: null, modelCount: 0, ok: false };
  }
}

// Static JSON import keeps the authoritative extract inside every distributed
// bundle (Node CLI/library, Bun and standalone), without sibling-file lookups.
// This is the ONLY place pricing data is loaded: there is no network path.
const BUNDLED = loadBundled(bundledPricingData);
const BUNDLED_PRICES = BUNDLED.prices;

/** Stale threshold in days from env: unset/blank/invalid -> default; `0` -> 0 (silenced). */
export function resolveStaleDays(env: Record<string, string | undefined> = process.env): number {
  const raw = env[PRICING_STALE_DAYS_ENV]?.trim();
  if (raw === undefined || raw === '') return DEFAULT_PRICING_STALE_DAYS;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : DEFAULT_PRICING_STALE_DAYS;
}

function buildMeta(
  b: BundledPricing,
  source: PricingSource,
  opts: { now?: number; env?: Record<string, string | undefined> } = {},
): PricingMeta {
  const now = opts.now ?? Date.now();
  const staleDays = resolveStaleDays(opts.env);
  const t = b.snapshotDate === null ? NaN : Date.parse(`${b.snapshotDate}T00:00:00Z`);
  const ageDays = Number.isNaN(t) ? null : Math.max(0, Math.floor((now - t) / 86_400_000));
  return {
    snapshotDate: Number.isNaN(t) ? null : b.snapshotDate,
    sourceUrl: b.sourceUrl,
    modelCount: b.modelCount,
    ageDays,
    stale: staleDays > 0 && ageDays !== null && ageDays > staleDays,
    staleDays,
    source,
  };
}

/** Provenance of the default (bundled) table. `now` and `env` are injectable for tests. */
export function pricingMeta(opts: { now?: number; env?: Record<string, string | undefined> } = {}): PricingMeta {
  return buildMeta(BUNDLED, BUNDLED.ok ? 'bundled' : 'embedded-fallback', opts);
}

/** The one-line staleness notice, or null when the snapshot is fresh or the notice is silenced. */
export function pricingStaleNotice(meta: PricingMeta): string | null {
  if (!meta.stale || meta.ageDays === null) return null;
  return `[notice] pricing snapshot is ${meta.ageDays} days old (stamped ${meta.snapshotDate}, threshold ${meta.staleDays}d): bundled prices may have drifted; set ${PRICING_STALE_DAYS_ENV}=0 to silence`;
}

/**
 * Per-model usage slice as embedded by the adapters under extra.raw.models
 * (claude result.modelUsage via canonicalFromModelUsage). Field names are the
 * adapter-lane camelCase spellings; costUsd is the CLI-reported per-model cost.
 */
interface ModelUsageSlice {
  model: string;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  /** 1h-TTL subset of cacheWrite, when the producer split it per slice. */
  cacheWrite1h?: number;
  costUsd?: number;
}

/**
 * USD-per-1M cost of `total` cache-write tokens of which `oneHour` were
 * written with the 1h TTL (issue #105). Each TTL bucket is billed at its own
 * rate; the 1h count is clamped to [0, total] so a malformed split never
 * bills more tokens than were written. A model with no 1h rate bills every
 * write at the 5m rate.
 */
function cacheWriteCost(total: number, oneHour: number | undefined, p: Omit<ModelPrice, 'above'>): number {
  const oneH = Math.min(Math.max(0, oneHour ?? 0), Math.max(0, total));
  return (total - oneH) * p.cache_creation + oneH * (p.cache_creation_1h ?? p.cache_creation);
}

/** USD cost of tokens that all pay the prices of one step. */
function costAt(t: PricedTokens, rate: Omit<ModelPrice, 'above'>): number {
  return (
    (t.input * rate.input + t.cacheRead * rate.cache_read + cacheWriteCost(t.cacheWrite, t.cacheWrite1h, rate) + t.output * rate.output) /
    1_000_000
  );
}

interface PricedTokens {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  cacheWrite1h: number | undefined;
}

/**
 * USD cost of one model's tokens. Cache-aware, per 1M: each token class is
 * billed exactly once at its own rate; `input` is uncached-only by canonical
 * convention, so fresh input is never double-billed against cache reads/writes.
 *
 * A two-step model picks its step per request, by the whole prompt. A prompt
 * at or under the limit is the lower step even for a total (no request in it
 * can be longer). Over the limit, only a record that names its request's prompt
 * length is certainly the upper step; a total is priced at the lower step and flagged.
 *
 * `totalPrompt` is the whole prompt of the total these tokens are only a part of
 * (a later delta of a message made of several requests).
 */
function tokenCost(t: PricedTokens, p: ModelPrice, requestPrompt: number | undefined, totalPrompt = 0): { costUsd: number; stepUnknown: boolean } {
  const over = p.above !== undefined && (requestPrompt ?? Math.max(totalPrompt, t.input + t.cacheRead + t.cacheWrite)) > p.above.prompt_tokens;
  return {
    costUsd: costAt(t, over && requestPrompt !== undefined ? p.above! : p),
    stepUnknown: over && requestPrompt === undefined,
  };
}

/** A token count read from a record: finite and not negative, else undefined (never NaN math). */
function tokenCount(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : undefined;
}

/**
 * What a growing request still owes for its earlier deltas. They were priced at
 * the lower step, because the prompt passed the limit only now; the finished
 * request pays the upper step for every token. `prior` is
 * extra.priorRequestTokens: the tokens of this request recorded before this
 * delta. 0 when they already paid the upper step, or when the field is malformed.
 */
function priorStepCost(prior: unknown, p: ModelPrice, requestPrompt: number | undefined): number {
  if (p.above === undefined || requestPrompt === undefined || requestPrompt <= p.above.prompt_tokens) return 0;
  if (typeof prior !== 'object' || prior === null) return 0;
  const e = prior as Record<string, unknown>;
  const input = tokenCount(e.inputTokens);
  const output = tokenCount(e.outputTokens);
  const cacheRead = tokenCount(e.cacheReadTokens);
  const cacheWrite = tokenCount(e.cacheWriteTokens);
  const cacheWrite1h = tokenCount(e.cacheWrite1hTokens);
  if (input === undefined || output === undefined || cacheRead === undefined || cacheWrite === undefined) return 0;
  if (e.cacheWrite1hTokens !== undefined && cacheWrite1h === undefined) return 0;
  if (input + cacheRead + cacheWrite > p.above.prompt_tokens) return 0;
  const t: PricedTokens = { input, output, cacheRead, cacheWrite, cacheWrite1h };
  return costAt(t, p.above) - costAt(t, p);
}

/** Why a two-step model's cost is an estimate. */
function stepEstimateReason(model: string, limit: number): string {
  return `${model} costs more for prompts over ${limit.toLocaleString('en-US')} tokens, and this usage is a total of several requests, so the cost uses the lower price and may be too low`;
}

/** Two estimate reasons as one text, each reason once. */
export function joinEstimates(a: string | undefined, b: string): string {
  return [...new Set([...(a ?? '').split('; '), ...b.split('; ')])].filter((s) => s !== '').join('; ');
}

/** A pricer's cost with its sources and estimate reason; a custom Pricer without `detail` is read through price(). */
export function priceDetail(pricer: Pricer, rec: CanonicalTokenRecord, opts?: PriceOptions): PriceDetail {
  return pricer.detail?.(rec, opts) ?? { costUsd: pricer.price(rec, opts), ...pricedSources(rec, pricer) };
}

/**
 * Extract a multi-model breakdown from extra.raw.models. Returns null unless
 * the array holds ≥2 well-formed entries — single-entry arrays (assistant
 * message usage) stay on the unchanged single-model path, where the aggregate
 * IS that model's usage.
 */
function modelSlices(rec: Pick<CanonicalTokenRecord, 'extra'>): ModelUsageSlice[] | null {
  const rawModels = (rec.extra as { raw?: { models?: unknown } } | undefined)?.raw?.models;
  if (!Array.isArray(rawModels) || rawModels.length < 2) return null;
  const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
  const slices: ModelUsageSlice[] = [];
  for (const entry of rawModels) {
    if (typeof entry !== 'object' || entry === null) return null;
    const e = entry as Record<string, unknown>;
    if (typeof e.model !== 'string' || e.model === '') return null;
    slices.push({
      model: e.model,
      input: num(e.input),
      output: num(e.output),
      cacheRead: num(e.cacheRead),
      cacheWrite: num(e.cacheWrite),
      ...(typeof e.cacheWrite1h === 'number' && Number.isFinite(e.cacheWrite1h)
        ? { cacheWrite1h: e.cacheWrite1h }
        : {}),
      ...(typeof e.costUsd === 'number' && Number.isFinite(e.costUsd)
        ? { costUsd: e.costUsd }
        : {}),
    });
  }
  return slices;
}

/**
 * A record whose cost is metered by the vendor in its own units (Copilot CLI:
 * AIU, converted at a fixed rate by the adapter) and stated on `costUsd`.
 * `extra.vendorMetered === true` is the producer's claim that token math is
 * NOT a valid cost for this record: the pricer returns the stated `costUsd`,
 * or NaN (unpriced) when there is none — it never prices the tokens, even
 * when the model name is in the price table.
 */
export function isVendorMetered(rec: Pick<CanonicalTokenRecord, 'extra'>): boolean {
  return (rec.extra as { vendorMetered?: unknown } | undefined)?.vendorMetered === true;
}

/** The stated cost of one model's tokens; see {@link statedCostUsd} for the rule. */
function statedCost(pricer: Pick<Pricer, 'zeroIsNotStated'> | undefined, extra: CanonicalTokenRecord['extra'], costUsd: number | undefined, models: { model: string | undefined; tokens: number }[]): number | undefined {
  if (typeof costUsd !== 'number' || !Number.isFinite(costUsd)) return undefined;
  if (costUsd !== 0 || extra?.vendorMetered === true || extra?.source === 'desk-host') return costUsd;
  return models.some((m) => m.tokens > 0 && typeof m.model === 'string' && pricer?.zeroIsNotStated?.(m.model) === true) ? undefined : costUsd;
}

const sliceTokens = (s: ModelUsageSlice): number => s.input + s.output + s.cacheRead + s.cacheWrite;

/**
 * The cost the agent CLI stated on this record, or undefined when it stated
 * none. Subscription logins state 0 for every run, so a 0 for used tokens is no
 * price for a model with two price steps or a removed price (in any slice of a
 * multi-model record): it counts as not stated. Every other 0 is kept: one-price
 * models, vendor-metered records, and desk-host lines, where it means "already
 * counted on an earlier line".
 */
export function statedCostUsd(
  pricer: Pick<Pricer, 'zeroIsNotStated'> | undefined,
  rec: Pick<CanonicalTokenRecord, 'model' | 'costUsd' | 'inputTokens' | 'outputTokens' | 'cacheReadTokens' | 'cacheWriteTokens' | 'extra'>,
): number | undefined {
  const own = { model: rec.model, tokens: (rec.inputTokens ?? 0) + (rec.outputTokens ?? 0) + (rec.cacheReadTokens ?? 0) + (rec.cacheWriteTokens ?? 0) };
  return statedCost(pricer, rec.extra, rec.costUsd, modelSlices(rec)?.map((s) => ({ model: s.model, tokens: sliceTokens(s) })) ?? [own]);
}

/** {@link statedCostUsd} for one slice of `rec`. */
function statedSliceCost(pricer: Pick<Pricer, 'zeroIsNotStated'> | undefined, rec: CanonicalTokenRecord, s: ModelUsageSlice): number | undefined {
  return statedCost(pricer, rec.extra, s.costUsd, [{ model: s.model, tokens: sliceTokens(s) }]);
}

/**
 * Which cost paths the default `Pricer.price` takes for this record:
 * `reported` when at least one multi-model slice carries a CLI-reported
 * costUsd (summed verbatim), `computed` when any part is token × price math.
 * A single-model record is always `computed` (price never reads the record's
 * own top-level costUsd). The driver uses this to label RunRecord totals.
 * `pricer` tells which slice costs of 0 are not stated ({@link statedCostUsd}).
 */
export function pricedSources(rec: CanonicalTokenRecord, pricer?: Pricer): { reported: boolean; computed: boolean } {
  if (isVendorMetered(rec)) return { reported: true, computed: false };
  const slices = modelSlices(rec);
  if (!slices) return { reported: false, computed: true };
  const stated = slices.map((s) => statedSliceCost(pricer, rec, s) !== undefined);
  const reported = stated.includes(true);
  const computed = stated.includes(false);
  return { reported, computed };
}

export function createPricer(costMapPath?: string, opts?: { bundled?: unknown }): Pricer {
  // `opts.bundled` swaps the bundled extract (tests: an empty/corrupt extract
  // exercises the embedded-fallback source); production never passes it.
  const bundled = opts?.bundled === undefined ? BUNDLED : loadBundled(opts.bundled);
  // Preserve precedence: fallback < authoritative extract < external override.
  let prices = { ...FALLBACK_PRICES, ...bundled.prices };
  let overrideKeys: Set<string> | null = null;
  const warnings: string[] = [];
  // Unknown-model warnings are collapsed at drain (issue #116): one line per
  // distinct (model, path) with the number of sessions it hit, instead of one
  // line per priced record. Keyed by the single-occurrence text; the value
  // counts distinct session ids, plus records that carried none.
  const unknown = new Map<string, { model: string; alias: string; path: string; sessions: Set<string>; anon: number }>();
  const noteUnknown = (model: string, path: string, sessionId: string | null | undefined): void => {
    const alias = resolveAlias(model);
    const key = `${model}\0${path}`;
    let e = unknown.get(key);
    if (!e) {
      e = { model, alias, path, sessions: new Set(), anon: 0 };
      unknown.set(key, e);
    }
    if (sessionId) e.sessions.add(sessionId);
    else e.anon++;
  };

  /** Longest run of leading `-` segments of `id` that `known` accepts. */
  const longestPrefix = (id: string, known: (name: string) => boolean): string | undefined => {
    const segments = id.split('-');
    for (let n = segments.length; n > 0; n--) {
      const name = segments.slice(0, n).join('-');
      if (known(name)) return name;
    }
    return undefined;
  };

  /** Longest removed model id (`price_removed`) that `model` is, or is a variant of. */
  const removedName = (model: string): string | undefined => {
    let longest: string | undefined;
    for (const [i, spelling] of modelSpellings(model).entries()) {
      // A rewritten id that fits a longer model still in the table is that model, not the removed one.
      const name = longestPrefix(spelling, (k) => bundled.removed.has(k) || (i > 0 && bundled.prices[k] !== undefined));
      if (name !== undefined && bundled.removed.has(name) && name.split('-').length > (longest?.split('-').length ?? 0)) longest = name;
    }
    return longest;
  };

  // An explicit costMapPath wins; otherwise AGENTIC_CODING_HARNESS_PRICING_OVERRIDE
  // names a local override file. A missing override file is a no-op
  // (unset-equivalent); only a present-but-broken file warns.
  const fromEnv = costMapPath === undefined;
  let overridePath = costMapPath;
  if (fromEnv) {
    const envPath = process.env[PRICING_OVERRIDE_ENV];
    if (envPath !== undefined && envPath.trim() !== '') overridePath = envPath.trim();
  }
  if (overridePath !== undefined) {
    try {
      const external = loadExternalMap(overridePath);
      prices = { ...prices, ...external };
      overrideKeys = new Set(Object.keys(external));
    } catch (err) {
      const absent = err instanceof Error && (err as NodeJS.ErrnoException).code === 'ENOENT';
      if (!(fromEnv && absent)) {
        warnings.push(`pricing: failed to load cost map at ${overridePath} (${err instanceof Error ? err.message : String(err)}); using embedded fallback`);
      }
    }
  }

  // Family fallback (issue #103): with no exact entry, price at the longest
  // table key that is a segment-prefix of the resolved alias
  // (claude-opus-5-5-20261001 -> claude-opus-5-5 -> claude-opus-5), so dated
  // or preview variants of a known family cost an estimate instead of n/a.
  // The estimate is never silent: one warning per model records the family
  // used and the `estimated` provenance. Prefixes shorter than 2 segments
  // never match, so an unrelated model still falls through to the
  // unknown-model NaN below — arbitrary models are never silently priced.
  // A model whose price was removed is not priced by a shorter name either:
  // only a local cost map that names it, or the removed family it belongs to,
  // can price it.
  const estimatedFamilies = new Set<string>();
  /** The cost-map key that is `model`, in any of its spellings. */
  const overrideKey = (model: string): string | undefined =>
    overrideKeys === null ? undefined : modelSpellings(model).flatMap((s) => [s, resolveAlias(s)]).find((k) => overrideKeys!.has(k));
  /** The price of `model`, and the family it came from when that is not its own name. Records no warning. */
  const find = (model: string): { price: ModelPrice; family?: string } | undefined => {
    const alias = resolveAlias(model);
    const own = prices[model.toLowerCase()];
    if (own !== undefined) return { price: own };
    // Longest known name wins: a price found under a name no longer than a
    // removed model's own name belongs to some other model.
    const removed = removedName(model)?.split('-').length ?? 0;
    const segments = alias.split('-');
    const exact = prices[alias];
    if (exact !== undefined && (segments.length > removed || overrideKeys?.has(alias))) return { price: exact };
    for (let n = segments.length - 1; n >= Math.max(2, removed + 1); n--) {
      const family = segments.slice(0, n).join('-');
      const p = prices[family];
      if (p !== undefined) return { price: p, family };
    }
    if (removed === 0 || overrideKeys === null) return undefined;
    const named = overrideKey(model);
    if (named !== undefined) return { price: prices[named]! };
    const spellings = modelSpellings(model);
    // `gpt-5.4-mini:beta` is the model gpt-5.4-mini, still in the table: not a variant of gpt-5.4.
    if (spellings.some((s) => bundled.prices[longestPrefix(s, (k) => bundled.removed.has(k) || bundled.prices[k] !== undefined) ?? ''] !== undefined)) return undefined;
    for (const spelling of spellings) {
      const family = longestPrefix(spelling, (k) => bundled.removed.has(k) && overrideKeys!.has(k));
      if (family !== undefined) return { price: prices[family]!, family };
    }
    return undefined;
  };
  const lookup = (model: string): ModelPrice | undefined => {
    const found = find(model);
    if (found?.family !== undefined && !estimatedFamilies.has(model)) {
      estimatedFamilies.add(model);
      warnings.push(
        `pricing: no exact price for "${model}"; priced via family fallback "${found.family}" (provenance: estimated)`,
      );
    }
    return found?.price;
  };
  // Uses find(), not lookup(): asking about a 0 must not add a warning.
  const zeroIsNotStated = (model: string): boolean => {
    for (const m of [model, ...modelSpellings(model)]) {
      const found = find(m);
      if (found !== undefined) return found.price.above !== undefined;
    }
    return removedName(model) !== undefined;
  };

  const UNPRICED: PriceDetail = { costUsd: NaN, reported: false, computed: false };

  /** Slice costs of a multi-model record; the one place slices are priced. */
  const priceSlices = (rec: CanonicalTokenRecord, slices: ModelUsageSlice[], computedOnly: boolean) => {
    // TTL split for slices (issue #105): claude's result.modelUsage carries
    // no per-model split, only result.usage does (aggregate). A slice with
    // its own cacheWrite1h uses it; otherwise the record-level 1h share
    // (cacheWrite1hTokens / sum of slice writes, clamped to [0,1]) is
    // applied to each slice's writes proportionally. `auto` cost mode
    // prefers a slice's CLI-reported costUsd, so the apportionment only
    // matters for computed (`calculate` / audit) costs.
    const sliceWrites = slices.reduce((a, s) => a + s.cacheWrite, 0);
    const share =
      typeof rec.cacheWrite1hTokens === 'number' && sliceWrites > 0
        ? Math.min(1, Math.max(0, rec.cacheWrite1hTokens / sliceWrites))
        : 0;
    return function* (): Generator<{ slice: ModelUsageSlice; detail: PriceDetail }> {
      for (const s of slices) {
        const stated = computedOnly ? undefined : statedSliceCost({ zeroIsNotStated }, rec, s);
        if (stated !== undefined) {
          yield { slice: s, detail: { costUsd: stated, reported: true, computed: false } };
          continue;
        }
        const p = lookup(s.model);
        if (!p) {
          noteUnknown(s.model, ' in per-model breakdown', rec.sessionId);
          yield { slice: s, detail: UNPRICED };
          continue;
        }
        // A slice is always a run total, never one request.
        const c = tokenCost({ ...s, cacheWrite1h: s.cacheWrite1h ?? s.cacheWrite * share }, p, undefined);
        yield {
          slice: s,
          detail: {
            costUsd: c.costUsd, reported: false, computed: true,
            ...(c.stepUnknown ? { estimate: stepEstimateReason(s.model, p.above!.prompt_tokens) } : {}),
          },
        };
      }
    };
  };

  function detail(rec: CanonicalTokenRecord, opts?: PriceOptions): PriceDetail {
    const computedOnly = opts?.computedOnly === true;
    // Vendor-metered record (copilot AIU): the stated cost or nothing. A
    // computed-only call (pure token math) has no valid answer for it.
    if (isVendorMetered(rec)) {
      return { costUsd: !computedOnly && typeof rec.costUsd === 'number' && Number.isFinite(rec.costUsd) ? rec.costUsd : NaN, reported: true, computed: false };
    }
    // Multi-model record (claude runs route sub-agent/probe turns through a
    // second model): the aggregate token counts mix models, so pricing them
    // at any single model's rates is wrong — observed a haiku-labeled
    // aggregate underprice an opus-dominant run at $0.0214 vs the true
    // $0.1028. Sum per-model costs instead: the CLI-reported costUsd when
    // present, else the slice's own tokens priced at its own model's rates.
    // One unpriceable slice voids the whole record (NaN + warning), never a
    // silent partial sum.
    const slices = modelSlices(rec);
    if (slices) {
      const out: PriceDetail = { costUsd: 0, reported: false, computed: false };
      const reasons: string[] = [];
      for (const { detail: d } of priceSlices(rec, slices, computedOnly)()) {
        if (Number.isNaN(d.costUsd)) return UNPRICED;
        out.costUsd += d.costUsd;
        out.reported ||= d.reported;
        out.computed ||= d.computed;
        if (d.estimate !== undefined) reasons.push(d.estimate);
      }
      if (reasons.length > 0) out.estimate = [...new Set(reasons)].join('; ');
      return out;
    }
    const model = rec.model;
    // Credit-metered records (kiro MITM tap carriers): extra.credits is the
    // metering signal in kiro units, NOT USD (the "never priced" contract in
    // driver.ts / adapters/kiro.ts / cli/ach.ts), and kiro v2's wire
    // exposes no model id — the model here is undefined or the 'unknown'
    // sentinel filled in upstream. There is nothing to price: return 0 with
    // no warning (a warning per record spammed every kiro run 8x).
    const credits = rec.extra?.credits;
    if (
      (model === undefined || model === 'unknown') &&
      typeof credits === 'number' &&
      Number.isFinite(credits)
    ) {
      return { costUsd: 0, reported: false, computed: true };
    }
    if (!model) {
      warnings.push('pricing: record has no model field; cost not computed');
      return UNPRICED;
    }
    const p = lookup(model);
    if (!p) {
      noteUnknown(model, '', rec.sessionId);
      return UNPRICED;
    }
    // A length that is NaN or negative says nothing: same as absent.
    const requestPrompt = tokenCount(rec.requestPromptTokens);
    // With no TTL split every cache write is billed at the 5m rate (issue #105).
    const c = tokenCost(
      {
        input: rec.inputTokens ?? 0,
        output: rec.outputTokens ?? 0,
        cacheRead: rec.cacheReadTokens ?? 0,
        cacheWrite: rec.cacheWriteTokens ?? 0,
        cacheWrite1h: rec.cacheWrite1hTokens,
      },
      p,
      requestPrompt,
      tokenCount(rec.extra?.totalPromptTokens),
    );
    if (!c.stepUnknown) return { costUsd: c.costUsd + priorStepCost(rec.extra?.priorRequestTokens, p, requestPrompt), reported: false, computed: true };
    // The step cannot be known from a total. The CLI's own figure, when it
    // stated one, was added up per request: better than any guess. 0 is what
    // subscription logins state, not a price.
    if (!computedOnly && typeof rec.costUsd === 'number' && Number.isFinite(rec.costUsd) && rec.costUsd > 0) {
      return { costUsd: rec.costUsd, reported: true, computed: false };
    }
    return { costUsd: c.costUsd, reported: false, computed: true, estimate: stepEstimateReason(model, p.above!.prompt_tokens) };
  }

  const pricer: Pricer = {
    price: (rec: CanonicalTokenRecord, opts?: PriceOptions): number => detail(rec, opts).costUsd,
    detail: (rec: CanonicalTokenRecord, opts?: PriceOptions): PriceDetail => detail(rec, opts),
    stepLimit: (model: string): number | undefined => lookup(model)?.above?.prompt_tokens,
    zeroIsNotStated,
    meta(mo?: { now?: number; env?: Record<string, string | undefined> }): PricingMeta {
      return buildMeta(bundled, overrideKeys !== null ? 'cost-map' : bundled.ok ? 'bundled' : 'embedded-fallback', mo);
    },
    sourceOf(model: string): PricingSource | null {
      const alias = resolveAlias(model);
      const gone = (removedName(model)?.split('-').length ?? 0) >= alias.split('-').length;
      for (const k of [model.toLowerCase(), alias]) {
        if (overrideKeys?.has(k)) return 'cost-map';
        // The alias of a removed model is another model's name, not its price.
        if (gone && k !== model.toLowerCase()) continue;
        if (bundled.prices[k] !== undefined) return 'bundled';
        if (FALLBACK_PRICES[k] !== undefined) return 'embedded-fallback';
      }
      return gone && overrideKey(model) !== undefined ? 'cost-map' : null;
    },
    priceByModel(rec: CanonicalTokenRecord, opts?: PriceOptions): ModelCost[] {
      if (isVendorMetered(rec)) return [];
      const slices = modelSlices(rec);
      if (slices) {
        // The same slice costs price() sums, so the split adds up to it.
        return [...priceSlices(rec, slices, opts?.computedOnly === true)()].map(({ slice: s, detail: d }) => ({
          model: s.model,
          costUsd: Number.isNaN(d.costUsd) ? null : d.costUsd,
          tokens: s.input + s.output + s.cacheRead + s.cacheWrite,
          ...(d.estimate !== undefined ? { estimated: true as const } : {}),
        }));
      }
      if (!rec.model || rec.model === 'unknown') return [];
      const d = detail(rec, opts);
      return [
        {
          model: rec.model,
          costUsd: Number.isNaN(d.costUsd) ? null : d.costUsd,
          tokens: (rec.inputTokens ?? 0) + (rec.outputTokens ?? 0) + (rec.cacheReadTokens ?? 0) + (rec.cacheWriteTokens ?? 0),
          ...(d.estimate !== undefined ? { estimated: true as const } : {}),
        },
      ];
    },
    resolveAlias,
    drainWarnings(): string[] {
      const out = warnings.splice(0, warnings.length);
      for (const e of unknown.values()) {
        const n = e.sessions.size + e.anon;
        const gone = removedName(e.model);
        const head = gone !== undefined
          ? `pricing: no price for "${e.model}"${e.path}: "${gone}" is an old model that was taken out of the price table (a cost map can still price it)`
          : `pricing: unknown model "${e.model}" (alias "${e.alias}")${e.path}`;
        out.push(n <= 1 ? `${head}; cost not computed` : `${head} in ${n} ${e.anon === 0 ? 'sessions' : 'records'}; cost not computed`);
      }
      unknown.clear();
      return [...new Set(out)];
    },
  };
  return pricer;
}
