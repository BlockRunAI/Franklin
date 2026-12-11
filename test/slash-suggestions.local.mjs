/**
 * Slash-command menu: the catalogue in src/agent/commands.ts and the rules in
 * src/ui/slash-suggestions.ts for what shows and what Enter runs.
 */
import './isolated-home.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';

const { builtInSlashCommandNames, listSlashCommands, isKnownSlashCommand, isSkillSlashCommand } = await import('../dist/agent/commands.js');
const { slashMenu, resolveSlashSubmit, slashMenuWindowStart } = await import('../dist/ui/slash-suggestions.js');

const ALIASES = ['/models', '/balance', '/usage', '/ssearch', '/quit'];
const commands = listSlashCommands();
const names = (menu) => menu?.items.map((item) => item.command);
const enter = (typed, { skills = [], visible = true, index = 0 } = {}) => {
  const list = listSlashCommands(skills);
  const result = resolveSlashSubmit(typed, {
    menu: slashMenu(typed, list),
    menuVisible: visible,
    selectedIndex: index,
    isKnown: (token) => isKnownSlashCommand(token, skills),
    isSkill: (token) => isSkillSlashCommand(token, skills),
  });
  // 'complete:' marks text put back in the composer rather than sent.
  return result.kind === 'submit' ? result.text : `complete:${result.text}`;
};

test('every dispatchable command is in the menu with a description, and nothing else is', () => {
  const dispatchable = builtInSlashCommandNames().filter((name) => !ALIASES.includes(name)).sort();
  const listed = commands.map((c) => c.command).sort();
  assert.deepEqual(listed, dispatchable);
  for (const c of commands) assert.ok(c.description.length > 3, `${c.command} needs a description`);
  // The commands the review named as missing from the old hard-coded list.
  for (const name of ['/auto', '/failures', '/insights', '/security', '/todo', '/delete']) {
    assert.ok(listed.includes(name), `${name} is dispatchable and must be listed`);
  }
  for (const alias of ALIASES) assert.ok(builtInSlashCommandNames().includes(alias), `${alias} still dispatches`);
});

test('a bare slash leads with money and autonomy; coding and git come last', () => {
  const menu = slashMenu('/', commands);
  assert.deepEqual(names(menu).slice(0, 6), ['/model', '/wallet', '/cost', '/goal', '/loop', '/market']);
  const firstCode = menu.items.findIndex((item) => item.code);
  assert.ok(firstCode > 0 && menu.items.slice(firstCode).every((item) => item.code), 'code macros are one block at the end');
  assert.deepEqual(names(slashMenu('/pu', commands)), ['/push'], 'coding commands still match when typed');
});

test('installed skills are listed right after the memory commands', () => {
  const skills = [
    { name: 'btc-brief', description: 'Morning BTC brief' },
    { name: 'secret-skill', description: 'hidden', hidden: true },
    { name: 'wallet', description: 'shadowed by the built-in' },
    { name: 'multi', description: 'First line of a folded\nYAML description\n\n  with more' },
  ];
  const list = listSlashCommands(skills);
  const at = (name) => list.findIndex((c) => c.command === name);
  assert.ok(at('/btc-brief') > at('/dream') && at('/btc-brief') < at('/help'));
  assert.equal(list[at('/btc-brief')].skill, true);
  assert.equal(at('/secret-skill'), -1, 'hidden skills run when typed but are not listed');
  assert.equal(list.filter((c) => c.command === '/wallet').length, 1, 'a built-in wins over a same-named skill');
  assert.equal(isKnownSlashCommand('/secret-skill', skills), true);
  assert.equal(list[at('/multi')].description, 'First line of a folded YAML description with more',
    'one menu row per skill: newlines would push the composer off screen');
});

test('the menu closes once arguments start and ignores text that is not a command', () => {
  assert.equal(slashMenu('/model sonnet', commands), null);
  assert.equal(slashMenu('/goal ', commands), null);
  assert.equal(slashMenu('hello /mod', commands), null);
  assert.equal(slashMenu('/zzzz', commands), null);
  assert.deepEqual(names(slashMenu('/MOD', commands)), ['/model']);
  const typo = slashMenu('/allet', commands);
  assert.equal(typo.prefix, false);
  assert.deepEqual(names(typo), ['/wallet']);
});

test('Enter runs the highlighted command for a partial token the user can see', () => {
  assert.equal(enter('/mod'), '/model');
  assert.equal(enter('/mo', { index: 1 }), '/moa');
  assert.equal(enter('/del'), '/delete');
});

test('Enter never runs a command the user cannot see', () => {
  // Busy agent or recalled history entry: no menu is drawn, so the input is
  // queued or sent exactly as typed. Before, `/pu` queued `/push` mid-turn.
  for (const typed of ['/pu', '/un', '/ex', '/r', '/cl']) {
    assert.equal(enter(typed, { visible: false }), typed);
  }
  // Typo matches are shown, never run: `/it` used to run `/commit`.
  assert.equal(enter('/it'), '/it');
  assert.equal(enter('/ash'), '/ash');
  // Exact commands and aliases run as typed.
  assert.equal(enter('/model'), '/model');
  assert.equal(enter('/quit'), '/quit');
  assert.equal(enter('/models'), '/models');
});

test('a skill whose name prefixes a built-in runs itself unless the user picks another row', () => {
  const skills = [{ name: 'do', description: 'Daily ops' }];
  const menu = slashMenu('/do', listSlashCommands(skills));
  assert.equal(menu.items[0].command, '/do', 'the exact match is highlighted first');
  assert.equal(enter('/do', { skills }), '/do');
  assert.equal(enter('/do', { skills, index: 1 }), menu.items[1].command);
  // A hidden skill is not listed, so the highlight sits on `/model`; Enter
  // still runs the hidden skill that was typed.
  // Skills dispatch by exact name, so a mixed-case skill runs as typed.
  const mixed = [{ name: 'Do', description: 'Daily ops' }];
  assert.equal(slashMenu('/Do', listSlashCommands(mixed)).items[0].command, '/Do');
  assert.equal(enter('/Do', { skills: mixed }), '/Do');
  assert.equal(enter('/MOD'), '/model', 'built-ins still match in any case');
  assert.equal(enter('/AUTO'), '/auto', 'a built-in typed in full in another case is sent by its real name');
  assert.equal(enter('/EXPLAIN'), 'complete:/explain ');
  assert.equal(enter('/COMMIT', { skills: [{ name: 'COMMIT', description: 'x', hidden: true }] }), '/COMMIT',
    'an exact hidden skill wins over canonicalizing a built-in');
  const hidden = [{ name: 'mod', description: 'x', hidden: true }];
  assert.equal(slashMenu('/mod', listSlashCommands(hidden)).items[0].command, '/model');
  assert.equal(enter('/mod', { skills: hidden }), '/mod');
});

test('the menu window keeps the selection in view', () => {
  assert.equal(slashMenuWindowStart(20, 0), 0);
  assert.equal(slashMenuWindowStart(20, 10), 7);
  assert.equal(slashMenuWindowStart(20, 19), 14);
  assert.equal(slashMenuWindowStart(4, 3), 0);
  assert.equal(slashMenuWindowStart(20, 10, 1), 10);
});

test('after Tab completion or history recall, typing appends at the end (plain and Vim input)', async () => {
  const React = (await import('react')).default;
  const { render, useInput } = await import('ink');
  const { PassThrough } = await import('node:stream');
  const { PromptTextInput } = await import('../dist/ui/app.js');
  const VimInput = (await import('../dist/ui/vim-input.js')).default;
  const tick = () => new Promise((resolve) => setTimeout(resolve, 30));

  for (const [label, Input] of [['plain', PromptTextInput], ['vim', VimInput]]) {
    const stdin = new PassThrough();
    Object.assign(stdin, { isTTY: true, setRawMode() {}, ref() {}, unref() {} });
    const stdout = new PassThrough();
    Object.assign(stdout, { isTTY: true, columns: 80, rows: 24 });
    stdout.on('data', () => {});
    let latest = '';
    // The parent swaps the value on Tab, the way app.tsx completes a command.
    function Harness() {
      const [value, setValue] = React.useState('');
      latest = value;
      useInput((_ch, key) => { if (key.tab) setValue('/delete '); });
      return React.createElement(Input, { value, onChange: setValue, onSubmit: () => {}, focus: true });
    }
    const app = render(React.createElement(Harness), { stdin, stdout, debug: true, exitOnCtrlC: false, patchConsole: false });
    try {
      for (const key of ['/', 'd', 'e', 'l', '\t', '3']) { stdin.write(key); await tick(); }
      assert.equal(latest, '/delete 3', `${label}: argument lands after the completed command`);
    } finally {
      app.unmount();
    }
  }
});

test('a command that needs an argument is completed into the composer, and a bare one prints usage', async () => {
  const needArgs = commands.filter((c) => c.args).map((c) => c.command).sort();
  assert.deepEqual(needArgs, ['/doc', '/explain', '/find', '/refactor', '/scaffold', '/search']);
  assert.equal(enter('/expl'), 'complete:/explain ');
  assert.equal(enter('/sea'), 'complete:/search ');
  assert.equal(enter('/ultrat'), '/ultrathink', 'a command with a bare form still runs');
  assert.equal(enter('/mo', { index: 1 }), '/moa');

  const { handleSlashCommand } = await import('../dist/agent/commands.js');
  for (const name of needArgs) {
    const events = [];
    const result = await handleSlashCommand(name, {
      history: [], config: {}, client: null, sessionId: 'qa', onEvent: (event) => events.push(event),
    });
    assert.equal(result.handled, true, `${name} alone is handled, not sent to the model`);
    const text = events.filter((e) => e.kind === 'text_delta').map((e) => e.text).join('');
    assert.match(text, new RegExp(`^Usage: \\${name} <`), `${name} prints usage, not "Unknown command"`);
  }
});

test('/help in the terminal and in other hosts is built from the same catalogue', async () => {
  const { slashCommandSections, handleSlashCommand } = await import('../dist/agent/commands.js');
  const { buildHelpNote } = await import('../dist/ui/app.js');
  const strip = (t) => t.replace(/\x1b\[[0-9;]*m/g, '');
  const skills = [{ name: 'btc-brief', description: 'Morning BTC brief' }];
  const sections = slashCommandSections(skills);
  assert.deepEqual(sections.map((s) => s.title),
    ['Wallet & models', 'Autonomy & market', 'Memory', 'Skills', 'Session', 'Routing & reasoning', 'System', 'Coding', 'Git']);

  const note = strip(buildHelpNote(sections));
  for (const c of listSlashCommands(skills)) assert.ok(note.includes(c.command), `terminal /help lists ${c.command}`);
  assert.match(note, /\/explain <file>\s+Explain a file or code/);
  assert.match(note, /\/btc-brief\s+Morning BTC brief/);
  assert.ok(note.indexOf('/wallet') < note.indexOf('/commit'), 'money before git');
  assert.match(note, /\/goal \[objective \| status \| pause \| resume \| clear\]\s+Start/, 'usage hints survive');
  const long = strip(buildHelpNote(slashCommandSections([{ name: 'polymarket-whale-tracker-daily-brief', description: 'Track whales' }])));
  assert.match(long, /\/polymarket-whale-tracker-daily-brief Track whales/, 'a long name keeps a space before its description');

  const events = [];
  const registry = { list: () => [{ skill: { name: 'btc-brief', description: 'Morning BTC brief' } }] };
  await handleSlashCommand('/help', {
    history: [], config: {}, client: null, sessionId: 'qa', skillRegistry: registry,
    onEvent: (e) => events.push(e),
  });
  const text = events.filter((e) => e.kind === 'text_delta').map((e) => e.text).join('');
  for (const c of listSlashCommands(skills)) assert.ok(text.includes(c.command), `host /help lists ${c.command}`);
  assert.match(text, /\*\*Skills:\*\*\n\s+\/btc-brief\s+Morning BTC brief/);
  assert.match(text, /\/loop <interval> <prompt> \| list \| cancel <id>/, 'host /help keeps usage hints');
});

test('market end and close times reach the model labelled UTC, with the time', async () => {
  const { marketTimeLabel } = await import('../dist/tools/prediction.js');
  assert.equal(marketTimeLabel('2027-01-01T04:59:00Z'), '2027-01-01 04:59 UTC');
  assert.equal(marketTimeLabel('2026-12-31T23:30:00-05:00'), '2027-01-01 04:30 UTC');
  assert.equal(marketTimeLabel('2026-12-31T23:30:00.000+0000'), '2026-12-31 23:30 UTC');
  assert.equal(marketTimeLabel(1798779540), '2027-01-01 04:59 UTC', 'unix seconds');
  assert.equal(marketTimeLabel(1798779540000), '2027-01-01 04:59 UTC', 'unix milliseconds');
  assert.equal(marketTimeLabel('1798779540'), '2027-01-01 04:59 UTC');
  // No zone given: shown as-is, never claimed to be UTC.
  assert.equal(marketTimeLabel('2027-01-01'), '2027-01-01');
  assert.equal(marketTimeLabel('2027-01-01T04:59:00'), '2027-01-01 04:59');
  assert.equal(marketTimeLabel('soon'), 'soon');
  // Other zoned forms convert; a zone is never dropped.
  assert.equal(marketTimeLabel('2027-01-01 00:00:00-05:00'), '2027-01-01 05:00 UTC');
  assert.equal(marketTimeLabel('2027-01-01T05:00:00+00'), '2027-01-01 05:00 UTC');
  assert.equal(marketTimeLabel('2027-01-01 05:00 UTC'), '2027-01-01 05:00 UTC');
  assert.equal(marketTimeLabel('2027-01-01T05:00:00 EST'), '2027-01-01T05:00:00 EST', 'unknown zone: shown whole');
  // Bad numbers never throw and never become a nonsense year.
  assert.equal(marketTimeLabel(1798779540000000), '2027-01-01 04:59 UTC', 'microseconds');
  assert.equal(marketTimeLabel(1.7e30), '1.7e+30');
  assert.equal(marketTimeLabel(Number.NaN), 'NaN');
  assert.equal(marketTimeLabel(42), '42');
  // Impossible calendar values are shown as given, not rolled to another day.
  assert.equal(marketTimeLabel('2027-02-30T00:00:00Z'), '2027-02-30T00:00:00Z');
  assert.equal(marketTimeLabel('2027-01-01T25:00:00Z'), '2027-01-01T25:00:00Z');
  assert.equal(marketTimeLabel('2027-13-01'), '2027-13-01');
  assert.equal(marketTimeLabel('2028-02-29T12:00:00Z'), '2028-02-29 12:00 UTC', 'leap day is real');

  const fs = await import('node:fs');
  const src = fs.readFileSync(new URL('../dist/tools/prediction.js', import.meta.url), 'utf8');
  assert.match(src, /ends \$\{marketTimeLabel\(end\)\}/, 'Polymarket listing uses the label');
  assert.match(src, /closes \$\{marketTimeLabel\(m\.close_time\)\}/, 'Kalshi listing uses the label');
});
