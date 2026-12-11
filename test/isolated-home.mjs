/**
 * Imported first by every file `npm test` runs. Points HOME (USERPROFILE on
 * Windows) at a throwaway directory before any Franklin module loads, so
 * sessions, stats, learnings and wallets the code writes under ~/.blockrun
 * never touch the developer's real data, and two suites running at once do
 * not collide. Child processes inherit it.
 *
 * It acts only in a test file the runner started (NODE_TEST_CONTEXT is set)
 * whose home is not already temporary. A fixture child that a test forks with
 * its own explicit environment and home (serve-auth does) has neither, so its
 * home is left as the test set it. Files that need a particular home still
 * set their own after this runs.
 */
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, sep } from 'node:path';

const real = (p) => { try { return realpathSync(p); } catch { return p; } };
const isolate = Boolean(process.env.NODE_TEST_CONTEXT)
  && !real(homedir()).startsWith(real(tmpdir()) + sep);

export const TEST_HOME = isolate ? mkdtempSync(join(tmpdir(), 'franklin-test-home-')) : homedir();
if (isolate) {
  process.env.HOME = TEST_HOME;
  process.env.USERPROFILE = TEST_HOME;
  process.on('exit', () => {
    try { rmSync(TEST_HOME, { recursive: true, force: true }); } catch { /* best effort */ }
  });
}
