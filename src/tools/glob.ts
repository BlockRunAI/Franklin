/**
 * Glob capability — file pattern matching using native fs.
 */

import fs from 'node:fs';
import path from 'node:path';
import { setImmediate as yieldToRequests } from 'node:timers/promises';
import type { CapabilityHandler, CapabilityResult, ExecutionScope } from '../agent/types.js';
import { isCredentialPathAsync } from './sensitive-paths.js';

interface GlobInput {
  pattern: string;
  path?: string;
}

const MAX_RESULTS = 200;
const MAX_OUTPUT_CHARS = 12_000; // ~3,000 tokens — prevents huge glob results from blowing up context

/**
 * Simple glob matcher supporting *, **, and ? wildcards.
 * No external dependencies.
 */
function globMatch(pattern: string, text: string): boolean {
  const regexStr = pattern
    .replace(/\\/g, '/')
    .split('**/')
    .map(segment =>
      segment
        .replace(/[.+^${}()|[\]\\]/g, '\\$&')
        .replace(/\*/g, '[^/]*')
        .replace(/\?/g, '[^/]')
    )
    .join('(?:.*/)?');

  const regex = new RegExp(`^${regexStr}$`);
  return regex.test(text.replace(/\\/g, '/'));
}

function dirCouldMatchPattern(relativeDir: string, pattern: string): boolean {
  const dirParts = relativeDir.replace(/\\/g, '/').split('/');
  const patternDirParts = pattern.replace(/\\/g, '/').split('/').slice(0, -1);
  if (dirParts.length > patternDirParts.length) return false;
  return dirParts.every((part, i) => globMatch(patternDirParts[i], part));
}

async function walkDirectory(
  dir: string,
  baseDir: string,
  pattern: string,
  results: string[],
  depth: number,
  signal: AbortSignal,
  visited?: Set<string>
): Promise<void> {
  signal.throwIfAborted();
  if (depth > 50 || results.length >= MAX_RESULTS) return;

  // Symlink loop protection
  const visitedSet = visited ?? new Set<string>();
  let realDir: string;
  try {
    realDir = await fs.promises.realpath(dir);
  } catch {
    return;
  }
  if (visitedSet.has(realDir)) return;
  visitedSet.add(realDir);
  signal.throwIfAborted();

  let entries: fs.Dirent[];
  try {
    entries = await fs.promises.readdir(dir, { withFileTypes: true });
  } catch {
    return; // Permission denied or similar
  }

  let checked = 0;
  for (const entry of entries) {
    signal.throwIfAborted();
    if (results.length >= MAX_RESULTS) break;
    // Large flat directories also need to yield, even when nothing matches.
    if (++checked % 128 === 0) await yieldToRequests(undefined, { signal });

    // Skip hidden dirs and common large dirs
    const isDir = entry.isDirectory() || (entry.isSymbolicLink() && await isSymlinkDir(path.join(dir, entry.name)));
    signal.throwIfAborted();
    if (entry.name.startsWith('.') && isDir) continue;
    if (entry.name === 'node_modules' || entry.name === '__pycache__' || entry.name === '.git') continue;

    const fullPath = path.join(dir, entry.name);
    const relativePath = path.relative(baseDir, fullPath);

    if (entry.isFile() || (entry.isSymbolicLink() && !isDir)) {
      if (!globMatch(pattern, relativePath)) continue;
      // Don't hand the model a map to the key store or host credentials.
      const secret = await isCredentialPathAsync(fullPath);
      signal.throwIfAborted();
      if (!secret) results.push(fullPath);
    } else if (isDir) {
      // Recurse for ** patterns; for patterns with /, only recurse if current dir is on the path
      if (pattern.includes('**')) {
        await walkDirectory(fullPath, baseDir, pattern, results, depth + 1, signal, visitedSet);
      } else if (pattern.includes('/') || pattern.includes('\\')) {
        // Check if this directory could be part of the pattern path
        if (dirCouldMatchPattern(relativePath, pattern)) {
          await walkDirectory(fullPath, baseDir, pattern, results, depth + 1, signal, visitedSet);
        }
      }
    }
  }
}

async function isSymlinkDir(p: string): Promise<boolean> {
  try { return (await fs.promises.stat(p)).isDirectory(); } catch { return false; }
}

async function execute(input: Record<string, unknown>, ctx: ExecutionScope): Promise<CapabilityResult> {
  try {
    return await search(input, ctx);
  } catch (err) {
    if (ctx.abortSignal.aborted) return { output: 'File search cancelled.', isError: true };
    throw err;
  }
}

async function search(input: Record<string, unknown>, ctx: ExecutionScope): Promise<CapabilityResult> {
  const { pattern, path: searchPath } = input as unknown as GlobInput;
  ctx.abortSignal.throwIfAborted();

  if (!pattern) {
    return { output: 'Error: pattern is required', isError: true };
  }

  const baseDir = searchPath
    ? (path.isAbsolute(searchPath) ? searchPath : path.resolve(ctx.workingDir, searchPath))
    : ctx.workingDir;

  try {
    await fs.promises.access(baseDir);
  } catch {
    return { output: `Error: directory not found: ${baseDir}`, isError: true };
  }

  // Candidates are matched as paths relative to the search root, which never
  // start with "./", so "./src/*.ts" could not match anything. Read it as
  // "src/*.ts".
  const relPattern = pattern.replace(/^(?:\.[\\/])+/, '');

  const results: string[] = [];
  await walkDirectory(baseDir, baseDir, relPattern, results, 0, ctx.abortSignal);
  ctx.abortSignal.throwIfAborted();

  // Sort by modification time (most recent first)
  const withMtime: Array<{ path: string; mtime: number }> = [];
  for (const f of results) {
    ctx.abortSignal.throwIfAborted();
    try {
      withMtime.push({ path: f, mtime: (await fs.promises.stat(f)).mtimeMs });
    } catch {
      withMtime.push({ path: f, mtime: 0 });
    }
  }
  ctx.abortSignal.throwIfAborted();
  withMtime.sort((a, b) => b.mtime - a.mtime);

  // Convert to relative paths to save tokens
  const sorted = withMtime.map(f => {
    const rel = path.relative(ctx.workingDir, f.path);
    return rel.startsWith('..') ? f.path : rel;
  });

  if (sorted.length === 0) {
    // Suggest recursive pattern if user used non-recursive glob
    const hint = !pattern.includes('**') && !pattern.includes('/')
      ? ` Try "**/${pattern}" for recursive search.`
      : '';
    return { output: `No files matched pattern "${pattern}" in ${baseDir}.${hint}` };
  }

  // Group by directory for compact output (saves 30-40% tokens on large results)
  let output: string;
  if (sorted.length > 10) {
    const grouped = new Map<string, string[]>();
    for (const p of sorted) {
      const dir = path.dirname(p);
      if (!grouped.has(dir)) grouped.set(dir, []);
      grouped.get(dir)!.push(path.basename(p));
    }
    const parts: string[] = [];
    for (const [dir, files] of grouped) {
      if (files.length === 1) {
        parts.push(`${dir}/${files[0]}`);
      } else {
        parts.push(`${dir}/  (${files.length} files)`);
        for (const f of files) parts.push(`  ${f}`);
      }
    }
    output = parts.join('\n');
  } else {
    output = sorted.join('\n');
  }

  if (sorted.length >= MAX_RESULTS) {
    output += `\n\n... (limited to ${MAX_RESULTS} results. Use a more specific pattern.)`;
  }

  // Cap total output length to prevent context bloat
  if (output.length > MAX_OUTPUT_CHARS) {
    const lines = output.split('\n');
    let trimmed = '';
    let count = 0;
    for (const line of lines) {
      if ((trimmed + line).length > MAX_OUTPUT_CHARS) break;
      trimmed += (trimmed ? '\n' : '') + line;
      count++;
    }
    const remaining = lines.length - count;
    if (remaining > 0) {
      output = `${trimmed}\n... (${remaining} more not shown — use a more specific pattern)`;
    }
  }

  return { output };
}

export const globCapability: CapabilityHandler = {
  spec: {
    name: 'Glob',
    description: `Fast file pattern matching tool that works with any codebase size.

Usage:
- Supports glob patterns like "**/*.js" or "src/**/*.ts"
- Returns matching file paths sorted by modification time (most recent first)
- Use this when you need to find files by name patterns
- Skips node_modules, .git, __pycache__ automatically
- Returns up to 200 results
- When doing an open-ended search that may require multiple rounds of globbing and grepping, use the Agent tool instead

IMPORTANT: Always use Glob instead of find or ls via Bash.`,
    input_schema: {
      type: 'object',
      properties: {
        pattern: { type: 'string', description: 'The glob pattern to match files against (e.g. "**/*.ts", "src/**/*.tsx")' },
        path: { type: 'string', description: 'The directory to search in. Defaults to working directory.' },
      },
      required: ['pattern'],
    },
  },
  execute,
  concurrent: true,
};
