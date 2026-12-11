/**
 * Regression tests for the post-audit hardening batch (no network, no spend):
 *  - error-classifier: non-Anthropic context-overflow strings → context_limit
 *  - image budget: caller-resolved cost closes the static-table $0 bypass
 *  - atomic persistence: in-place swap, .bak snapshot, .bak recovery on corruption
 */
import './isolated-home.mjs';
process.env.FRANKLIN_NO_AUDIT = '1';
process.env.FRANKLIN_NO_PERSIST = '1';

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

// ── error-classifier: context-limit wire strings ──────────────────────────
test('classifyAgentError maps non-Anthropic context-overflow strings to context_limit', async () => {
  const { classifyAgentError } = await import('../dist/agent/error-classifier.js');
  for (const msg of [
    "context_length_exceeded: This model's maximum context length is 128000 tokens",
    'Input exceeds the context window for this model',
    'context_window exceeded',
  ]) {
    assert.equal(classifyAgentError(msg).category, 'context_limit', `"${msg}" should be context_limit`);
  }
});

// ── image budget bypass: caller-resolved cost enforces the cap ─────────────
test('checkImageBudget enforces the caller-resolved cost for a model absent from the static table', async () => {
  const { ContentLibrary } = await import('../dist/content/library.js');
  const { checkImageBudget } = await import('../dist/content/record-image.js');
  const lib = new ContentLibrary();
  const c = lib.create({ type: 'blog', title: 'x', budgetUsd: 0.03 });
  // A synthetic id NOT in the static PRICE_TABLE → the static estimate is $0
  // and would wrongly greenlight (documents the bypass). (Was
  // xai/grok-imagine-image-pro until the 2026-08-12 catalog sync added it.)
  const noOverride = checkImageBudget(lib, c.id, 'example/future-image-model', '1024x1024');
  assert.equal(noOverride.ok, true, 'static table returns $0 for an unlisted model — the gap');
  // With the caller-resolved $0.07 (from the live catalog) it must refuse.
  const withOverride = checkImageBudget(lib, c.id, 'example/future-image-model', '1024x1024', 1, 0.07);
  assert.equal(withOverride.ok, false, 'caller-resolved cost must enforce the budget cap');
});

test('recordImageAsset books the caller-resolved cost, not the $0 static estimate', async () => {
  const { ContentLibrary } = await import('../dist/content/library.js');
  const { recordImageAsset } = await import('../dist/content/record-image.js');
  const lib = new ContentLibrary();
  const c = lib.create({ type: 'blog', title: 'Hero', budgetUsd: 1 });
  const dec = recordImageAsset(lib, {
    contentId: c.id, imagePath: '/tmp/h.png',
    model: 'example/future-image-model', size: '1024x1024', costUsd: 0.07,
  });
  assert.equal(dec.ok, true);
  assert.equal(dec.costUsd, 0.07);
  assert.equal(lib.get(c.id).spentUsd, 0.07, 'real spend booked against the budget');
});

// ── atomic persistence ────────────────────────────────────────────────────
test('atomicWriteFileSync swaps in place, keeps a .bak, leaves no .tmp', async () => {
  const { atomicWriteFileSync } = await import('../dist/storage/atomic.js');
  const dir = mkdtempSync(join(tmpdir(), 'fr-atomic-'));
  try {
    const f = join(dir, 'data.json');
    atomicWriteFileSync(f, 'A');
    assert.equal(readFileSync(f, 'utf8'), 'A');
    assert.equal(existsSync(`${f}.bak`), false, 'first write makes no .bak');
    atomicWriteFileSync(f, 'B');
    assert.equal(readFileSync(f, 'utf8'), 'B');
    assert.equal(readFileSync(`${f}.bak`, 'utf8'), 'A', 'previous good copy preserved as .bak');
    assert.equal(existsSync(`${f}.tmp`), false, 'no temp file left behind');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('loadLibrary recovers from .bak when the live file is corrupt', async () => {
  const { ContentLibrary } = await import('../dist/content/library.js');
  const { saveLibrary, loadLibrary } = await import('../dist/content/store.js');
  const dir = mkdtempSync(join(tmpdir(), 'fr-lib-'));
  try {
    const f = join(dir, 'library.json');
    const v1 = new ContentLibrary(); v1.create({ type: 'blog', title: 'one', budgetUsd: 1 });
    saveLibrary(v1, f);                       // file = v1, no .bak yet
    const v2 = new ContentLibrary();
    v2.create({ type: 'blog', title: 'one', budgetUsd: 1 });
    v2.create({ type: 'blog', title: 'two', budgetUsd: 1 });
    saveLibrary(v2, f);                        // file = v2, .bak = v1
    writeFileSync(f, '{ corrupt json', 'utf8'); // simulate a torn write
    const loaded = loadLibrary(f);
    assert.ok(loaded, 'should recover from .bak rather than return null');
    assert.equal(loaded.list().length, 1, 'recovered the last good (v1) snapshot');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('loadPortfolio recovers from .bak when the live file is corrupt', async () => {
  const { Portfolio } = await import('../dist/trading/portfolio.js');
  const { savePortfolio, loadPortfolio } = await import('../dist/trading/store.js');
  const dir = mkdtempSync(join(tmpdir(), 'fr-pf-'));
  try {
    const f = join(dir, 'portfolio.json');
    const pf = new Portfolio({ startingCashUsd: 1000 });
    savePortfolio(pf, f);   // file, no .bak
    savePortfolio(pf, f);   // .bak now holds a valid snapshot
    writeFileSync(f, 'not json', 'utf8');
    const loaded = loadPortfolio(f);
    assert.ok(loaded, 'should recover the portfolio from .bak rather than zeroing P&L');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// ── image cost resolution: size-aware, never undercounts a large tier ──────
// The live catalog per_image price is a single flat 1024 figure; the static
// table is size-aware. resolveImageUnitCost takes the higher of the two so the
// budget check / spend confirm / asset record can't undercount a big size.
test('resolveImageUnitCost prefers the size-aware price over a size-blind catalog flat', async () => {
  const { resolveImageUnitCost } = await import('../dist/tools/imagegen.js');
  // gpt-image-2 catalogued at the flat 1024 base ($0.06 → $0.061 with the $0.001 fee; no media margin since 2026-11-30).
  const catalog = { id: 'openai/gpt-image-2', billing_mode: 'per_image', pricing: { per_image: 0.06 } };
  // Default 1024 size: catalog (with margin + fee) wins.
  assert.equal(resolveImageUnitCost(catalog, 'openai/gpt-image-2', '1024x1024'), 0.061);
  // Large size really costs $0.12 base (GATEWAY_MARGIN is 1 since 2026-11-30); the
  // size-blind catalog $0.061 must NOT win, and the static operand carries the margin.
  assert.equal(resolveImageUnitCost(catalog, 'openai/gpt-image-2', '1536x1024'), 0.12,
    'large-tier charge must not be undercounted to the 1024 catalog price (margin included)');
});

test('resolveImageUnitCost keeps the catalog price for a model absent from the static table', async () => {
  const { resolveImageUnitCost } = await import('../dist/tools/imagegen.js');
  // A synthetic model NOT in the static PRICE_TABLE (static → $0).
  const catalog = { id: 'example/future-image-model', billing_mode: 'per_image', pricing: { per_image: 0.07 } };
  assert.equal(resolveImageUnitCost(catalog, 'example/future-image-model', '1024x1024'), 0.071,
    'catalog price (closing the $0 bypass) survives when the static table omits the model');
});

test('resolveImageUnitCost falls back to the size-aware static estimate when the catalog is unavailable', async () => {
  const { resolveImageUnitCost } = await import('../dist/tools/imagegen.js');
  // catalogModel null simulates a cold-cache catalog fetch failure.
  assert.equal(resolveImageUnitCost(null, 'openai/gpt-image-2', '1536x1024'), 0.12);
});

// ── video / music cost resolution: same unify-and-never-undercount contract ──
test('resolveVideoUnitCost prefers the per-second catalog price over the flat $0.05/s fallback', async () => {
  const { resolveVideoUnitCost } = await import('../dist/tools/videogen.js');
  // Seedance: real $0.15/s. An 8s clip really costs 8×0.15 + $0.001 fee = $1.201, NOT 8×0.05.
  const seedance = { id: 'token360/seedance-2.0-fast', billing_mode: 'per_second', pricing: { per_second: 0.15 } };
  assert.equal(resolveVideoUnitCost(seedance, 8), 1.201,
    'catalog per-second price must win — flat $0.40 would ~3x-undercount the budget');
  // Cold catalog (null): degrade to the flat estimate, margin-included.
  assert.equal(resolveVideoUnitCost(null, 8), +(8 * 0.05).toFixed(6));
});

test('resolveMusicUnitCost prefers the per-track catalog price over the flat PRICE_USD fallback', async () => {
  const { resolveMusicUnitCost } = await import('../dist/tools/musicgen.js');
  // A pricier non-default music model: real $0.30/track → $0.301 with the $0.001 fee.
  const pricey = { id: 'some/pricey-music', billing_mode: 'per_track', pricing: { per_track: 0.30 } };
  assert.equal(resolveMusicUnitCost(pricey), 0.301,
    'catalog per-track price must win over the flat default-model PRICE_USD');
  // Default model / cold catalog: the default's flat price ($0.199 + $0.001) holds.
  assert.equal(resolveMusicUnitCost(null), 0.2);
  // Lyria is booked at its OWN price, not MiniMax's: catalog $0.08 → $0.081.
  const lyria = { id: 'google/lyria-3.5', billing_mode: 'per_track', pricing: { per_track: 0.08 } };
  assert.equal(resolveMusicUnitCost(lyria, 'google/lyria-3.5'), 0.081);
  assert.equal(resolveMusicUnitCost(null, 'google/lyria-3.5'), 0.081, 'cold catalog: the model\'s own fallback');
  assert.equal(resolveMusicUnitCost(null, 'google/lyria-3-clip'), 0.041);
  // An unknown model with a cold catalog is booked at the dearest known track:
  // ElevenLabs at 240 s ($0.60 + $0.001), above MiniMax's flat $0.20.
  assert.equal(resolveMusicUnitCost(null, 'some/new-music'), 0.601);
  assert.equal(resolveMusicUnitCost(null, 'toString'), 0.601);
  assert.equal(resolveMusicUnitCost(null, 'some/new-music', 5), 0.601, 'whatever length it names');
  // ElevenLabs Music v2.5 is per SECOND of the requested length: $0.0025/s +
  // Base's $0.001 (the live unpaid 402 for 60 s is 151000 micro).
  assert.equal(resolveMusicUnitCost(null, 'elevenlabs/music-v2.5', 60), 0.151);
  assert.equal(resolveMusicUnitCost(null, 'elevenlabs/music-v2.5', 240), 0.601);
  assert.equal(resolveMusicUnitCost(null, 'elevenlabs/music-v2.5'), 0.076, 'no length = the gateway default 30 s');
  // The live catalog row carries no default length; estimateCostUsd's generic
  // 8 s must not undercount it, so the requested (or 30 s) length is passed.
  const el = { id: 'elevenlabs/music-v2.5', billing_mode: 'per_second', pricing: { per_second: 0.0025, max_duration_seconds: 240 } };
  assert.equal(resolveMusicUnitCost(el, 'elevenlabs/music-v2.5', 60), 0.151);
  assert.equal(resolveMusicUnitCost(el, 'elevenlabs/music-v2.5'), 0.076);
  assert.equal(resolveMusicUnitCost(el, 'elevenlabs/music-v2.5', 5), 0.0135);
  // A per-second model this build does not know yet is priced from the catalog
  // at the requested length (30 s by default), not estimateCostUsd's 8 s.
  const newPerSecond = { id: 'some/per-second-music', billing_mode: 'per_second', pricing: { per_second: 0.01 } };
  assert.equal(resolveMusicUnitCost(newPerSecond), 0.301);
  assert.equal(resolveMusicUnitCost(newPerSecond, 'some/per-second-music', 100), 1.001);
  // A catalog row that prices an unknown model at $0 (an unrecognised
  // billing_mode) is not a price: the dearest-track fallback holds.
  const unpriced = { id: 'some/odd-music', billing_mode: 'per_bar', pricing: { per_bar: 0.5 } };
  assert.equal(resolveMusicUnitCost(unpriced), 0.601);
  // The legacy minimax/music-2.5 is remapped to 2.5+ by the gateway and books
  // 2.5+'s $0.20, not the unknown-id $0.601.
  assert.equal(resolveMusicUnitCost(null, 'minimax/music-2.5'), 0.2);
  assert.equal(resolveMusicUnitCost(null, 'minimax/music-2.5', 240), 0.2);
});

// ── prefetch stock cost is the REAL spend, not a hardcoded $0.001 on a cache hit ──
// The prefetch books the stock-price cost by diffing blockrun telemetry around
// the call: recordFetch fires only on a fresh paid fetch, never on a 5-min cache
// hit, so a repeat ticker within the window books $0 instead of over-reporting.
test('blockrun spend diff counts a fresh paid fetch but $0 on a cache hit (no over-report)', async () => {
  const { recordFetch, blockrunSpendUsdToday, resetTelemetry } =
    await import('../dist/trading/providers/telemetry.js');
  const { cached, clearCache } = await import('../dist/trading/providers/blockrun/client.js');
  resetTelemetry();
  clearCache();
  let paidCalls = 0;
  // Mirror the paid stock-price fetcher: a cache MISS runs fn (records $0.001);
  // a cache HIT returns the stored value without running fn again.
  const fetchPaid = async () => {
    paidCalls++;
    recordFetch({ provider: 'blockrun', endpoint: '/v1/stocks/us/price', ok: true, latencyMs: 5, costUsd: 0.001 });
    return { price: 100 };
  };
  let before = blockrunSpendUsdToday();
  await cached('stock:us:AAPL', 60_000, fetchPaid);
  assert.equal(Math.max(0, blockrunSpendUsdToday() - before), 0.001, 'fresh fetch books the real $0.001');
  before = blockrunSpendUsdToday();
  await cached('stock:us:AAPL', 60_000, fetchPaid);
  assert.equal(Math.max(0, blockrunSpendUsdToday() - before), 0, 'cache hit books $0 — no phantom spend');
  assert.equal(paidCalls, 1, 'the paid fetch ran exactly once');
});

// ── --max-spend ceiling basis: getLiveSpendUsd counts paid-tool USDC ──
// The agent loop diffs getLiveSpendUsd() around tool execution to fold paid-tool
// spend into the session cost ceiling. recordUsage feeds it BEFORE the test/audit
// gates, so the ceiling sees real spend even when history persistence is off.
test('getLiveSpendUsd counts paid-tool spend even when history persistence is suppressed', async () => {
  const { recordUsage, getLiveSpendUsd, resetLiveSpend } = await import('../dist/stats/tracker.js');
  resetLiveSpend();
  const before = getLiveSpendUsd();
  // FRANKLIN_NO_AUDIT=1 (set at file top) suppresses the history rows below, but
  // the --max-spend ceiling must still see the real USDC these paid tools spent.
  recordUsage('DeFiLlama:/v1/defi/protocols', 0, 0, 0.005, 12);
  recordUsage('MultiChainRPC:base', 0, 0, 0.002, 8);
  recordUsage('free/model', 0, 0, 0, 5); // a free call adds nothing
  assert.equal(+(getLiveSpendUsd() - before).toFixed(6), 0.007,
    'live spend = $0.005 + $0.002; the free call is ignored');
});
