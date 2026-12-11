/**
 * Transcript viewport + resume transcript (interactive Ink UI).
 * Pure functions only — no terminal, no network.
 */
import './isolated-home.mjs';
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
  windowAskUserDialog,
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
  // Chinese sample kept as \u escapes: the repo bans CJK literals in tracked files.
  const msg = '\u6bd4\u7279\u5e01\u4eca\u5929\u7a81\u7834\u4e86\u65b0\u9ad8\uff0c\u4ee5\u592a\u574a\u8ddf\u968f\u4e0a\u6da8\u3002\u6211\u5efa\u8bae\u628a\u4ed3\u4f4d\u63a7\u5236\u5728\u767e\u5206\u4e4b\u4e8c\u5341\u4ee5\u5185\uff0c\u5e76\u8bbe\u7f6e\u6b62\u635f\u5728\u4e5d\u4e07\u7f8e\u5143\u9644\u8fd1\uff0c\u7b49\u5f85\u56de\u8c03\u786e\u8ba4\u540e\u518d\u52a0\u4ed3\u3002';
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
  for (const row of wrapForTerminal('\u4e2d\u6587'.repeat(30), 21)) assert.ok(displayWidth(row) <= 21);
  const cut = truncateToWidth('\u4ef7\u683c'.repeat(20), 11);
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

const rolloutQuestion = 'Which rollout plan should we use?';
const rolloutOptions = [
  'Canary rollout',
  'Staged rollout',
  'Blue-green deployment',
  'Rolling deployment',
  'Scheduled maintenance',
  'Defer the rollout',
  'Cancel the rollout',
  'Pause the rollout',
].map(label => `${label}: review the service metrics and confirm the rollback plan with the on-call engineer before updating the production servers.`);

test('AskUser dialog: shows all six wrapped options in an 80×24 terminal', () => {
  const options = rolloutOptions.slice(0, 6);
  const dialog = windowAskUserDialog(rolloutQuestion, options, 72, 24, 0, 0);

  assert.equal(dialog.hiddenBelow, 0);
  assert.equal(dialog.maxOffset, 0);
  assert.deepEqual(dialog.visible, [
    rolloutQuestion,
    ...options.flatMap((option, i) =>
      wrapForTerminal(`${i + 1}. ${option}`, 69).map((line, j) => j === 0 ? line : `   ${line}`),
    ),
  ]);
});

test('AskUser dialog: pages through eight wrapped options in an 80×24 terminal', () => {
  const windowAt = offset => windowAskUserDialog(rolloutQuestion, rolloutOptions, 72, 24, 0, offset);
  const top = windowAt(0);

  assert.equal(top.visible[0], rolloutQuestion);
  assert.match(top.visible[1], /^1\. Canary rollout/);
  assert.match(top.visible[2], /^ {3}\S/);
  assert.ok(top.hiddenBelow > 0);
  assert.equal(top.visible.length + 1, 24 - 5);

  const middle = windowAt(1);
  assert.ok(middle.hiddenAbove > 0 && middle.hiddenBelow > 0);
  assert.equal(middle.visible.length + 2, 24 - 5);

  const bottom = windowAt(top.bodyRows - 2);
  assert.ok(bottom.visible.some(line => line.startsWith('8. Pause the rollout')));
  assert.match(bottom.visible.at(-1), /production servers\.$/);
  assert.equal(bottom.hiddenBelow, 0);
  assert.equal(bottom.visible.length + 1, 24 - 5);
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
