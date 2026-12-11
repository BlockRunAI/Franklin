import './isolated-home.mjs';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import test from 'node:test';

test('logs --follow waits for the active log when only the archive exists', { timeout: 5000 }, async (t) => {
  const home = mkdtempSync(path.join(os.tmpdir(), 'franklin-logs-'));
  const logDir = path.join(home, '.blockrun');
  const activeLog = path.join(logDir, 'franklin-debug.log');
  mkdirSync(logDir);
  writeFileSync(activeLog + '.1', 'archived log entry\n');

  const child = spawn(process.execPath, [
    '--input-type=module',
    '--eval',
    "import { logsCommand } from './dist/commands/logs.js'; logsCommand({ follow: true });",
  ], {
    cwd: new URL('../', import.meta.url),
    env: { ...process.env, HOME: home, USERPROFILE: home, FORCE_COLOR: '0' },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  const closed = once(child, 'close');
  t.signal.addEventListener('abort', () => child.kill(), { once: true });
  const output = createInterface({ input: child.stdout });
  try {
    const lines = [];
    for await (const line of output) {
      lines.push(line);
      if (line.includes('watching for new entries')) {
        writeFileSync(activeLog, 'first active log entry\n');
      }
      if (line === 'first active log entry') break;
    }

    assert.deepEqual(lines, [
      'archived log entry',
      '--- watching for new entries (ctrl+c to stop) ---',
      'first active log entry',
    ]);
  } finally {
    child.kill();
    try {
      await closed;
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  }
});
