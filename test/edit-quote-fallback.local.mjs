import './isolated-home.mjs';
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'franklin-edit-quote-test-'));
const { readCapability } = await import('../dist/tools/read.js');
const { editCapability } = await import('../dist/tools/edit.js');
const scope = { workingDir: tmpDir, abortSignal: new AbortController().signal };

after(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('Edit matches curly quotes in file when old_string uses straight quotes', async () => {
  const filePath = path.join(tmpDir, 'curly-file.txt');
  fs.writeFileSync(filePath, 'const msg = \u201Chello\u201D;\nconst single = \u2018world\u2019;\n', 'utf-8');

  const readRes = await readCapability.execute({ file_path: filePath }, scope);
  assert.ok(!readRes.isError, readRes.output);

  const editRes = await editCapability.execute(
    {
      file_path: filePath,
      old_string: 'const msg = "hello";\nconst single = \'world\';',
      new_string: 'const msg = "hi";\nconst single = \'there\';',
    },
    scope,
  );
  assert.ok(!editRes.isError, editRes.output);
  assert.equal(
    fs.readFileSync(filePath, 'utf-8'),
    'const msg = "hi";\nconst single = \'there\';\n',
  );
});

test('Edit matches straight quotes in file when old_string uses curly quotes', async () => {
  const filePath = path.join(tmpDir, 'straight-file.txt');
  fs.writeFileSync(filePath, 'const msg = "hello";\n', 'utf-8');

  const readRes = await readCapability.execute({ file_path: filePath }, scope);
  assert.ok(!readRes.isError, readRes.output);

  const editRes = await editCapability.execute(
    {
      file_path: filePath,
      old_string: 'const msg = \u201Chello\u201D;',
      new_string: 'const msg = "updated";',
    },
    scope,
  );
  assert.ok(!editRes.isError, editRes.output);
  assert.equal(fs.readFileSync(filePath, 'utf-8'), 'const msg = "updated";\n');
});

test('Edit still errors when quote-normalized old_string is not present', async () => {
  const filePath = path.join(tmpDir, 'no-match.txt');
  fs.writeFileSync(filePath, 'const msg = \u201Chello\u201D;\n', 'utf-8');

  const readRes = await readCapability.execute({ file_path: filePath }, scope);
  assert.ok(!readRes.isError, readRes.output);

  const editRes = await editCapability.execute(
    {
      file_path: filePath,
      old_string: 'const msg = "missing";',
      new_string: 'const msg = "updated";',
    },
    scope,
  );
  assert.equal(editRes.isError, true);
  assert.match(editRes.output, /old_string not found/);
});

test('Edit refuses a quote-insensitive match that fits more than one place', async () => {
  const filePath = path.join(tmpDir, 'ambiguous.txt');
  // Same text once quote style is ignored, but not the same bytes: the exact
  // uniqueness check sees one copy of the first variant and would edit line 1.
  const original = 'a = \u201Chi\u201D;\nb = 1;\na = \u201Dhi\u201D;\n';
  fs.writeFileSync(filePath, original, 'utf-8');

  const readRes = await readCapability.execute({ file_path: filePath }, scope);
  assert.ok(!readRes.isError, readRes.output);

  const editRes = await editCapability.execute(
    { file_path: filePath, old_string: 'a = "hi";', new_string: 'a = "bye";' },
    scope,
  );
  assert.equal(editRes.isError, true);
  assert.match(editRes.output, /matches 2 locations once quote style is ignored \(lines: 1, 3\)/);
  assert.equal(fs.readFileSync(filePath, 'utf-8'), original, 'file must be left untouched');

  // More context makes it unique again, and the edit goes through.
  const unique = await editCapability.execute(
    { file_path: filePath, old_string: 'b = 1;\na = "hi";', new_string: 'b = 1;\na = "bye";' },
    scope,
  );
  assert.ok(!unique.isError, unique.output);
  assert.equal(fs.readFileSync(filePath, 'utf-8'), 'a = \u201Chi\u201D;\nb = 1;\na = "bye";\n');
});
