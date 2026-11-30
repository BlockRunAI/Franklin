/**
 * Transcript viewport + resume transcript (interactive Ink UI).
 * Pure functions only — no terminal, no network.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { stripVTControlCharacters as plain } from 'node:util';

// Styling is part of what these tests check; chalk disables color when
// stdout is not a TTY, so force it before the modules under test load.
process.env.FORCE_COLOR = '1';

const {
  buildTranscriptRows,
  displayWidth,
  getTranscriptWheelDelta,
  isSgrMouseInput,
  sliceTranscriptWindow,
  stripSgrMouse,
  truncateToWidth,
  windowDialogBody,
  wrapForTerminal,
} = await import('../dist/ui/transcript-window.js');
const { buildResumeTranscript } = await import('../dist/session/resume-transcript.js');

const noTokens = { input: 0, output: 0, calls: 0 };
const texts = (rows) => rows.map(row => plain(row.text));

test('transcript viewport: keeps the latest rows visible and pages back through chat', () => {
  const rows = buildTranscriptRows([
    { key: 'user-1', text: 'question one', tokens: noTokens, cost: 0 },
    { key: 'assistant-1', text: 'answer one', tokens: { input: 12, output: 4, calls: 0 }, cost: 0.001, model: 'openai/gpt-6.2-sol' },
    { key: 'user-2', text: 'question two', tokens: noTokens, cost: 0 },
  ], 80);

  const latest = sliceTranscriptWindow(rows, 3, 0);
  assert.equal(plain(latest.rows.at(-1).text), '❯ question two');
  assert.ok(latest.start > 0);

  const older = sliceTranscriptWindow(rows, 3, 3);
  assert.ok(older.end < rows.length);
  assert.notDeepEqual(texts(older.rows), texts(latest.rows));
});

test('transcript viewport: normalizes an existing user prompt marker', () => {
  const rows = buildTranscriptRows([
    { key: 'user-0', text: '\u001b[33m❯ ❯ hello\u001b[0m', tokens: noTokens, cost: 0 },
  ], 80);
  assert.deepEqual(texts(rows), ['', '❯ hello']);
});

test('transcript viewport: row keys are unique across messages', () => {
  const rows = buildTranscriptRows([
    { key: 'user-1', text: 'a\nb', tokens: noTokens, cost: 0 },
    { key: 'resume-2', text: 'c\nd', tokens: noTokens, cost: 0 },
  ], 80);
  assert.equal(new Set(rows.map(r => r.key)).size, rows.length);
});

test('transcript viewport: CJK text wraps by display width and loses nothing', () => {
  const msg = '比特币今天突破了新高，以太坊跟随上涨。我建议把仓位控制在百分之二十以内，并设置止损在九万美元附近，等待回调确认后再加仓。';
  const width = 80;
  const rows = buildTranscriptRows([{ key: 'assistant-1', text: msg, tokens: noTokens, cost: 0 }], width);
  assert.ok(rows.length >= 2, 'a 120-column line must wrap on an 80-column terminal');
  for (const row of rows) {
    assert.ok(displayWidth(row.text) <= width - 2, `row wider than viewport: ${displayWidth(row.text)}`);
  }
  assert.equal(texts(rows).map(t => t.trim()).join(''), msg);
});

test('transcript viewport: markdown styling survives a wrap point', () => {
  const words = Array.from({ length: 30 }, (_, i) => `word${i}`).join(' ');
  const rows = buildTranscriptRows([{ key: 'assistant-1', text: `**${words}**`, tokens: noTokens, cost: 0 }], 60);
  assert.ok(rows.length >= 2);
  for (const row of rows) assert.match(row.text, /\u001b\[1m/, 'each wrapped row re-opens bold');
  assert.ok(!texts(rows).join(' ').includes('**'), 'markdown markers are rendered, not shown');
});

test('transcript viewport: fenced code renders through the markdown renderer', () => {
  const rows = buildTranscriptRows([
    { key: 'assistant-1', text: '```python\nprint("hello")\n```', tokens: noTokens, cost: 0 },
  ], 80);
  assert.deepEqual(texts(rows), ['  ``` Python', '  print("hello")', '  ```']);
  assert.match(rows[1].text, /\u001b\[36m/, 'code lines are cyan');
});

test('transcript viewport: assistant meta keeps tier, savings and context usage', () => {
  const rows = buildTranscriptRows([{
    key: 'a-1', text: 'done', tokens: { input: 1200, output: 340, calls: 0 }, cost: 0.0123,
    model: 'anthropic/claude-sonnet-5.5', tier: 'auto', savings: 0.42, ctxPct: 63, thinkMs: 2100, thinkChars: 400,
  }], 100);
  const all = texts(rows).join('\n');
  assert.match(all, /─{20,}/, 'turn separator');
  assert.match(all, /✻ Thought for 2\.1s · ~100 tokens/);
  assert.match(all, /\[auto\]/);
  assert.match(all, /\$0\.0123/);
  assert.match(all, /saved 42%/);
  assert.match(all, /ctx 63%/);
});

test('transcript viewport: tool results show colored diffs, not markdown bullets', () => {
  const [small] = [buildTranscriptRows([{
    key: 'tool-1', text: '', tool: { name: 'Edit', preview: 'a.ts', error: false, elapsed: 1500, diff: { oldLines: ['old'], newLines: ['new'] } },
  }], 80)];
  assert.deepEqual(texts(small), ['  ✓ Edit(a.ts) 1.5s', '    ⎿  - old', '    ⎿  + new']);
  assert.match(small[1].text, /\u001b\[31m/, 'removed line red');
  assert.match(small[2].text, /\u001b\[32m/, 'added line green');

  const big = buildTranscriptRows([{
    key: 'tool-2', text: '', tool: { name: 'Edit', error: false, elapsed: 20, diff: { oldLines: Array(9).fill('x'), newLines: Array(12).fill('y') } },
  }], 80);
  assert.deepEqual(texts(big), ['  ✓ Edit 20ms', '    ⎿  9 lines → 12 lines']);

  const failed = buildTranscriptRows([{
    key: 'tool-3', text: '', tool: { name: 'Bash', error: true, elapsed: 5, errorLines: ['e1', 'e2', 'e3', 'e4'] },
  }], 80);
  assert.deepEqual(texts(failed), ['  ✗ Bash 5ms', '    ⎿  e1', '    ⎿  e2', '    ⎿  e3']);
});

test('transcript viewport: rows are re-rendered when the width changes', () => {
  const message = { key: 'assistant-1', text: 'x '.repeat(60).trim(), tokens: noTokens, cost: 0 };
  const wide = buildTranscriptRows([message], 200);
  const narrow = buildTranscriptRows([message], 40);
  assert.equal(wide.length, 1);
  assert.ok(narrow.length > 1);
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

test('transcript viewport: strips mouse reports that leaked into a text field', () => {
  assert.equal(stripSgrMouse('approve[<64;20;12M[<65;3;4m'), 'approve');
  assert.equal(stripSgrMouse('\x1b[<64;1;1Myes'), 'yes');
  assert.equal(stripSgrMouse('plain [<b> text'), 'plain [<b> text');
});

test('wrapForTerminal / truncateToWidth: measure display columns', () => {
  for (const row of wrapForTerminal('中文'.repeat(30), 21)) assert.ok(displayWidth(row) <= 21);
  const cut = truncateToWidth('价格'.repeat(20), 11);
  assert.ok(displayWidth(cut) <= 11);
  assert.ok(cut.endsWith('…'));
  assert.equal(truncateToWidth('short', 10), 'short');
});

test('dialog body window: long plans scroll instead of pushing the decision row away', () => {
  const lines = Array.from({ length: 30 }, (_, i) => `plan line ${i}`);
  const top = windowDialogBody(lines, 10, 0);
  assert.deepEqual(top.visible, lines.slice(0, 10));
  assert.equal(top.hiddenAbove, 0);
  assert.equal(top.hiddenBelow, 20);
  assert.equal(top.maxOffset, 20);

  const bottom = windowDialogBody(lines, 10, 999);
  assert.deepEqual(bottom.visible, lines.slice(20));
  assert.equal(bottom.hiddenBelow, 0);
  assert.equal(bottom.hiddenAbove, 20);

  const fits = windowDialogBody(lines.slice(0, 4), 10, 5);
  assert.deepEqual(fits.visible, lines.slice(0, 4));
  assert.equal(fits.maxOffset, 0);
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

test('continue transcript: skips tool-only turns and keeps text parts', () => {
  const transcript = buildResumeTranscript([
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'ok' }] },
    { role: 'assistant', content: [{ type: 'text', text: 'one' }, { type: 'tool_use', id: 't2', name: 'Bash', input: {} }, { type: 'text', text: 'two' }] },
  ]);
  assert.deepEqual(transcript, [{ role: 'assistant', text: 'one\ntwo' }]);
});
