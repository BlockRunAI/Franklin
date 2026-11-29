/**
 * Unit tests for the model resolver used by the `/model` handler and the
 * start command shortcut path. Pure functions, no LLM calls, no fs.
 *
 * Built into dist/ui/ by `tsc`.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

const { resolveModel, resolveModelStrict } = await import('../dist/ui/model-picker.js');
const { buildTranscriptRows, getTranscriptWheelDelta, isSgrMouseInput, sliceTranscriptWindow } = await import('../dist/ui/transcript-window.js');
const { buildResumeTranscript } = await import('../dist/session/resume-transcript.js');

test('transcript viewport: keeps the latest rows visible and pages back through chat', () => {
  const rows = buildTranscriptRows([
    { key: 'user-1', text: 'question one', tokens: { input: 0, output: 0, calls: 0 }, cost: 0 },
    { key: 'assistant-1', text: 'answer one', tokens: { input: 12, output: 4, calls: 0 }, cost: 0.001, model: 'openai/gpt-6.2-sol' },
    { key: 'user-2', text: 'question two', tokens: { input: 0, output: 0, calls: 0 }, cost: 0 },
  ], 80);

  const latest = sliceTranscriptWindow(rows, 3, 0);
  assert.equal(latest.rows.at(-1).text, '❯ question two');
  assert.ok(latest.start > 0);

  const older = sliceTranscriptWindow(rows, 3, 3);
  assert.ok(older.end < rows.length);
  assert.notDeepEqual(older.rows.map(row => row.text), latest.rows.map(row => row.text));
});

test('transcript viewport: normalizes an existing user prompt marker', () => {
  const [row] = buildTranscriptRows([
    { key: 'user-0', text: '\u001b[33m❯ ❯ hello\u001b[0m', tokens: { input: 0, output: 0, calls: 0 }, cost: 0 },
  ], 80);
  assert.equal(row.text, '❯ hello');
});

test('transcript viewport: maps SGR mouse wheel events to chat scrolling', () => {
  assert.equal(getTranscriptWheelDelta('\x1b[<64;20;12M'), 3);
  assert.equal(getTranscriptWheelDelta('[<65;20;12M'), -3);
  assert.equal(getTranscriptWheelDelta('[<64;20;12M[<64;20;12M[<65;20;12M'), 3);
  assert.equal(getTranscriptWheelDelta('[<0;20;12M'), 0);
  assert.equal(getTranscriptWheelDelta('x'), null);
  assert.equal(isSgrMouseInput('[<64;20;12M[<65;20;12M'), true);
  assert.equal(isSgrMouseInput('x[<64;20;12M'), false);
});

test('transcript viewport: keeps fenced code rows styled across row rendering', () => {
  const rows = buildTranscriptRows([
    { key: 'assistant-1', text: '``` Python\nprint("hello")\n```', tokens: { input: 0, output: 0, calls: 0 }, cost: 0 },
  ], 80);
  assert.equal(rows[0].code, false);
  assert.equal(rows[1].code, true);
  assert.equal(rows[1].text, 'print("hello")');
  assert.equal(rows[2].code, false);
});

test('continue transcript: preserves every message, full text, and line breaks', () => {
  const longReply = `First paragraph.\n${'A'.repeat(220)}\nLast line.`;
  const history = Array.from({ length: 12 }, (_, index) => ({
    role: index % 2 === 0 ? 'user' : 'assistant',
    content: index === 1 ? longReply : `message ${index}`,
  }));
  const transcript = buildResumeTranscript(history);
  assert.equal(transcript.length, 12);
  assert.equal(transcript[1].text, longReply);
  assert.equal(transcript[11].text, 'message 11');
});

test('resolveModel: shortcut maps to canonical id', () => {
  assert.equal(resolveModel('sonnet'), 'anthropic/claude-sonnet-5.5');
  assert.equal(resolveModel('  SONNET  '), 'anthropic/claude-sonnet-5.5');
  assert.equal(resolveModel('free'), 'nvidia/nemotron-3-nano-omni-30b-a3b-reasoning');
  // Maverick left the gateway catalog 2026-07-14 — its aliases now follow the
  // retired-free-id pattern and resolve to the current free default.
  assert.equal(resolveModel('llama'), 'nvidia/nemotron-3-nano-omni-30b-a3b-reasoning');
  assert.equal(resolveModel('llama-4-maverick'), 'nvidia/nemotron-3-nano-omni-30b-a3b-reasoning');
  assert.equal(resolveModel('maverick'), 'nvidia/nemotron-3-nano-omni-30b-a3b-reasoning');
  assert.equal(resolveModel('nemotron'), 'nvidia/nemotron-3-nano-omni-30b-a3b-reasoning');
});

test('resolveModel: full provider/model id is passed through', () => {
  assert.equal(resolveModel('anthropic/claude-sonnet-4.6'), 'anthropic/claude-sonnet-4.6');
  assert.equal(resolveModel('openai/gpt-5.5'), 'openai/gpt-5.5');
  assert.equal(resolveModel('moonshot/kimi-k2.7'), 'moonshot/kimi-k2.7');
});

test('resolveModel: unknown bare alias is returned verbatim (caller decides)', () => {
  // The legacy soft resolver keeps the input so callers like the
  // gateway-error path can still print the bad id verbatim. The strict
  // resolver below is the one the `/model` handler uses to reject.
  assert.equal(resolveModel('foo'), 'foo');
  assert.equal(resolveModel('llama3'), 'llama3');
  assert.equal(resolveModel(''), '');
});

test('resolveModelStrict: shortcut maps to canonical id and flags viaShortcut', () => {
  const r = resolveModelStrict('llama');
  assert.equal(r.ok, true);
  if (r.ok) {
    assert.equal(r.id, 'nvidia/nemotron-3-nano-omni-30b-a3b-reasoning');
    assert.equal(r.viaShortcut, true);
  }
});

test('resolveModelStrict: full id is accepted but not flagged as shortcut', () => {
  const r = resolveModelStrict('anthropic/claude-sonnet-4.6');
  assert.equal(r.ok, true);
  if (r.ok) {
    assert.equal(r.id, 'anthropic/claude-sonnet-4.6');
    assert.equal(r.viaShortcut, false);
  }
});

test('resolveModelStrict: unknown bare alias is rejected with a helpful suggestion', () => {
  const r = resolveModelStrict('foo');
  assert.equal(r.ok, false);
  if (!r.ok) {
    assert.match(r.suggestion, /Unknown model alias: "foo"/);
    assert.match(r.suggestion, /anthropic\/claude-sonnet-5\.5/);
  }

  const r2 = resolveModelStrict('llama3');
  assert.equal(r2.ok, false);
  if (!r2.ok) {
    assert.match(r2.suggestion, /Unknown model alias: "llama3"/);
  }
});

test('resolveModelStrict: empty input is rejected', () => {
  const r = resolveModelStrict('');
  assert.equal(r.ok, false);
});

test('resolveModelStrict: case-insensitive shortcut lookup', () => {
  const r = resolveModelStrict('  FrEe  ');
  assert.equal(r.ok, true);
  if (r.ok) {
    assert.equal(r.id, 'nvidia/nemotron-3-nano-omni-30b-a3b-reasoning');
  }
});
