/**
 * Grep capability — search file contents using ripgrep or native fallback.
 */

import { execSync, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { CapabilityHandler, CapabilityResult, ExecutionScope } from '../agent/types.js';
import { BLOCKRUN_DIR } from '../config.js';
import {
  WALLET_KEY_PATHS, hostCredentialDirPaths, isHostCredentialPath, isWalletKeyPath, secretPathRefusal,
} from './sensitive-paths.js';
import { sanitizeSubprocessEnv } from './subprocess-env.js';

interface GrepInput {
  pattern: string;
  path?: string;
  glob?: string;
  type?: string;
  output_mode?: 'content' | 'files_with_matches' | 'count';
  context?: number;
  before_context?: number;
  after_context?: number;
  case_insensitive?: boolean;
  head_limit?: number;
  offset?: number;
  multiline?: boolean;
}

const MAX_GREP_OUTPUT_CHARS = 16_000; // ~4,000 tokens — prevents huge grep results

let _hasRipgrep: boolean | null = null;
function hasRipgrep(): boolean {
  if (_hasRipgrep !== null) return _hasRipgrep;
  try {
    execSync('rg --version', { stdio: 'pipe' });
    _hasRipgrep = true;
  } catch {
    _hasRipgrep = false;
  }
  return _hasRipgrep;
}

async function execute(input: Record<string, unknown>, ctx: ExecutionScope): Promise<CapabilityResult> {
  const opts = input as unknown as GrepInput;

  if (!opts.pattern) {
    return { output: 'Error: pattern is required', isError: true };
  }

  const searchPath = opts.path
    ? (path.isAbsolute(opts.path) ? opts.path : path.resolve(ctx.workingDir, opts.path))
    : ctx.workingDir;

  if (!fs.existsSync(searchPath)) {
    return { output: `Error: path not found: ${searchPath}`, isError: true };
  }

  // Grep reads file contents, so it carries Read's guard. An explicit file
  // path makes rg read a hidden file it would skip on a walk — exactly how
  // the wallet key reached the model before this check.
  const refusal = secretPathRefusal(path.resolve(searchPath));
  if (refusal) return { output: refusal, isError: true };

  const mode = opts.output_mode || 'files_with_matches';
  const limit = opts.head_limit ?? 250;

  if (hasRipgrep()) {
    return runRipgrep(opts, searchPath, mode, limit, ctx.workingDir);
  }
  return runNativeGrep(opts, searchPath, mode, limit, ctx.workingDir);
}

// Exclusions for a directory walk. Key files and credential stores are hidden
// or live under hidden dirs, which rg skips by default, but api-key and
// solana-wallet.json are not hidden and a search rooted at ~/.blockrun reaches
// them. `**/` anchoring matches whichever root the walk starts from.
const CASE_INSENSITIVE_FS = process.platform === 'darwin' || process.platform === 'win32';
function secretExcludeGlobs(): string[] {
  const blockrunName = path.basename(BLOCKRUN_DIR);
  const home = path.dirname(BLOCKRUN_DIR);
  const flag = CASE_INSENSITIVE_FS ? '--iglob' : '--glob';
  const globs = WALLET_KEY_PATHS.map(
    (f) => `${flag}=!**/${blockrunName}/${path.relative(BLOCKRUN_DIR, f).split(path.sep).join('/')}`,
  );
  for (const dir of hostCredentialDirPaths()) {
    const rel = path.relative(home, dir).split(path.sep).join('/');
    globs.push(`${flag}=!**/${rel}/**`);
  }
  return globs;
}

/** Second line of defence: drop any result line that names a secret file. */
function dropSecretLines(lines: string[], searchPath: string): string[] {
  const isFile = (() => { try { return fs.statSync(searchPath).isFile(); } catch { return false; } })();
  return lines.filter((line) => {
    if (isFile) return true; // the explicit path already passed secretPathRefusal
    // Result lines: `/abs/path`, `/abs/path:12:text`, `/abs/path-12-ctx`, `/abs/path:3`.
    const m = /^(\/.*?)(?:[:-]\d+[:-]|:\d+$|$)/.exec(line);
    if (!m) return true;
    const file = m[1];
    return !isWalletKeyPath(file) && !isHostCredentialPath(file);
  });
}

function toRelative(absPath: string, cwd: string): string {
  const rel = path.relative(cwd, absPath);
  return rel.startsWith('..') ? absPath : rel;
}

/**
 * One page of results: skip `offset` entries, then take `limit` (0 = all).
 * `remaining` is what is left after this page, so the last page reports none.
 * Both backends page through here. They used to each carry their own copy,
 * and the native one silently ignored `offset`.
 */
function pageLines(
  lines: string[],
  offset: number | undefined,
  limit: number,
): { page: string[]; remaining: number } {
  const rest = offset && offset > 0 ? lines.slice(offset) : lines;
  const page = limit > 0 ? rest.slice(0, limit) : rest;
  return { page, remaining: rest.length - page.length };
}

function runRipgrep(
  opts: GrepInput,
  searchPath: string,
  mode: string,
  limit: number,
  cwd: string
): CapabilityResult {
  const args: string[] = [];

  // Limit line length to prevent base64/minified content from cluttering output
  args.push('--max-columns', '500');

  switch (mode) {
    case 'files_with_matches':
      args.push('-l');
      break;
    case 'count':
      args.push('-c');
      break;
    case 'content':
      args.push('-n');
      if (opts.context && opts.context > 0) {
        args.push(`-C${opts.context}`);
      } else {
        if (opts.before_context && opts.before_context > 0) args.push(`-B${opts.before_context}`);
        if (opts.after_context && opts.after_context > 0) args.push(`-A${opts.after_context}`);
      }
      break;
  }

  if (opts.case_insensitive) args.push('-i');
  if (opts.multiline) args.push('-U', '--multiline-dotall');
  if (opts.glob) args.push(`--glob=${opts.glob}`);
  if (opts.type) args.push(`--type=${opts.type}`);

  // Always exclude common noise + lock files (huge, rarely useful)
  args.push('--glob=!node_modules', '--glob=!.git', '--glob=!dist',
    '--glob=!*.lock', '--glob=!package-lock.json', '--glob=!pnpm-lock.yaml');
  // Last, so a caller-supplied glob cannot re-include them.
  args.push(...secretExcludeGlobs());

  args.push('--', opts.pattern);
  args.push(searchPath);

  try {
    const result = execFileSync('rg', args, {
      env: sanitizeSubprocessEnv(),
      encoding: 'utf-8',
      maxBuffer: 2 * 1024 * 1024,
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    const lines = dropSecretLines(result.split('\n').filter(Boolean), searchPath);
    const { page, remaining } = pageLines(lines, opts.offset, limit);

    // Convert absolute paths to relative paths to save tokens
    const relativized = page.map(line => {
      // Lines: /abs/path or /abs/path:rest (content mode)
      const colonIdx = line.indexOf(':');
      if (colonIdx > 0 && line.startsWith('/')) {
        const filePart = line.slice(0, colonIdx);
        return toRelative(filePart, cwd) + line.slice(colonIdx);
      }
      return line.startsWith('/') ? toRelative(line, cwd) : line;
    });

    let output = relativized.join('\n');

    if (remaining > 0) {
      output += `\n\n... (${remaining} more results, use head_limit to see more)`;
    }

    // Cap total output to prevent context bloat
    if (output.length > MAX_GREP_OUTPUT_CHARS) {
      output = output.slice(0, MAX_GREP_OUTPUT_CHARS) + `\n... (output capped at ${MAX_GREP_OUTPUT_CHARS / 1000}KB — use more specific pattern or head_limit)`;
    }

    return { output: output || 'No matches found' };
  } catch (err) {
    const exitErr = err as { status?: number; stdout?: string; stderr?: string };
    if (exitErr.status === 1) {
      return { output: 'No matches found' };
    }
    return {
      output: `Grep error: ${exitErr.stderr || (err as Error).message}`,
      isError: true,
    };
  }
}

function runNativeGrep(
  opts: GrepInput,
  searchPath: string,
  mode: string,
  limit: number,
  cwd: string
): CapabilityResult {
  const args: string[] = ['-r', '-n'];

  if (opts.case_insensitive) args.push('-i');

  switch (mode) {
    case 'files_with_matches':
      args.push('-l');
      break;
    case 'count':
      args.push('-c');
      break;
  }

  if (opts.glob) {
    // Native grep --include doesn't support ** or path separators
    // Extract file extension pattern for best compatibility
    const nativeGlob = opts.glob
      .replace(/^\*\*\//, '')     // Strip leading **/
      .replace(/^.*\//, '')       // Strip path prefix (src/ etc.)
      .replace(/\*\*/, '*');      // Convert ** to * for flat matching
    args.push(`--include=${nativeGlob}`);
  }

  args.push('--exclude-dir=node_modules', '--exclude-dir=.git', '--exclude-dir=dist',
    '--exclude=*.lock', '--exclude=package-lock.json', '--exclude=pnpm-lock.yaml');
  // grep's --exclude matches basenames only, so this over-excludes any file
  // that happens to share a key file's name. Acceptable for the fallback path.
  for (const f of WALLET_KEY_PATHS) args.push(`--exclude=${path.basename(f)}`);
  for (const d of hostCredentialDirPaths()) args.push(`--exclude-dir=${path.basename(d)}`);
  args.push('-e', opts.pattern, searchPath);

  try {
    const result = execFileSync('grep', args, {
      env: sanitizeSubprocessEnv(),
      encoding: 'utf-8',
      maxBuffer: 2 * 1024 * 1024,
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    const lines = dropSecretLines(result.split('\n').filter(Boolean), searchPath);
    const { page, remaining } = pageLines(lines, opts.offset, limit);

    const relativized = page.map(line => {
      const colonIdx = line.indexOf(':');
      if (colonIdx > 0 && line.startsWith('/')) {
        return toRelative(line.slice(0, colonIdx), cwd) + line.slice(colonIdx);
      }
      return line.startsWith('/') ? toRelative(line, cwd) : line;
    });

    let output = relativized.join('\n');

    if (remaining > 0) {
      output += `\n\n... (${remaining} more results)`;
    }

    if (output.length > MAX_GREP_OUTPUT_CHARS) {
      output = output.slice(0, MAX_GREP_OUTPUT_CHARS) + `\n... (output capped at ${MAX_GREP_OUTPUT_CHARS / 1000}KB)`;
    }

    return { output: output || 'No matches found' };
  } catch (err) {
    const exitErr = err as { status?: number };
    if (exitErr.status === 1) {
      return { output: 'No matches found' };
    }
    return { output: `Grep error: ${(err as Error).message}`, isError: true };
  }
}

export const grepCapability: CapabilityHandler = {
  spec: {
    name: 'Grep',
    description: `A powerful search tool built on ripgrep.

ALWAYS use Grep for search tasks. NEVER invoke grep or rg as a Bash command. The Grep tool has been optimized for correct permissions and access.

Usage:
- Supports full regex syntax (e.g., "log.*Error", "function\\s+\\w+")
- Filter files with glob parameter (e.g., "*.js", "**/*.tsx") or type parameter (e.g., "js", "py", "rust") — more efficient than searching all files
- Output modes: "content" shows matching lines with context, "files_with_matches" shows only file paths (default), "count" shows match counts
- Use context/before_context/after_context for surrounding lines (requires output_mode: "content")
- Pattern syntax: Uses ripgrep (not grep) — literal braces need escaping (use \`interface\\{\\}\` to find \`interface{}\` in Go code)
- Multiline matching: By default patterns match within single lines only. For cross-line patterns like \`struct \\{[\\s\\S]*?field\`, use multiline: true
- Use Agent tool for open-ended searches requiring multiple rounds of exploration
- Default head_limit is 250 results. Pass 0 for unlimited (use sparingly — large results waste context)`,
    input_schema: {
      type: 'object',
      properties: {
        pattern: { type: 'string', description: 'The regular expression pattern to search for in file contents' },
        path: { type: 'string', description: 'File or directory to search in. Defaults to working directory.' },
        glob: { type: 'string', description: 'Glob pattern to filter files (e.g. "*.js", "*.{ts,tsx}") — maps to rg --glob' },
        type: { type: 'string', description: 'File type to search (rg --type). Common types: js, py, rust, go, java, ts. More efficient than glob for standard file types.' },
        output_mode: { type: 'string', description: 'Output mode: "content" shows matching lines, "files_with_matches" shows file paths (default), "count" shows match counts' },
        context: { type: 'number', description: 'Number of lines to show before and after each match (rg -C). Requires output_mode: "content"' },
        before_context: { type: 'number', description: 'Number of lines to show before each match (rg -B). Requires output_mode: "content"' },
        after_context: { type: 'number', description: 'Number of lines to show after each match (rg -A). Requires output_mode: "content"' },
        case_insensitive: { type: 'boolean', description: 'Case insensitive search (rg -i)' },
        head_limit: { type: 'number', description: 'Limit output to first N entries. Defaults to 250. Pass 0 for unlimited (use sparingly — large results waste context).' },
        offset: { type: 'number', description: 'Skip first N entries before applying head_limit. Defaults to 0.' },
        multiline: { type: 'boolean', description: 'Enable multiline mode where . matches newlines and patterns can span lines (rg -U --multiline-dotall). Default: false.' },
      },
      required: ['pattern'],
    },
  },
  execute,
  concurrent: true,
};
