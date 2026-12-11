import './isolated-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import snapshot from '@blockrun/model-catalog/snapshot' with { type: 'json' };
import { buildModelList } from '../dist/serve/model-list.js';

test('models.list groups every available chat model with the latest generations first', () => {
  const row = (id, extra = {}) => ({ id, name: id, categories: ['chat'], billing_mode: 'paid', pricing: { input: 1, output: 2 }, ...extra });
  const rows = [
    row('google/gemini-2.5-pro'),
    row('openai/gpt-4.1'),
    row('anthropic/claude-haiku-4.5', { billing_mode: 'free' }),
    row('google/gemini-3.1-pro'),
    row('anthropic/claude-fable-5.1'),
    row('openai/gpt-6.1-sol', { context_window: 1_000_000 }),
    row('google/gemini-4-argon'),
    row('openai/gpt-6-astra'),
    row('google/gemini-3.8-flash'),
    row('test/future-chat'),
    row('google/image-model', { categories: ['image'] }),
    row('openai/gpt-99', { available: false }),
  ];
  const list = buildModelList(rows);
  assert.deepEqual(list.map(m => m.id), [
    'anthropic/claude-fable-5.1', 'anthropic/claude-haiku-4.5',
    'openai/gpt-6.1-sol', 'openai/gpt-6-astra', 'openai/gpt-4.1',
    'google/gemini-4-argon', 'google/gemini-3.8-flash', 'google/gemini-3.1-pro', 'google/gemini-2.5-pro',
    'test/future-chat',
  ]);
  assert.equal(list.find(m => m.id === 'anthropic/claude-haiku-4.5').free, true);
  assert.equal(list.find(m => m.id === 'openai/gpt-6.1-sol').contextWindow, 1_000_000);
  assert.deepEqual([...new Set(list.map(m => m.group))], ['Anthropic', 'OpenAI', 'Google', 'Test']);
  assert.equal(rows[0].id, 'google/gemini-2.5-pro', 'input order is not mutated');
});

test('Desktop and expanded terminal pickers share verified release-date ordering', async () => {
  const { reconcileExpandedPicker } = await import('../dist/ui/model-picker.js');
  const rows = [
    { id: 'google/gemini-4-argon', name: 'Gemini 4 Argon', release_date: '2026-09-01' },
    { id: 'google/gemini-3.8-flash', name: 'Gemini 3.8 Flash', release_date: '2026-10-01' },
  ].map(m => ({ ...m, categories: ['chat'], billing_mode: 'paid', pricing: { input: 1, output: 2 } }));
  const expected = ['google/gemini-3.8-flash', 'google/gemini-4-argon'];
  assert.deepEqual(buildModelList(rows).map(m => m.id), expected);
  const expanded = reconcileExpandedPicker(rows).categories.find(c => c.category === 'Google / Gemini');
  assert.deepEqual(expanded.models.map(m => m.id), expected);
});

process.env.RUNCODE_CHAIN = 'solana';
delete process.env.FRANKLIN_CATALOG_OFFLINE;
const auth = await import('../dist/payments/auth-mode.js');
auth.useWalletMode();

test('Franklin refreshes central catalog, picker, aliases and pricing without a rebuild', async () => {
  let bundle = structuredClone(snapshot);
  let rows = bundle.catalog.models.filter(m => m.networks.solana.listed).map(m => ({ id: m.id, name: m.name, ...m.networks.solana }));
  let broken = false;
  const server = createServer((req, res) => {
    if (broken) { res.writeHead(503); res.end(); return; }
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify(req.url === '/catalog' ? bundle : { data: rows }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  process.env.BLOCKRUN_MODEL_CATALOG_URL = `${base}/catalog`;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (url, options) => originalFetch(String(url).includes('/api/v1/models') ? `${base}/models` : url, options);
  try {
    const catalog = await import('../dist/model-catalog.js');
    const picker = await import('../dist/ui/model-picker.js');
    const pricing = await import('../dist/pricing.js');
    const list = picker.PICKER_MODELS_FLAT;
    let state = await catalog.refreshModelCatalog({ force: true });
    assert.equal(state.source, 'live');
    assert.equal(state.lastError, undefined);
    assert.equal(list.length, state.groups.filter(g => g.id !== 'other').flatMap(g => g.models).length + 1);
    assert.ok(!list.some(m => m.id === 'openai/gpt-6-astra'), 'uncurated models stay behind +more');
    assert.equal(picker.resolveModel('openai/gpt-6-astra'), 'openai/gpt-6-astra');
    assert.ok(!list.some(m => m.id === 'openai/o3'), 'Solana category overlay must apply');
    assert.equal(picker.resolveModel('kimi'), 'moonshot/kimi-k3.1-pro');

    // Only the centrally served data changes below. No code/package rebuild.
    const id = 'test/future-model';
    const model = { id, name: 'Future Model', categories: ['chat'], billing_mode: 'paid', pricing: { input: 0.88, output: 2.5 } };
    rows.push(model);
    bundle.catalog.models.push({ id, name: model.name, provider: 'test', lifecycle: 'active', declared_capabilities: ['chat'], aliases: [], redirects: [], networks: { solana: { ...model, listed: true }, base: { listed: false, categories: [], billing_mode: 'unavailable', pricing: {} } } });
    const bump = version => {
      bundle.catalog.catalog_version = bundle.picker_policy.catalog_version = bundle.router_policy.catalog_version = version;
    };
    bump('2026.09.29.2');
    const view = bundle.picker_policy.views.default_chat;
    view.shortcuts.future = id;
    // Curation is policy data too: promoting the model into a group reaches the picker live.
    view.model_ids.push(id);
    view.groups[0].model_ids.push(id);
    state = await catalog.refreshModelCatalog({ force: true });
    assert.equal(state.lastError, undefined);
    assert.equal(state.version, '2026.09.29.2');
    assert.equal(picker.PICKER_MODELS_FLAT, list);
    assert.ok(list.some(m => m.id === id && m.price === '$0.88/$2.5'));
    assert.equal(picker.resolveModel('future'), id);
    assert.equal(pricing.estimateCost(id, 1_000_000, 1_000_000), 3.38);

    model.pricing.input = 1.25;
    await catalog.refreshModelCatalog({ force: true });
    assert.equal(pricing.MODEL_PRICING[id].input, 1.25);
    assert.ok(list.some(m => m.id === id && m.price === '$1.25/$2.5'));
    broken = true;
    state = await catalog.refreshModelCatalog({ force: true });
    assert.match(state.lastError, /503/);
    assert.ok(list.some(m => m.id === id), 'last good cache retained on outage');

    broken = false;
    rows = rows.filter(m => m.id !== id);
    bundle.catalog.models = bundle.catalog.models.filter(m => m.id !== id);
    delete view.shortcuts.future;
    view.model_ids = view.model_ids.filter(x => x !== id);
    view.groups[0].model_ids = view.groups[0].model_ids.filter(x => x !== id);
    bump('2026.09.29.3');
    state = await catalog.refreshModelCatalog({ force: true });
    assert.equal(state.lastError, undefined);
    assert.ok(!list.some(m => m.id === id));
    assert.equal(picker.MODEL_SHORTCUTS.future, undefined);
    assert.equal(pricing.MODEL_PRICING[id], undefined);
    assert.ok(pricing.MODEL_PRICING['moonshot/kimi-k2.5'], 'historical session prices remain readable');
  } finally {
    globalThis.fetch = originalFetch;
    delete process.env.BLOCKRUN_MODEL_CATALOG_URL;
    await new Promise(resolve => server.close(resolve));
  }
});


test('catalog isolates Base, Solana and API accounts and keeps credentials off policy requests', async () => {
  const originalFetch = globalThis.fetch;
  const originalKey = process.env.BLOCKRUN_API_KEY;
  const originalPolicyUrl = process.env.BLOCKRUN_MODEL_CATALOG_URL;
  const policyUrl = 'https://catalog.example.test/snapshot.json';
  process.env.BLOCKRUN_MODEL_CATALOG_URL = policyUrl;
  const catalog = await import('../dist/model-catalog.js');
  const gateway = await import('../dist/gateway-models.js');
  const requests = [];
  let releaseBase;
  let baseStarted;
  const started = new Promise(resolve => { baseStarted = resolve; });
  globalThis.fetch = async (url, init) => {
    const target = String(url);
    const headers = new Headers(init?.headers);
    requests.push({ target, authenticated: headers.has('Authorization') });
    if (target === policyUrl) {
      assert.equal(headers.has('Authorization'), false);
      return Response.json(snapshot);
    }
    let id;
    if (target.startsWith('https://blockrun.ai/')) {
      assert.equal(headers.has('Authorization'), false);
      baseStarted();
      await new Promise(resolve => { releaseBase = resolve; });
      id = 'test/base-only';
    } else if (target.startsWith('https://sol.blockrun.ai/')) {
      assert.equal(headers.has('Authorization'), false);
      id = 'test/solana-only';
    } else {
      assert.ok(target.startsWith('https://api.blockrun.ai/'));
      assert.equal(headers.get('Authorization'), `Bearer ${process.env.BLOCKRUN_API_KEY}`);
      id = process.env.BLOCKRUN_API_KEY.endsWith('A') ? 'test/account-a' : 'test/account-b';
    }
    return Response.json({ data: [{ id, name: id, categories: ['chat'], billing_mode: 'paid', pricing: { input: 1, output: 2 } }] });
  };
  try {
    auth.useWalletMode();
    gateway.clearGatewayModelsCache();
    const basePending = catalog.refreshModelCatalog({ network: 'base', force: true });
    await started;
    const solana = await catalog.refreshModelCatalog({ network: 'solana', force: true });
    assert.equal(solana.models[0].id, 'test/solana-only');
    releaseBase();
    assert.equal((await basePending).models[0].id, 'test/base-only');
    assert.equal(catalog.getModelCatalog().models[0].id, 'test/solana-only');
    const { MODEL_SHORTCUTS } = await import('../dist/ui/model-picker.js');
    assert.equal(MODEL_SHORTCUTS['test/solana-only'], 'test/solana-only');
    assert.equal(MODEL_SHORTCUTS['test/base-only'], undefined);

    for (const suffix of ['A', 'B']) {
      process.env.BLOCKRUN_API_KEY = `brk_test_${'x'.repeat(24)}${suffix}`;
      auth.resetPayModeCache();
      const rows = await gateway.getGatewayModels();
      assert.equal(rows[0].id, `test/account-${suffix.toLowerCase()}`);
    }
    assert.equal(requests.filter(r => r.authenticated).length, 2);
  } finally {
    releaseBase?.();
    globalThis.fetch = originalFetch;
    if (originalKey === undefined) delete process.env.BLOCKRUN_API_KEY;
    else process.env.BLOCKRUN_API_KEY = originalKey;
    if (originalPolicyUrl === undefined) delete process.env.BLOCKRUN_MODEL_CATALOG_URL;
    else process.env.BLOCKRUN_MODEL_CATALOG_URL = originalPolicyUrl;
    auth.useWalletMode();
    gateway.clearGatewayModelsCache();
  }
});


test('metadata can load before --wallet overrides an invalid configured API key', async () => {
  const originalKey = process.env.BLOCKRUN_API_KEY;
  const catalog = await import('../dist/model-catalog.js');
  try {
    process.env.BLOCKRUN_API_KEY = 'invalid-test-key';
    auth.resetPayModeCache();
    assert.ok(catalog.getModelCatalog().models.length > 0);
    assert.doesNotThrow(() => catalog.getModelCatalogIdentity());
    await assert.rejects(catalog.refreshModelCatalog(), /Invalid API key/);
    auth.useWalletMode();
    assert.ok(catalog.getModelCatalog().models.length > 0);
  } finally {
    if (originalKey === undefined) delete process.env.BLOCKRUN_API_KEY;
    else process.env.BLOCKRUN_API_KEY = originalKey;
    auth.useWalletMode();
    catalog.clearModelCatalogCache();
  }
});

test('malformed remote picker policy retains usable state while live gateway prices refresh', async () => {
  const catalog = await import('../dist/model-catalog.js');
  const originalFetch = globalThis.fetch;
  const originalPolicyUrl = process.env.BLOCKRUN_MODEL_CATALOG_URL;
  const policyUrl = 'https://catalog.example.test/malformed-policy.json';
  process.env.BLOCKRUN_MODEL_CATALOG_URL = policyUrl;
  auth.useWalletMode();
  catalog.clearModelCatalogCache();
  let policy = structuredClone(snapshot);
  let price = 1;
  globalThis.fetch = async url => Response.json(String(url) === policyUrl ? policy : {
    data: [{ id: 'test/policy-fallback', name: 'Policy fallback', categories: ['chat'], billing_mode: 'paid', pricing: { input: price, output: 2 } }],
  });
  try {
    const good = await catalog.refreshModelCatalog({ network: 'base', force: true });
    assert.equal(good.lastError, undefined);
    assert.equal(good.source, 'live');
    delete policy.picker_policy.views.default_chat.shortcuts;
    price = 3;
    const retained = await catalog.refreshModelCatalog({ force: true });
    assert.match(retained.lastError ?? '', /policy/i);
    assert.equal(retained.source, 'live');
    assert.equal(retained.version, good.version);
    assert.equal(retained.pricing['test/policy-fallback'].input, 3);
    assert.deepEqual(catalog.getModelCatalog().shortcuts, retained.shortcuts);
    assert.ok(retained.groups.some(group => group.models.some(model => model.id === 'test/policy-fallback')));
    policy = structuredClone(snapshot);
    const recovered = await catalog.refreshModelCatalog({ force: true });
    assert.equal(recovered.lastError, undefined);
  } finally {
    globalThis.fetch = originalFetch;
    if (originalPolicyUrl === undefined) delete process.env.BLOCKRUN_MODEL_CATALOG_URL;
    else process.env.BLOCKRUN_MODEL_CATALOG_URL = originalPolicyUrl;
    catalog.clearModelCatalogCache();
  }
});

test('platformFeePercent reads pricing first, then the row, and defaults to 0 (PF-8)', async () => {
  const { platformFeePercent, platformFeeFactor, tokenCostUsd } = await import('../dist/pricing.js');
  const paid = (extra = {}, pricing = {}) => ({ billing_mode: 'paid', pricing: { input: 1, output: 2, ...pricing }, ...extra });
  assert.equal(platformFeePercent(paid()), 0, 'absent on both: older gateways, enterprise');
  assert.equal(platformFeePercent(paid({}, { platform_fee_percent: 5 })), 5, 'nested (Solana shape)');
  assert.equal(platformFeePercent(paid({ platform_fee_percent: 5 })), 5, 'top-level fallback');
  assert.equal(platformFeePercent(paid({ platform_fee_percent: 9 }, { platform_fee_percent: 5 })), 5, 'nested preferred');
  assert.equal(platformFeePercent(paid({ platform_fee_percent: 0 }, { platform_fee_percent: 0 })), 0);
  for (const bad of [-1, Number.NaN, Infinity, '5', null]) {
    assert.equal(platformFeePercent(paid({}, { platform_fee_percent: bad })), 0, `malformed ${String(bad)}`);
    assert.equal(platformFeePercent(paid({ platform_fee_percent: 7 }, { platform_fee_percent: bad })), 7, 'malformed nested falls back');
  }
  // Free, flat and media rows are final prices: a stray fee field never applies.
  assert.equal(platformFeePercent({ billing_mode: 'free', platform_fee_percent: 5, pricing: { input: 0, output: 0, platform_fee_percent: 5 } }), 0);
  assert.equal(platformFeePercent({ billing_mode: 'flat', platform_fee_percent: 5, pricing: { flat: 0.001, platform_fee_percent: 5 } }), 0);
  assert.equal(platformFeePercent({ billing_mode: 'per_image', platform_fee_percent: 5, pricing: { per_image: 0.04, platform_fee_percent: 5 } }), 0);
  assert.equal(platformFeePercent(undefined), 0);
  assert.equal(platformFeeFactor({}), 1);
  assert.equal(platformFeeFactor({ platformFeePercent: 5 }), 1.05);
  assert.ok(Math.abs(tokenCostUsd({ input: 1, output: 2, platformFeePercent: 5 }, 1_000_000, 1_000_000) - 3.15) < 1e-12);
  assert.equal(tokenCostUsd({ input: 1, output: 2 }, 1_000_000, 1_000_000), 3);
});

test('estimateCost applies the live row fee to per-token chat only', async () => {
  const catalog = await import('../dist/model-catalog.js');
  const pricing = await import('../dist/pricing.js');
  const originalFetch = globalThis.fetch;
  const originalPolicyUrl = process.env.BLOCKRUN_MODEL_CATALOG_URL;
  const policyUrl = 'https://catalog.example.test/platform-fee.json';
  process.env.BLOCKRUN_MODEL_CATALOG_URL = policyUrl;
  auth.useWalletMode();
  catalog.clearModelCatalogCache();
  const chat = (id, billing_mode, p, extra = {}) => ({ id, name: id, categories: ['chat'], billing_mode, pricing: p, ...extra });
  let rows = [
    chat('test/fee-nested', 'paid', { input: 1, output: 2, platform_fee_percent: 5 }),
    chat('test/fee-top', 'paid', { input: 1, output: 2 }, { platform_fee_percent: 5 }),
    chat('test/fee-both', 'paid', { input: 1, output: 2, platform_fee_percent: 10 }, { platform_fee_percent: 5 }),
    chat('test/fee-absent', 'paid', { input: 1, output: 2 }),
    chat('test/fee-free', 'free', { input: 0, output: 0 }, { platform_fee_percent: 0 }),
    chat('test/fee-flat', 'flat', { flat: 0.002, platform_fee_percent: 5 }, { platform_fee_percent: 5 }),
    chat('anthropic/claude-opus-5', 'paid', { input: 5, output: 25, platform_fee_percent: 5 }),
  ];
  globalThis.fetch = async url => Response.json(String(url) === policyUrl ? snapshot : { data: rows });
  const close = (a, b) => assert.ok(Math.abs(a - b) < 1e-12, `${a} != ${b}`);
  try {
    const state = await catalog.refreshModelCatalog({ network: 'solana', force: true });
    assert.equal(state.source, 'live');
    close(pricing.estimateCost('test/fee-nested', 1_000_000, 1_000_000), 3.15);
    close(pricing.estimateCost('test/fee-top', 1_000_000, 1_000_000), 3.15);
    close(pricing.estimateCost('test/fee-both', 1_000_000, 1_000_000), 3.3);
    assert.equal(pricing.estimateCost('test/fee-absent', 1_000_000, 1_000_000), 3);
    assert.equal(pricing.estimateCost('test/fee-free', 1_000_000, 1_000_000), 0);
    assert.equal(pricing.estimateCost('test/fee-flat', 1_000_000, 1_000_000, 2), 0.004, 'flat is a final price');
    assert.equal(pricing.MODEL_PRICING['test/fee-nested'].input, 1, 'list rate is not rewritten');
    assert.equal(pricing.OPUS_PRICING.platformFeePercent, 5, 'Opus baseline carries its fee');
    // A later catalog without the field (older gateway) drops the fee again.
    rows = rows.map(r => ({ ...r, platform_fee_percent: undefined, pricing: { ...r.pricing, platform_fee_percent: undefined } }));
    await catalog.refreshModelCatalog({ force: true });
    assert.equal(pricing.estimateCost('test/fee-nested', 1_000_000, 1_000_000), 3);
    assert.equal(pricing.platformFeeFactor(pricing.OPUS_PRICING), 1);
  } finally {
    globalThis.fetch = originalFetch;
    if (originalPolicyUrl === undefined) delete process.env.BLOCKRUN_MODEL_CATALOG_URL;
    else process.env.BLOCKRUN_MODEL_CATALOG_URL = originalPolicyUrl;
    catalog.clearModelCatalogCache();
  }
});
