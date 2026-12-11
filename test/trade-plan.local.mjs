/**
 * Deterministic tests for the trade-plan approval flow: plan store, the
 * tool-guard gate (planless denial, coverage, budget drawdown, trust-mode
 * independence), the TradePlan tool's propose/approve semantics, the
 * approval broker, and the headless auto-policy. No network, no wallet.
 */

import './isolated-home.mjs';
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const TMP_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'franklin-tradeplan-test-'));
process.env.HOME = TMP_HOME;

const {
  createTradePlan, decideTradePlan, activeTradePlan, listTradePlans,
  checkTradePlanGate, recordTradeExecution, setTradePlanSessionId,
  validatePlannedTrades, formatTradePlanText, tradePlansDir, loadTradePlan, saveTradePlan,
} = await import('../dist/trading/trade-plan.js');
const { createTradePlanCapability } = await import('../dist/tools/trade-plan.js');
const { setSchedulerSessionId } = await import('../dist/scheduler/store.js');
const { ApprovalBroker } = await import('../dist/agent/approvals.js');
const { createHeadlessApprovalFn } = await import('../dist/commands/start.js');
const { resetLiveSpend, recordUsage } = await import('../dist/stats/tracker.js');
const { jupiterSwapCapability } = await import('../dist/tools/jupiter.js');
const { base0xQuoteCapability, base0xSwapCapability } = await import('../dist/tools/zerox-base.js');
const { base0xGaslessSwapCapability } = await import('../dist/tools/zerox-gasless.js');

after(() => {
  fs.rmSync(TMP_HOME, { recursive: true, force: true });
});

function clearPlans() {
  fs.rmSync(tradePlansDir(), { recursive: true, force: true });
}

const SESSION = 'tp-test-session';
setTradePlanSessionId(SESSION);
setSchedulerSessionId(SESSION);

const swapInvocation = (over = {}) => ({
  type: 'tool_use', id: 'inv1', name: 'JupiterSwap',
  input: { input_mint: 'USDC', output_mint: 'SOL', amount: 2, ...over },
});

const SOL_TRADE = { venue: 'jupiter', action: 'buy', asset: 'SOL', amountUsd: 2 };

test('Jupiter live execution fails closed before wallet or network access', async () => {
  const original = globalThis.fetch;
  let called = false;
  globalThis.fetch = async () => {
    called = true;
    throw new Error('network must not be reached');
  };
  try {
    const result = await jupiterSwapCapability.execute(
      { input_mint: 'USDC', output_mint: 'SOL', amount: 2, auto_approve: true },
      { workingDir: process.cwd(), abortSignal: new AbortController().signal },
    );
    assert.equal(result.isError, true);
    assert.match(result.output, /temporarily disabled|will not sign/i);
    assert.equal(called, false);
  } finally {
    globalThis.fetch = original;
  }
});

test('0x live execution fails closed before wallet or network access while quotes remain available', async () => {
  const original = globalThis.fetch;
  let called = false;
  globalThis.fetch = async () => {
    called = true;
    throw new Error('network must not be reached');
  };
  try {
    const scope = { workingDir: process.cwd(), abortSignal: new AbortController().signal };
    for (const capability of [base0xSwapCapability, base0xGaslessSwapCapability]) {
      const result = await capability.execute(
        { sell_token: 'USDC', buy_token: 'WETH', sell_amount: 2, auto_approve: true },
        scope,
      );
      assert.equal(result.isError, true);
      assert.match(result.output, /temporarily disabled|will not sign/i);
    }
    assert.match(base0xQuoteCapability.spec.description, /read-only/i);
    assert.equal(called, false);
  } finally {
    globalThis.fetch = original;
  }
});

// ─── Validation ────────────────────────────────────────────────────────────

test('validatePlannedTrades rejects malformed trades', () => {
  assert.ok('error' in validatePlannedTrades([]));
  assert.ok('error' in validatePlannedTrades([{ venue: 'nyse', action: 'buy', asset: 'X', amountUsd: 1 }]));
  assert.ok('error' in validatePlannedTrades([{ venue: 'jupiter', action: 'buy', asset: 'X', amountUsd: -5 }]));
  const ok = validatePlannedTrades([SOL_TRADE]);
  assert.ok('trades' in ok);
  assert.equal(ok.trades[0].asset, 'SOL');
});

// ─── Gate ──────────────────────────────────────────────────────────────────

test('gate: planless trade is denied with propose instruction, and audited', () => {
  clearPlans();
  const result = checkTradePlanGate(swapInvocation());
  assert.ok(result?.isError);
  assert.match(result.output, /TradePlan/);
  assert.match(result.output, /propose/);

  const audit = fs.readFileSync(path.join(TMP_HOME, '.blockrun', 'approvals.jsonl'), 'utf-8').trim().split('\n');
  const last = JSON.parse(audit[audit.length - 1]);
  assert.equal(last.kind, 'trade-plan');
  assert.equal(last.reason, 'no approved trade plan');
});

test('gate: non-trade tools and research actions pass without a plan', () => {
  clearPlans();
  assert.equal(checkTradePlanGate({ type: 'tool_use', id: 'i', name: 'Read', input: {} }), null);
  assert.equal(checkTradePlanGate({ type: 'tool_use', id: 'i', name: 'PredictionMarket', input: {} }), null);
  // PolymarketBet research + dry-run previews stay free.
  assert.equal(checkTradePlanGate({ type: 'tool_use', id: 'i', name: 'PolymarketBet', input: { action: 'positions' } }), null);
  assert.equal(checkTradePlanGate({ type: 'tool_use', id: 'i', name: 'PolymarketBet', input: { action: 'buy', amount_usd: 5 } }), null, 'no confirm = dry-run preview');
  // Order placement is gated.
  const gated = checkTradePlanGate({ type: 'tool_use', id: 'i', name: 'PolymarketBet', input: { action: 'buy', amount_usd: 5, confirm: true } });
  assert.ok(gated?.isError);
});

test('gate: approved covering plan passes, flags auto_approve, draws down, then consumes', () => {
  clearPlans();
  const plan = createTradePlan({ sessionId: SESSION, trades: [{ ...SOL_TRADE, amountUsd: 4 }], rationale: 'test' });
  assert.equal(activeTradePlan(SESSION), null, 'pending plan is not active');
  decideTradePlan(plan, 'approved', 'user:test');
  assert.ok(activeTradePlan(SESSION), 'approved plan is active');

  const inv = swapInvocation();
  assert.equal(checkTradePlanGate(inv), null, 'covered trade passes');
  assert.equal(inv.input.auto_approve, true, 'per-swap confirm skipped under an approved plan');

  recordTradeExecution(inv, { output: 'ok' });
  const after1 = activeTradePlan(SESSION);
  assert.ok(after1);
  assert.equal(after1.consumedUsd, 2);

  // Second $2 execution exhausts the $4 budget → plan consumed.
  const inv2 = swapInvocation();
  assert.equal(checkTradePlanGate(inv2), null);
  recordTradeExecution(inv2, { output: 'ok' });
  assert.equal(activeTradePlan(SESSION), null, 'consumed plan no longer active');
  const stored = listTradePlans().find(p => p.id === plan.id);
  assert.equal(stored.status, 'consumed');
});

test('gate: a result for a call the gate never covered debits nothing', () => {
  clearPlans();
  const plan = createTradePlan({ sessionId: SESSION, trades: [{ ...SOL_TRADE, amountUsd: 4 }], rationale: 'test' });
  decideTradePlan(plan, 'approved', 'user:test');
  recordTradeExecution(swapInvocation(), { output: 'boom', isError: true });
  assert.equal(activeTradePlan(SESSION).consumedUsd, 0);
});

test('gate: budget overflow and asset mismatch deny', () => {
  clearPlans();
  const plan = createTradePlan({ sessionId: SESSION, trades: [{ ...SOL_TRADE, amountUsd: 1 }], rationale: 'test' });
  decideTradePlan(plan, 'approved', 'user:test');

  const over = checkTradePlanGate(swapInvocation({ amount: 5 }));
  assert.ok(over?.isError);
  assert.match(over.output, /budget left/);

  const wrongAsset = checkTradePlanGate(swapInvocation({ output_mint: 'BONK', amount: 0.5 }));
  assert.ok(wrongAsset?.isError, 'plan covers SOL, not BONK');
  assert.match(wrongAsset.output, /does not include/);
});

test('gate: expired plan is not active', () => {
  clearPlans();
  const plan = createTradePlan({ sessionId: SESSION, trades: [SOL_TRADE], rationale: 'test', ttlMs: -1000 });
  decideTradePlan(plan, 'approved', 'user:test');
  assert.equal(activeTradePlan(SESSION), null);
  assert.ok(checkTradePlanGate(swapInvocation())?.isError);
});

// ─── TradePlan tool ────────────────────────────────────────────────────────

const scope = (onApproval) => ({
  workingDir: '/tmp', abortSignal: new AbortController().signal, onApproval,
});

test('tool: propose without an approval surface fails closed', async () => {
  clearPlans();
  const tool = createTradePlanCapability();
  const result = await tool.execute(
    { action: 'propose', trades: [SOL_TRADE], rationale: 'buy the dip' },
    scope(undefined)
  );
  assert.ok(result.isError);
  assert.match(result.output, /REJECTED/);
  assert.match(result.output, /--approve-trades/);
  assert.equal(activeTradePlan(SESSION), null);
});

test('tool: propose → approve activates the plan', async () => {
  clearPlans();
  const tool = createTradePlanCapability();
  let seenRequest;
  const result = await tool.execute(
    { action: 'propose', trades: [SOL_TRADE], rationale: 'momentum entry' },
    scope(async (req) => { seenRequest = req; return { choice: 'approve' }; })
  );
  assert.ok(!result.isError, result.output);
  assert.match(result.output, /APPROVED/);
  assert.equal(seenRequest.kind, 'trade-plan');
  assert.match(seenRequest.description, /TRADE PLAN/);
  assert.match(seenRequest.description, /momentum entry/);
  assert.ok(activeTradePlan(SESSION));
});

test('tool: binds to the scope session id, not the process-global slot (concurrent agents)', async () => {
  // Simulate franklin serve hosting two concurrent agents: the module-global
  // slot points at the last-started session (B), but agent A's tool call
  // carries its own id via the execution scope. The plan must bind to A.
  clearPlans();
  setTradePlanSessionId('session-B');
  setSchedulerSessionId('session-B');
  try {
    const tool = createTradePlanCapability();
    const scopeA = { workingDir: '/tmp', abortSignal: new AbortController().signal, sessionId: 'session-A', onApproval: async () => ({ choice: 'approve' }) };
    const result = await tool.execute({ action: 'propose', trades: [SOL_TRADE], rationale: 'A trades' }, scopeA);
    assert.ok(!result.isError, result.output);

    assert.ok(activeTradePlan('session-A'), 'plan must bind to the scope session A');
    assert.equal(activeTradePlan('session-B'), null, 'nothing should land under the process-global session B');

    // The gate for A now finds the plan; B still sees nothing (would be denied).
    assert.equal(checkTradePlanGate(swapInvocation(), 'session-A'), null, 'A gate passes on its own approved plan');
    assert.ok(checkTradePlanGate(swapInvocation(), 'session-B')?.isError, 'B gate denies — no plan under B');
  } finally {
    setTradePlanSessionId(SESSION);
    setSchedulerSessionId(SESSION);
  }
});

test('tool: request changes rejects with feedback for revision', async () => {
  clearPlans();
  const tool = createTradePlanCapability();
  const result = await tool.execute(
    { action: 'propose', trades: [SOL_TRADE], rationale: 'r' },
    scope(async () => ({ choice: 'request changes', message: 'cut size to $1' }))
  );
  assert.ok(result.isError);
  assert.match(result.output, /cut size to \$1/);
  assert.equal(activeTradePlan(SESSION), null);
});

test('tool: deny and status/cancel lifecycle', async () => {
  clearPlans();
  const tool = createTradePlanCapability();
  const denied = await tool.execute(
    { action: 'propose', trades: [SOL_TRADE], rationale: 'r' },
    scope(async () => ({ choice: 'deny' }))
  );
  assert.ok(denied.isError);
  assert.match(denied.output, /DENIED/);

  const status = await tool.execute({ action: 'status' }, scope());
  assert.match(status.output, /No ACTIVE plan/);

  const plan = createTradePlan({ sessionId: SESSION, trades: [SOL_TRADE], rationale: 'r' });
  decideTradePlan(plan, 'approved', 'user:test');
  const cancel = await tool.execute({ action: 'cancel', plan_id: plan.id }, scope());
  assert.match(cancel.output, /cancelled/);
  assert.equal(activeTradePlan(SESSION), null);
});

// ─── ApprovalBroker ────────────────────────────────────────────────────────

test('broker: request parks until respond; pending lists it; unknown id refused', async () => {
  const broker = new ApprovalBroker();
  const promise = broker.request({
    sessionId: 's', kind: 'trade-plan', title: 't', description: 'd', options: ['approve', 'deny'],
  });
  assert.equal(broker.pending().length, 1);
  const requestId = broker.pending()[0].requestId;
  assert.equal(broker.respond('nope', { choice: 'approve' }), false);
  assert.equal(broker.respond(requestId, { choice: 'approve', message: 'go' }), true);
  const decision = await promise;
  assert.deepEqual(decision, { choice: 'approve', message: 'go' });
  assert.equal(broker.pending().length, 0);
});

test('broker: timeout resolves as timeout; cancelAll denies the rest', async () => {
  const broker = new ApprovalBroker();
  // The broker's timeout timer is deliberately unref'd (must not pin the
  // process in production) — hold the test's event loop open ourselves.
  const keepAlive = setInterval(() => {}, 10);
  try {
    const timedOut = broker.request({
      sessionId: 's', kind: 'trade-plan', title: 't', description: 'd', options: ['approve'], timeoutMs: 20,
    });
    assert.equal((await timedOut).choice, 'timeout');
  } finally {
    clearInterval(keepAlive);
  }

  const hanging = broker.request({
    sessionId: 's', kind: 'ask-user', title: 't', description: 'd', options: ['ok'],
  });
  broker.cancelAll('teardown');
  const cancelled = await hanging;
  assert.equal(cancelled.choice, 'deny');
  assert.equal(cancelled.message, 'teardown');
});

// ─── Headless auto-policy ──────────────────────────────────────────────────

test('headless policy: flag and max-spend matrix', async () => {
  resetLiveSpend();
  const plan = { totalSpendUsd: 2 };
  const req = { sessionId: 's', kind: 'trade-plan', title: 't', description: 'd', options: [], payload: plan };

  const noFlag = createHeadlessApprovalFn(false, 100);
  assert.equal((await noFlag(req)).choice, 'deny');

  const flagTightCap = createHeadlessApprovalFn(true, 1);
  assert.equal((await flagTightCap(req)).choice, 'deny', '$2 plan exceeds $1 cap');

  const flagRoomyCap = createHeadlessApprovalFn(true, 5);
  assert.equal((await flagRoomyCap(req)).choice, 'approve');

  // Spend eats the envelope: $4 already spent of $5 leaves $1 < $2 plan.
  recordUsage('local/testmodel', 0, 0, 4, 0);
  assert.equal((await flagRoomyCap(req)).choice, 'deny', 'remaining envelope too small');
  resetLiveSpend();

  const nonTrade = { ...req, kind: 'ask-user' };
  assert.equal((await createHeadlessApprovalFn(true, 100)(nonTrade)).choice, 'deny', 'non-trade approvals fail closed headless');
});

function approveTrades(trades) {
  const plan = createTradePlan({ sessionId: SESSION, trades, rationale: 'test coverage' });
  return decideTradePlan(plan, 'approved', 'user:test');
}

const betInvocation = (input = {}) => ({
  type: 'tool_use', id: 'bet', name: 'PolymarketBet',
  input: { action: 'buy', condition_id: 'market-1', outcome: 'Yes', amount_usd: 2, confirm: true, ...input },
});

test('gate: only execution asset fields match, using existing token aliases', () => {
  clearPlans();
  // Each covered pass reserves its amount, so size the line for both passes.
  approveTrades([{ ...SOL_TRADE, amountUsd: 4 }]);
  assert.ok(checkTradePlanGate(swapInvocation({ output_mint: 'BONK', memo: 'SOL' }))?.isError);
  assert.ok(checkTradePlanGate(swapInvocation({ output_mint: 'some-SOL-token' }))?.isError);
  assert.ok(checkTradePlanGate(swapInvocation({ input_mint: 'SOL', output_mint: 'BONK' }))?.isError);
  assert.equal(checkTradePlanGate(swapInvocation({ output_mint: 'So11111111111111111111111111111111111111112' })), null);
  assert.equal(checkTradePlanGate(swapInvocation({ output_mint: 'sol' })), null);

  for (const name of ['Base0xSwap', 'Base0xGaslessSwap']) {
    clearPlans();
    approveTrades([{ venue: 'zerox', action: 'buy', asset: 'WETH', amountUsd: 2 }]);
    const inv = { type: 'tool_use', id: name, name, input: { sell_token: 'USDC', buy_token: 'AERO', sell_amount: 2, memo: 'WETH' } };
    assert.ok(checkTradePlanGate(inv)?.isError);
    inv.input.buy_token = '0x4200000000000000000000000000000000000006';
    assert.equal(checkTradePlanGate(inv), null);
  }
});

test('gate: Polymarket action, direction, and token precedence bind coverage', () => {
  clearPlans();
  approveTrades([{ venue: 'polymarket', action: 'bet', asset: 'market-1', direction: 'yes', amountUsd: 2 }]);
  assert.equal(checkTradePlanGate(betInvocation()), null);
  assert.ok(checkTradePlanGate(betInvocation({ action: 'sell', price: 0.5, size: 4 }))?.isError);
  assert.ok(checkTradePlanGate(betInvocation({ outcome: 'No' }))?.isError);
  assert.ok(checkTradePlanGate(betInvocation({ condition_id: 'market-2', memo: 'market-1' }))?.isError);
  assert.ok(checkTradePlanGate(betInvocation({ token_id: 'other-token' }))?.isError);
  clearPlans();
  approveTrades([{ venue: 'polymarket', action: 'buy', asset: '12345', amountUsd: 2 }]);
  assert.equal(checkTradePlanGate(betInvocation({ token_id: '12345' })), null);
  assert.ok(checkTradePlanGate(betInvocation({ token_id: '123456' }))?.isError);
  // An outcome label exists in every market, so it can never authorize one.
  clearPlans();
  approveTrades([{ venue: 'polymarket', action: 'buy', asset: 'Yes', amountUsd: 2 }]);
  assert.ok(checkTradePlanGate(betInvocation({ condition_id: 'market-9', outcome: 'Yes' }))?.isError);
});

test('gate: per-line cap and exact micro-dollar totals prevent repeated consumption', () => {
  clearPlans();
  const plan = approveTrades([SOL_TRADE, { ...SOL_TRADE, asset: 'BONK', amountUsd: 10 }]);
  assert.ok(checkTradePlanGate(swapInvocation({ amount: 2.001 }))?.isError, 'total budget cannot subsidize this line');
  const first = swapInvocation();
  assert.equal(checkTradePlanGate(first), null);
  recordTradeExecution(first, { output: 'ok' });
  recordTradeExecution(first, { output: 'duplicate callback' });
  assert.equal(loadTradePlan(plan.id).consumedUsd, 2, 'an invocation is debited only once');
  assert.ok(checkTradePlanGate(swapInvocation({ amount: 0.01 }))?.isError, 'fully consumed line stays unavailable');
  assert.equal(checkTradePlanGate(swapInvocation({ output_mint: 'BONK', amount: 1 })), null);

  clearPlans();
  const small = approveTrades([{ ...SOL_TRADE, amountUsd: 0.3 }]);
  for (const amount of [0.1, 0.2]) {
    const inv = swapInvocation({ amount });
    assert.equal(checkTradePlanGate(inv), null);
    recordTradeExecution(inv, { output: 'ok' });
  }
  assert.equal(loadTradePlan(small.id).consumedUsd, 0.3);
  assert.equal(loadTradePlan(small.id).status, 'consumed');
});

test('gate: drawdown stays with authorizing plan after a new approval, cancellation, or expiry', () => {
  for (const change of ['newer', 'expired', 'cancelled']) {
    clearPlans();
    const first = approveTrades([{ ...SOL_TRADE, amountUsd: 4 }]);
    const inv = swapInvocation();
    assert.equal(checkTradePlanGate(inv), null);
    assert.deepEqual(Object.keys(inv).sort(), ['id', 'input', 'name', 'type']);
    assert.deepEqual(Object.keys(inv.input).sort(), ['amount', 'auto_approve', 'input_mint', 'output_mint']);
    let newer;
    if (change === 'newer') {
      newer = approveTrades([{ ...SOL_TRADE, amountUsd: 8 }]);
      saveTradePlan({ ...newer, createdAt: first.createdAt + 1 });
      assert.equal(activeTradePlan().id, newer.id);
    } else if (change === 'expired') {
      saveTradePlan({ ...loadTradePlan(first.id), expiresAt: Date.now() - 1 });
    } else {
      decideTradePlan(first, 'cancelled', 'user:test');
    }
    inv.input.amount = 99; // completion must use the amount that passed the gate
    recordTradeExecution(inv, { output: 'ok' });
    assert.equal(loadTradePlan(first.id).consumedUsd, 2);
    assert.deepEqual(loadTradePlan(first.id).consumedLineUsd, [2]);
    if (newer) assert.equal(loadTradePlan(newer.id).consumedUsd, 0);
    if (change === 'cancelled') assert.equal(loadTradePlan(first.id).status, 'cancelled');
  }
});

test('gate: an error keeps the reservation unless the tool proves nothing was submitted', () => {
  clearPlans();
  const plan = approveTrades([{ ...SOL_TRADE, amountUsd: 4 }]);
  // Accepted-but-unacknowledged: an error without notSubmitted may be a live
  // order, so its line stays spent and a retry cannot place it again.
  const lost = swapInvocation();
  assert.equal(checkTradePlanGate(lost), null);
  recordTradeExecution(lost, { output: 'response lost', isError: true });
  recordTradeExecution(lost, { output: 'late duplicate' });
  recordTradeExecution(swapInvocation(), { output: 'ungated' });
  assert.equal(loadTradePlan(plan.id).consumedUsd, 2);

  const rejected = swapInvocation();
  assert.equal(checkTradePlanGate(rejected), null);
  assert.equal(loadTradePlan(plan.id).status, 'consumed', 'reserved before the tool runs');
  recordTradeExecution(rejected, { output: 'definite rejection', isError: true, notSubmitted: true });
  assert.equal(loadTradePlan(plan.id).consumedUsd, 2);
  assert.equal(loadTradePlan(plan.id).status, 'approved', 'a release reopens a plan its reservation closed');
  assert.ok(checkTradePlanGate(swapInvocation({ input_mint: 'BONK' }))?.isError);
});

test('gate: reservation happens at the gate, so a second call cannot reuse an in-flight line', () => {
  clearPlans();
  const plan = approveTrades([SOL_TRADE]);
  const first = swapInvocation();
  assert.equal(checkTradePlanGate(first), null);
  assert.equal(loadTradePlan(plan.id).consumedUsd, 2);
  assert.ok(checkTradePlanGate(swapInvocation())?.isError, 'the same line is not available while the first call runs');
  // Re-checking the same invocation must not stack a second reservation.
  saveTradePlan({ ...loadTradePlan(plan.id), trades: [{ ...SOL_TRADE, amountUsd: 4 }], totalSpendUsd: 4, status: 'approved' });
  assert.equal(checkTradePlanGate(first), null);
  assert.equal(loadTradePlan(plan.id).consumedUsd, 2);
});

test('gate: a denial before execution returns the reservation via cancelInvocation', async () => {
  const { SessionToolGuard } = await import('../dist/agent/tool-guard.js');
  clearPlans();
  const plan = approveTrades([SOL_TRADE]);
  const guard = new SessionToolGuard(SESSION);
  const inv = swapInvocation({ amount: 2 });
  inv.id = 'denied-by-permission';
  assert.equal(await guard.beforeExecute(inv, { workingDir: TMP_HOME, abortSignal: new AbortController().signal }), null);
  assert.equal(loadTradePlan(plan.id).consumedUsd, 2);
  guard.cancelInvocation(inv.id);
  assert.equal(loadTradePlan(plan.id).consumedUsd, 0);
  assert.equal(loadTradePlan(plan.id).status, 'approved');
});

test('gate: legacy plans without per-line accounting cannot regain a consumed line', () => {
  clearPlans();
  const plan = approveTrades([SOL_TRADE, { ...SOL_TRADE, asset: 'BONK' }]);
  const legacy = { ...loadTradePlan(plan.id), consumedUsd: 2 };
  delete legacy.consumedLineUsd;
  saveTradePlan(legacy);
  const result = checkTradePlanGate(swapInvocation());
  assert.ok(result?.isError);
  assert.match(result.output, /predates per-line/);
});

test('gate: deciding with a stale plan object never resets stored consumption', () => {
  clearPlans();
  const stale = approveTrades([{ ...SOL_TRADE, amountUsd: 4 }]);
  const inv = swapInvocation();
  assert.equal(checkTradePlanGate(inv), null);
  recordTradeExecution(inv, { output: 'ok' });
  decideTradePlan(stale, 'cancelled', 'user:test');
  const stored = loadTradePlan(stale.id);
  assert.equal(stored.status, 'cancelled');
  assert.equal(stored.consumedUsd, 2);
  assert.deepEqual(stored.consumedLineUsd, [2]);
});

test('gate: the matched line is debited and exhausted independently of other lines', () => {
  clearPlans();
  const plan = approveTrades([SOL_TRADE, { ...SOL_TRADE, asset: 'BONK', amountUsd: 3 }]);
  const inv = swapInvocation({ output_mint: 'BONK', amount: 3 });
  assert.equal(checkTradePlanGate(inv), null);
  recordTradeExecution(inv, { output: 'ok' });
  assert.deepEqual(loadTradePlan(plan.id).consumedLineUsd, [0, 3]);
  assert.ok(checkTradePlanGate(swapInvocation({ output_mint: 'BONK', amount: 0.000001 }))?.isError);
  assert.equal(checkTradePlanGate(swapInvocation()), null);
});

test('gate: limit-order economics cannot be hidden by an unused amount_usd', () => {
  clearPlans();
  approveTrades([{ venue: 'polymarket', action: 'buy', asset: 'market-1', amountUsd: 2 }]);
  assert.ok(checkTradePlanGate(betInvocation({ price: 0.5, size: 6, amount_usd: 0.01 }))?.isError);
  assert.equal(checkTradePlanGate(betInvocation({ price: 0.5, size: 4, amount_usd: 100 })), null);
});

test('gate: sell direction and conservative share value stay within the line', () => {
  clearPlans();
  approveTrades([{ venue: 'polymarket', action: 'sell', asset: 'market-1', direction: 'yes', amountUsd: 2 }]);
  assert.ok(checkTradePlanGate(betInvocation({ price: 0.5, size: 2 }))?.isError, 'buy does not match sell');
  assert.equal(checkTradePlanGate(betInvocation({ action: 'sell', size: 2 })), null);
  assert.ok(checkTradePlanGate(betInvocation({ action: 'sell', price: 0.01, size: 3 }))?.isError, 'sell limit is a minimum, not an upper bound');
});

// ─── Ambiguous payment outcomes (system prompt) ────────────────────────────

test('system prompt treats a lost post-send response as unknown and forbids a fresh payment', async () => {
  const { assembleInstructions } = await import('../dist/agent/context.js');
  const prompt = assembleInstructions(TMP_HOME).join('\n');
  const start = prompt.indexOf('## Ambiguous payment outcomes');
  assert.ok(start > 0, 'the rule ships in the always-on prompt');
  const rule = prompt.slice(start, prompt.indexOf('\n#', start + 3));
  assert.match(rule, /502/);
  assert.match(rule, /UNKNOWN, not failed/);
  assert.match(rule, /Bash script/, 'covers payments sent outside built-in tools');
  assert.match(rule, /SAME signed transaction/);
  assert.match(rule, /every attempt and every settlement/);
});
