// #40: pricing/stats tests run with network primitives throwing (offline guarantee).
import "./support/no-network.mjs";
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { createPricer, resolveAlias } from '../src/core/pricing.js';
import { AGENTS, type CanonicalTokenRecord } from '../src/core/types.js';

const rec = (model: string, inputTokens: number, outputTokens: number, cacheReadTokens = 0, cacheWriteTokens = 0): CanonicalTokenRecord => ({
  agent: 'test',
  model,
  inputTokens,
  outputTokens,
  cacheReadTokens,
  cacheWriteTokens,
  timestamp: 0,
});

/** Flagship model each harness agent runs by default (AGENTS order). */
const AGENT_DEFAULT_MODELS: Record<(typeof AGENTS)[number], string> = {
  claude: 'claude-sonnet-5',
  opencode: 'anthropic/claude-sonnet-5',
  kiro: 'claude-sonnet-4-6',
  codex: 'gpt-5.6',
  gemini: 'gemini-3-flash',
  // agy runs gemini-4-* by default, which has no list rates yet (cost n/a); a priceable stand-in, as for kiro-ide.
  agy: 'gemini-3-flash',
  // prime-agent stamps message.model: the provider's bare model id.
  prime: 'claude-sonnet-5',
  // kiro-ide reports no tokens (credits only); a priceable stand-in, as for kiro.
  'kiro-ide': 'claude-sonnet-4-6',
  // copilot cost is vendor-metered AIU, never priced from tokens; a priceable stand-in keeps the table total.
  copilot: 'claude-sonnet-5',
  // cursor: a stated cost is kept as-is; tokens-only runs are priced by the table under the model the CLI reports.
  cursor: 'claude-sonnet-5',
  null: 'null',
};

describe('embedded fallback map', () => {
  it('prices a claude-sonnet-4 record cache-aware (per 1M)', () => {
    const p = createPricer();
    // 100k in @$3 + 20k out @$15 + 50k cache-read @$0.30 + 10k cache-write @$3.75 per 1M
    const cost = p.price(rec('claude-sonnet-4', 100_000, 20_000, 50_000, 10_000));
    assert.equal(cost, 0.3 + 0.3 + 0.015 + 0.0375);
  });

  it('prices claude-opus-4 and gpt-5', () => {
    const p = createPricer();
    assert.equal(p.price(rec('claude-opus-4', 1_000_000, 0)), 15);
    assert.equal(p.price(rec('gpt-5', 0, 1_000_000, 1_000_000)), 10 + 0.125);
  });

  it('prices gemini-2.5-pro', () => {
    const p = createPricer();
    assert.equal(p.price(rec('gemini-2.5-pro', 1_000_000, 1_000_000)), 1.25 + 10);
  });

  it('prices the expanded entries: claude-fable-5-1, claude-fable-5-2 and gemini-3-pro', () => {
    const p = createPricer();
    // fable (LiteLLM): 10 / 50 / 0.25 / 12.5 per 1M
    assert.equal(p.price(rec('claude-fable-5-1', 1_000_000, 500_000, 1_000_000, 1_000_000)), 10 + 25 + 0.25 + 12.5);
    // fable 5.2 (Anthropic list, 2026-11-09): 8 / 40 / 0.2 / 10 per 1M
    assert.equal(p.price(rec('claude-fable-5-2', 1_000_000, 500_000, 1_000_000, 1_000_000)), 8 + 20 + 0.2 + 10);
    // gemini-3-pro (LiteLLM gemini-3-pro-preview): 2 / 12 / 0.2 / 0 per 1M (no cache-write charge)
    assert.equal(p.price(rec('gemini-3-pro', 1_000_000, 1_000_000, 2_000_000)), 2 + 12 + 0.4);
  });

  it('prices the new flagships: claude-sonnet-5, claude-opus-5, claude-opus-4-8, gpt-5.6, gemini-3-flash', () => {
    const p = createPricer();
    // LiteLLM per 1M: sonnet-5 2/10/0.2/2.5; opus-5 & opus-4-8 5/25/0.5/6.25;
    // gpt-5.6 5/30/0.5/6.25, 10/45/1/12.5 over 272k; gemini-3-flash (flash-preview) 0.5/3/0.05/0.
    assert.equal(p.price(rec('claude-sonnet-5', 1_000_000, 1_000_000, 1_000_000, 1_000_000)), 2 + 10 + 0.2 + 2.5);
    assert.equal(p.price(rec('claude-opus-5', 1_000_000, 0)), 5);
    assert.equal(p.price(rec('claude-opus-4-8', 0, 1_000_000)), 25);
    assert.equal(p.price(rec('gpt-5.6', 1_000_000, 1_000_000, 0, 1_000_000)), 5 + 30 + 6.25);
    assert.equal(p.price(rec('gemini-3-flash', 1_000_000, 1_000_000, 1_000_000)), 0.5 + 3 + 0.05);
  });

  it('prices every AGENTS default model to a finite number — never NaN', () => {
    const p = createPricer();
    for (const agent of AGENTS) {
      const model = AGENT_DEFAULT_MODELS[agent];
      const cost = p.price(rec(model, 1_000, 1_000, 1_000, 1_000));
      assert.ok(Number.isFinite(cost), `${agent} default model "${model}" resolved to ${cost}`);
    }
  });

  it('loads the bundled LiteLLM extract as the base map (beyond-fallback models resolve)', () => {
    const p = createPricer();
    // 'claude-3-haiku' prices only via src/core/pricing-data.json (dated
    // LiteLLM entry claude-3-haiku-20240307 + derived alias); the embedded
    // fallback has no entry.
    const cost = p.price(rec('claude-3-haiku', 1_000_000, 0));
    assert.ok(Number.isFinite(cost) && cost > 0, `cost=${cost}`);
  });
});

describe('alias resolution', () => {
  it('strips provider prefixes, date suffixes, and channels', () => {
    assert.equal(resolveAlias('anthropic/claude-sonnet-4-20250514'), 'claude-sonnet-4');
    assert.equal(resolveAlias('openai/gpt-5'), 'gpt-5');
    assert.equal(resolveAlias('google/gemini-2.5-pro-preview'), 'gemini-2.5-pro');
    assert.equal(resolveAlias('vertex_ai/claude-opus-4-20250514'), 'claude-opus-4');
    assert.equal(resolveAlias('CLAUDE-SONNET-4'), 'claude-sonnet-4');
    assert.equal(resolveAlias('google/gemini-3-pro-preview'), 'gemini-3-pro');
    assert.equal(resolveAlias('claude-fable-5-1'), 'claude-fable-5-1'); // no date/channel suffix to strip
    assert.equal(resolveAlias('claude-fable-5-2'), 'claude-fable-5-2');
    assert.equal(resolveAlias('claude-opus-5[1m]'), 'claude-opus-5'); // context-window tag
  });

  it('prices through aliases without a separate entry', () => {
    const p = createPricer();
    assert.equal(p.price(rec('anthropic/claude-opus-4-20250514', 1_000_000, 0)), 15);
    assert.equal(p.price(rec('openai/gpt-5-latest', 0, 500_000)), 5);
    assert.equal(p.price(rec('google/gemini-3-flash-preview', 1_000_000, 0)), 0.5);
  });
});

describe('unknown models', () => {
  it('returns NaN and records a warning — never a silent 0', () => {
    const p = createPricer();
    assert.ok(Number.isNaN(p.price(rec('mystery-model-v9', 1_000, 1_000))));
    const warnings = p.drainWarnings();
    assert.equal(warnings.length, 1);
    assert.match(warnings[0]!, /unknown model "mystery-model-v9"/);
    assert.deepEqual(p.drainWarnings(), []); // drained
  });
});

describe('<synthetic> and collapsed unknown-model warnings (issue #116)', () => {
  const multi = (models: unknown[]): CanonicalTokenRecord => ({
    ...rec('claude-haiku-4-5-20251001', 10, 10),
    extra: { raw: { models } },
  });
  it('<synthetic> is a non-billable pseudo-model: $0, no warning, on both paths', () => {
    const p = createPricer();
    assert.equal(p.price(rec('<synthetic>', 10, 10)), 0);
    assert.equal(
      p.price(
        multi([
          { model: '<synthetic>', input: 1, output: 1, cacheRead: 0, cacheWrite: 0 },
          { model: 'claude-haiku-4-5-20251001', input: 1_000_000, output: 0, cacheRead: 0, cacheWrite: 0, costUsd: 1 },
        ]),
      ),
      1,
    );
    assert.deepEqual(p.drainWarnings(), []);
  });

  it('the same unknown model across N sessions collapses to one line with the count', () => {
    const p = createPricer();
    for (let i = 0; i < 5; i++) {
      // two records per session: still 5 sessions
      p.price({ ...rec('mystery-model-v9', 1, 1), sessionId: `s${i}` });
      p.price({ ...rec('mystery-model-v9', 1, 1), sessionId: `s${i}` });
    }
    const warnings = p.drainWarnings();
    assert.equal(warnings.length, 1);
    assert.match(warnings[0]!, /unknown model "mystery-model-v9".* in 5 sessions/);
    assert.deepEqual(p.drainWarnings(), []);
  });

  it('records without a session id count as records; one occurrence keeps the old text', () => {
    const p = createPricer();
    p.price(rec('mystery-a', 1, 1));
    p.price(rec('mystery-b', 1, 1));
    p.price(rec('mystery-b', 1, 1));
    const w = p.drainWarnings();
    assert.equal(w.length, 2);
    assert.equal(w[0], 'pricing: unknown model "mystery-a" (alias "mystery-a"); cost not computed');
    assert.match(w[1]!, /unknown model "mystery-b".* in 2 records/);
  });

  it('two different unknown models give two lines', () => {
    const p = createPricer();
    p.price({ ...rec('mystery-a', 1, 1), sessionId: 's1' });
    p.price({ ...rec('mystery-b', 1, 1), sessionId: 's1' });
    p.price({ ...rec('mystery-a', 1, 1), sessionId: 's2' });
    const w = p.drainWarnings();
    assert.equal(w.length, 2);
    assert.ok(w.some((x) => /"mystery-a".* in 2 sessions/.test(x)));
    assert.ok(w.some((x) => /"mystery-b"/.test(x) && !/ in \d+ /.test(x)));
  });
});

describe('credit-metered records (kiro v2 MITM tap carriers)', () => {
  // Real kiro v2 shape: the wire exposes no model id, so parseMitmLine() omits
  // model (driver fills the 'unknown' sentinel) and the metering signal rides
  // in extra.credits (kiro units, NOT USD — nothing to price).
  const kiroRec = (model: string | undefined, credits: number): CanonicalTokenRecord => ({
    agent: 'kiro',
    ...(model !== undefined ? { model } : {}),
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    extra: { credits, totalTokens: 1234, raw: { event: 'meteringEvent' } },
    timestamp: 0,
  });

  it('prices 0 with no warning when the model is the unknown sentinel plus credits', () => {
    const p = createPricer();
    assert.equal(p.price(kiroRec('unknown', 0.42)), 0);
    assert.deepEqual(p.drainWarnings(), []);
  });

  it('prices 0 with no warning when the model field is absent plus credits', () => {
    const p = createPricer();
    assert.equal(p.price(kiroRec(undefined, 1.25)), 0);
    assert.deepEqual(p.drainWarnings(), []);
  });

  it('a full run of 8 tap records contributes 0 cost, never NaN, zero warnings', () => {
    const p = createPricer();
    let total = 0;
    for (let i = 0; i < 8; i++) {
      const cost = p.price(kiroRec('unknown', 0.1 * (i + 1)));
      assert.ok(!Number.isNaN(cost), `record ${i} priced NaN`);
      total += cost;
    }
    assert.equal(total, 0);
    assert.deepEqual(p.drainWarnings(), []);
  });

  it('still warns unknown-model when there is no credits signal (guard is credits-scoped)', () => {
    const p = createPricer();
    const noCredits: CanonicalTokenRecord = { ...kiroRec('unknown', 0.42), extra: { raw: {} } };
    assert.ok(Number.isNaN(p.price(noCredits)));
    assert.equal(p.drainWarnings().length, 1);
  });

  it('a known model with credits still prices normally (guard only covers missing/unknown)', () => {
    const p = createPricer();
    const known: CanonicalTokenRecord = {
      ...kiroRec('claude-sonnet-4', 0.42),
      inputTokens: 1_000_000,
      outputTokens: 100_000,
    };
    assert.equal(p.price(known), 3 + 1.5); // priced at sonnet-4 rates, credits ignored
    assert.deepEqual(p.drainWarnings(), []);
  });
});

describe('multi-model records (extra.raw.models per-model breakdown)', () => {
  // Real shapes from a claude opus-5 run (2026-09): the CLI routed a probe
  // call through haiku and the main turn through opus-5[1m]. The aggregated
  // record kept the first modelUsage key (haiku) as its label, and pricing
  // the mixed aggregate at haiku rates reported $0.0214 vs the true $0.1028.
  const multi = (slices: unknown[]): CanonicalTokenRecord => ({
    agent: 'claude',
    model: 'claude-haiku-4-5-20251001', // first-model label (pre-fix behavior)
    inputTokens: 954,
    outputTokens: 1671,
    cacheReadTokens: 26282,
    cacheWriteTokens: 7544,
    reasoningTokens: 55,
    extra: {
      raw: {
        input: 954,
        output: 1671,
        cacheRead: 26282,
        cacheWrite: 7544,
        reasoning: 55,
        models: slices,
      },
    },
    timestamp: 0,
  });

  const bugSlices = [
    // The 950-token haiku probe: a real API call that never appears in the
    // session JSONL — kept in the aggregate, billed at haiku rates via this
    // breakdown.
    { model: 'claude-haiku-4-5-20251001', input: 950, output: 11, cacheRead: 0, cacheWrite: 0, reasoning: 0, costUsd: 0.001005 },
    { model: 'claude-opus-5[1m]', input: 4, output: 1660, cacheRead: 26282, cacheWrite: 7544, reasoning: 55, costUsd: 0.101811 },
  ];

  it('sums CLI-reported per-model costUsd: the opus-5 run prices $0.1028, not the haiku-priced $0.0214', () => {
    const p = createPricer();
    const cost = p.price(multi(bugSlices));
    assert.ok(Math.abs(cost - 0.102816) < 1e-12, `cost=${cost}`);
    assert.ok(Math.abs(cost - 0.0213672) > 0.01, 'must not price the aggregate as one model');
  });

  it('prices each slice by its own model when costUsd is absent (claude-opus-5[1m] resolves via alias)', () => {
    const p = createPricer();
    const cost = p.price(multi(bugSlices.map(({ costUsd: _drop, ...s }) => s)));
    // haiku: (950*1 + 11*5)/1M = 0.001005;
    // opus-5: (4*5 + 26282*0.5 + 7544*6.25 + 1660*25)/1M = 0.101811.
    assert.ok(Math.abs(cost - 0.102816) < 1e-12, `cost=${cost}`);
  });

  it('one unpriceable slice voids the record: NaN plus a warning, never a silent partial sum', () => {
    const p = createPricer();
    const cost = p.price(
      multi([
        { model: 'claude-haiku-4-5-20251001', input: 950, output: 11, cacheRead: 0, cacheWrite: 0, costUsd: 0.001005 },
        { model: 'mystery-model-v9', input: 4, output: 1660, cacheRead: 0, cacheWrite: 0 },
      ]),
    );
    assert.ok(Number.isNaN(cost));
    const warnings = p.drainWarnings();
    assert.equal(warnings.length, 1);
    assert.match(warnings[0]!, /unknown model "mystery-model-v9".*per-model breakdown/);
  });

  it('single-model behavior unchanged: no breakdown, or a one-entry one, still prices the aggregate', () => {
    const p = createPricer();
    assert.equal(p.price(rec('claude-haiku-4-5', 954, 1671, 26282, 7544)), 0.0213672);
    const oneEntry = multi([
      { model: 'claude-haiku-4-5-20251001', input: 954, output: 1671, cacheRead: 26282, cacheWrite: 7544, reasoning: 55, costUsd: 9 },
    ]);
    // A 1-entry breakdown is ignored (the aggregate IS that model's usage);
    // the per-entry costUsd is NOT substituted in.
    assert.equal(p.price(oneEntry), 0.0213672);
  });
});

describe('external LiteLLM-style cost map', () => {
  it('accepts per-token *_cost_per_token fields and overrides the fallback', () => {
    const dir = mkdtempSync(join(tmpdir(), 'harness-pricing-'));
    const mapPath = join(dir, 'prices.json');
    writeFileSync(
      mapPath,
      JSON.stringify({
        // LiteLLM per-token form: $5 / $25 per 1M.
        'claude-sonnet-4': {
          input_cost_per_token: 0.000005,
          output_cost_per_token: 0.000025,
          cache_read_input_token_cost: 0.0000005,
          cache_creation_input_token_cost: 0.00000625,
        },
      }),
    );
    const p = createPricer(mapPath);
    assert.equal(p.price(rec('claude-sonnet-4', 1_000_000, 100_000, 1_000_000, 0)), 5 + 2.5 + 0.5);
  });

  it('accepts per-1M fields too', () => {
    const dir = mkdtempSync(join(tmpdir(), 'harness-pricing-'));
    const mapPath = join(dir, 'prices.json');
    writeFileSync(mapPath, JSON.stringify({ 'weird-model': { input: 2, output: 4, cache_read: 0.2, cache_creation: 0 } }));
    const p = createPricer(mapPath);
    assert.equal(p.price(rec('weird-model', 1_000_000, 0)), 2);
  });

  it('falls back to embedded map with a warning on unreadable paths', () => {
    const p = createPricer('/nonexistent/prices.json');
    assert.equal(p.price(rec('claude-sonnet-4', 1_000_000, 0)), 3);
    assert.ok(p.drainWarnings().some((w) => /failed to load cost map/.test(w)));
  });
});

describe('issue #103: claude-opus-5-5 / claude-sonnet-5-5', () => {
  it('prices both -5-5 flagships exactly, no warnings', () => {
    const p = createPricer();
    // Per 1M: sonnet-5-5 2/10/0.1/2.5, opus-5-5 4/20/0.2/5
    // (Anthropic list rates). No TTL split: writes bill at 5m.
    assert.ok(Math.abs(p.price(rec('claude-sonnet-5-5', 1_000_000, 1_000_000, 1_000_000, 1_000_000)) - (2 + 10 + 0.1 + 2.5)) < 1e-9);
    assert.ok(Math.abs(p.price(rec('claude-opus-5-5', 1_000_000, 1_000_000, 1_000_000, 1_000_000)) - (4 + 20 + 0.2 + 5)) < 1e-9);
    assert.deepEqual(p.drainWarnings(), []);
  });

  it('prices opus-5-6 and sonnet-5-6 at the Anthropic list rates, no warnings', () => {
    const p = createPricer();
    // https://platform.claude.com/docs/en/about-claude/pricing: opus 4/20/0.2/5/8, sonnet 2/10/0.1/2.5/4.
    const near = (got: number, want: number) => assert.ok(Math.abs(got - want) < 1e-9, `${got} vs ${want}`);
    near(p.price(rec('claude-opus-5-6', 1_000_000, 1_000_000, 1_000_000, 1_000_000)), 4 + 20 + 0.2 + 5);
    near(p.price(rec('claude-sonnet-5-6', 1_000_000, 1_000_000, 1_000_000, 1_000_000)), 2 + 10 + 0.1 + 2.5);
    assert.deepEqual(p.drainWarnings(), []);
  });

  it('dated -5-5 variants resolve through resolveAlias to the exact entry (no estimate)', () => {
    const p = createPricer();
    assert.equal(resolveAlias('claude-sonnet-5-5-20261001'), 'claude-sonnet-5-5');
    assert.equal(p.price(rec('anthropic/claude-opus-5-5-20261001', 1_000_000, 0)), 4);
    assert.deepEqual(p.drainWarnings(), []);
  });

  it('family fallback prices an unknown dated variant at its family rate, marked estimated once per model', () => {
    const p = createPricer();
    // claude-sonnet-5-99-20261101 has no exact entry anywhere; the longest
    // family key that is a segment-prefix of the alias is claude-sonnet-5,
    // so the record prices at sonnet-5 rates (2/10 per 1M) as an estimate.
    assert.equal(p.price(rec('claude-sonnet-5-99-20261101', 1_000_000, 1_000_000)), 2 + 10);
    const warnings = p.drainWarnings();
    assert.equal(warnings.length, 1);
    assert.match(warnings[0]!, /family fallback "claude-sonnet-5" \(provenance: estimated\)/);
    // Warned once per model, not per record.
    assert.equal(p.price(rec('claude-sonnet-5-99-20261101', 1_000_000, 0)), 2);
    assert.deepEqual(p.drainWarnings(), []);
  });

  it('models with no family match still warn and price NaN — never silently priced', () => {
    const p = createPricer();
    // Dated variant of an unrelated model: no exact entry, no >=2-segment
    // family prefix in the table (unpriced-state-records behavior intact).
    assert.ok(Number.isNaN(p.price(rec('mystery-model-v9-20261101', 1_000, 1_000))));
    const warnings = p.drainWarnings();
    assert.equal(warnings.length, 1);
    assert.match(warnings[0]!, /unknown model "mystery-model-v9-20261101"/);
  });

  it('a family-fallback slice in a multi-model record prices instead of voiding the record', () => {
    const p = createPricer();
    const multiRec: CanonicalTokenRecord = {
      ...rec('claude-haiku-4-5', 0, 0, 0, 0),
      extra: {
        raw: {
          models: [
            { model: 'claude-sonnet-5-99-20261101', input: 1_000_000, output: 0, cacheRead: 0, cacheWrite: 0 },
            { model: 'claude-opus-5-5', input: 1_000_000, output: 0, cacheRead: 0, cacheWrite: 0 },
          ],
        },
      },
    };
    // sonnet-5-99 estimated at sonnet-5 rates ($2) + opus-5-5 exact ($4).
    assert.equal(p.price(multiRec), 2 + 4);
    assert.ok(p.drainWarnings().some((w) => /family fallback "claude-sonnet-5" \(provenance: estimated\)/.test(w)));
  });
});

describe('pricing override file (AGENTIC_CODING_HARNESS_PRICING_OVERRIDE)', () => {
  const withEnv = (value: string | undefined, fn: () => void): void => {
    const prev = process.env.AGENTIC_CODING_HARNESS_PRICING_OVERRIDE;
    if (value === undefined) delete process.env.AGENTIC_CODING_HARNESS_PRICING_OVERRIDE;
    else process.env.AGENTIC_CODING_HARNESS_PRICING_OVERRIDE = value;
    try {
      fn();
    } finally {
      if (prev === undefined) delete process.env.AGENTIC_CODING_HARNESS_PRICING_OVERRIDE;
      else process.env.AGENTIC_CODING_HARNESS_PRICING_OVERRIDE = prev;
    }
  };
  const tmpMap = (name: string, content: string): string => {
    const dir = mkdtempSync(join(tmpdir(), 'harness-pricing-'));
    const path = join(dir, name);
    writeFileSync(path, content);
    return path;
  };

  it('extends the bundled table: a brand-new model prices from the override', () => {
    const path = tmpMap('prices.json', JSON.stringify({ 'brand-new-model': { input: 3, output: 4, cache_read: 0, cache_creation: 0 } }));
    withEnv(path, () => {
      const p = createPricer();
      assert.equal(p.price(rec('brand-new-model', 1_000_000, 0)), 3);
      assert.deepEqual(p.drainWarnings(), []);
    });
  });

  it('wins over bundled prices: claude-opus-5-5 repriced from the override', () => {
    const path = tmpMap('prices.json', JSON.stringify({ 'claude-opus-5-5': { input: 1, output: 2, cache_read: 0.1, cache_creation: 0 } }));
    withEnv(path, () => {
      const p = createPricer();
      assert.equal(p.price(rec('claude-opus-5-5', 1_000_000, 1_000_000, 1_000_000)), 1 + 2 + 0.1);
      assert.deepEqual(p.drainWarnings(), []);
    });
  });

  it('a missing override file is a no-op: bundled prices, zero warnings', () => {
    withEnv(join(tmpdir(), 'harness-pricing-does-not-exist.json'), () => {
      const p = createPricer();
      assert.equal(p.price(rec('claude-sonnet-5-5', 1_000_000, 0)), 2);
      assert.deepEqual(p.drainWarnings(), []);
    });
  });

  it('a malformed override file warns once and does not crash (bundled prices stay)', () => {
    const path = tmpMap('broken.json', '{not json');
    withEnv(path, () => {
      const p = createPricer();
      assert.equal(p.price(rec('claude-sonnet-5-5', 1_000_000, 0)), 2);
      const warnings = p.drainWarnings();
      assert.equal(warnings.length, 1);
      assert.match(warnings[0]!, /failed to load cost map/);
    });
  });

  it('an explicit costMapPath still wins over the env override', () => {
    const envPath = tmpMap('env.json', '{broken');
    const explicitPath = tmpMap('explicit.json', JSON.stringify({ 'claude-sonnet-5-5': { input: 9, output: 0, cache_read: 0, cache_creation: 0 } }));
    withEnv(envPath, () => {
      const p = createPricer(explicitPath);
      assert.equal(p.price(rec('claude-sonnet-5-5', 1_000_000, 0)), 9);
      assert.deepEqual(p.drainWarnings(), []);
    });
  });
});
