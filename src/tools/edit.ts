/**
 * Edit capability — targeted string replacement in files.
 */

import fs from 'node:fs';
import path from 'node:path';
import type { CapabilityHandler, CapabilityResult, ExecutionScope } from '../agent/types.js';
import { partiallyReadFiles, fileReadTracker, invalidateFileCache } from './read.js';
import { isHostCredentialPath, isWalletKeyPath } from './sensitive-paths.js';

interface EditInput {
  file_path: string;
  old_string: string;
  new_string: string;
  replace_all?: boolean;
}

/**
 * Normalize curly/smart quotes to straight quotes.
 * Handles API-sanitized strings and editor paste artifacts.
 */
function normalizeQuotes(str: string): string {
  return str
    .replace(/[\u201C\u201D]/g, '"')   // " " → "
    .replace(/[\u2018\u2019]/g, "'");  // ' ' → '
}

async function execute(input: Record<string, unknown>, ctx: ExecutionScope): Promise<CapabilityResult> {
  const { file_path: filePath, old_string: oldStr, new_string: newStr, replace_all: replaceAll } =
    input as unknown as EditInput;

  if (!filePath) {
    return { output: 'Error: file_path is required', isError: true };
  }
  if (oldStr === undefined || oldStr === null) {
    return { output: 'Error: old_string is required', isError: true };
  }
  if (newStr === undefined || newStr === null) {
    return { output: 'Error: new_string is required', isError: true };
  }
  if (oldStr === newStr) {
    return { output: 'Error: old_string and new_string are identical', isError: true };
  }

  const resolved = path.isAbsolute(filePath) ? filePath : path.resolve(ctx.workingDir, filePath);

  // Never let the model modify/substitute the wallet private key.
  if (isWalletKeyPath(resolved)) {
    return { output: `Error: refusing to edit the wallet key store: ${resolved}`, isError: true };
  }
  if (isHostCredentialPath(resolved)) {
    return { output: `Error: refusing to edit a credential store: ${resolved}`, isError: true };
  }

  // Enforce read-before-edit: the model must Read the file before editing it
  const readRecord = fileReadTracker.get(resolved);
  if (!readRecord) {
    return {
      output: `Error: you must Read this file before editing it. Use Read to understand the current content first.\nFile: ${resolved}`,
      isError: true,
    };
  }

  // Check if the file was modified since it was last read (stale write detection)
  try {
    const currentStat = fs.statSync(resolved);
    if (currentStat.mtimeMs !== readRecord.mtimeMs) {
      return {
        output: `Warning: ${resolved} has been modified since you last read it. Read the file again to see the current content before editing.`,
        isError: true,
      };
    }
  } catch { /* file may have been deleted — will be caught below */ }

  // Check if the file was only partially read — used for smarter warning below
  const partialInfo = partiallyReadFiles.get(resolved);

  try {
    if (!fs.existsSync(resolved)) {
      return { output: `Error: file not found: ${resolved}`, isError: true };
    }

    const content = fs.readFileSync(resolved, 'utf-8');

    // Try exact match first, then quote-normalized fallback
    let effectiveOldStr = oldStr;
    if (!content.includes(oldStr)) {
      const normalized = normalizeQuotes(oldStr);
      const contentNormalized = normalizeQuotes(content);
      const normIdx = contentNormalized.indexOf(normalized);
      if ((normalized !== oldStr || contentNormalized !== content) && normIdx !== -1) {
        // Ignoring quote style can make old_string fit more than one place
        // (“hi” on one line, ”hi” on another). The uniqueness check
        // further down only counts exact copies of the FIRST variant, so it
        // would let the edit land on a spot the caller never singled out.
        if (!replaceAll && contentNormalized.indexOf(normalized, normIdx + 1) !== -1) {
          const positions: number[] = [];
          for (let idx = normIdx; idx !== -1; idx = contentNormalized.indexOf(normalized, idx + 1)) {
            positions.push(contentNormalized.slice(0, idx).split('\n').length);
          }
          return {
            output: `Error: old_string matches ${positions.length} locations once quote style is ignored ` +
              `(lines: ${positions.join(', ')}). Provide more context to make it unique, or use replace_all: true.`,
            isError: true,
          };
        }
        // normalizeQuotes swaps one UTF-16 code unit for one, so an index into
        // the normalized text is the same index into the original.
        effectiveOldStr = content.slice(normIdx, normIdx + normalized.length);
      }
    }

    if (!content.includes(effectiveOldStr)) {
      // Find lines containing fragments of old_string for helpful context
      const lines = content.split('\n');
      const searchTerms = oldStr.split('\n').map(l => l.trim()).filter(l => l.length > 3);
      const matchedLines: { num: number; text: string }[] = [];

      if (searchTerms.length > 0) {
        for (let i = 0; i < lines.length && matchedLines.length < 8; i++) {
          if (searchTerms.some(term => lines[i].includes(term))) {
            matchedLines.push({ num: i + 1, text: lines[i] });
          }
        }
      }

      let hint: string;
      if (matchedLines.length > 0) {
        // Show matched lines with 1 line of context above for better orientation
        const preview = matchedLines.map(m => {
          const above = m.num > 1 ? `  ${m.num - 1}\t${lines[m.num - 2].slice(0, 80)}\n` : '';
          return `${above}→ ${m.num}\t${m.text}`;
        }).join('\n');
        hint = `\n\nLines containing fragments of your old_string (${matchedLines.length} found):\n${preview}\n\nThe old_string must match EXACTLY — check indentation, quotes, and whitespace. Use Read to see the full region.`;
      } else {
        // No matches — show the middle of the file (more useful than first 10 lines)
        const mid = Math.max(0, Math.floor(lines.length / 2) - 5);
        const preview = lines.slice(mid, mid + 12).map((l, i) => `${mid + i + 1}\t${l}`).join('\n');
        hint = `\n\nNo matching fragments found in ${lines.length}-line file. Lines ${mid + 1}-${mid + 12}:\n${preview}\n\nUse Read to find the correct text.`;
      }

      return {
        output: `Error: old_string not found in ${resolved}.${hint}`,
        isError: true,
      };
    }

    let updated: string;
    let matchCount: number;

    if (replaceAll) {
      matchCount = content.split(effectiveOldStr).length - 1;
      updated = content.split(effectiveOldStr).join(newStr);
    } else {
      const firstIdx = content.indexOf(effectiveOldStr);
      const secondIdx = content.indexOf(effectiveOldStr, firstIdx + 1);

      if (secondIdx !== -1) {
        const positions: number[] = [];
        let searchFrom = 0;
        while (true) {
          const idx = content.indexOf(effectiveOldStr, searchFrom);
          if (idx === -1) break;
          const lineNum = content.slice(0, idx).split('\n').length;
          positions.push(lineNum);
          searchFrom = idx + 1;
        }
        return {
          output: `Error: old_string matches ${positions.length} locations (lines: ${positions.join(', ')}). ` +
            `Provide more context to make it unique, or use replace_all: true.`,
          isError: true,
        };
      }

      matchCount = 1;
      updated = content.slice(0, firstIdx) + newStr + content.slice(firstIdx + effectiveOldStr.length);
    }

    fs.writeFileSync(resolved, updated, 'utf-8');
    // File has been modified — invalidate caches so next read is fresh
    partiallyReadFiles.delete(resolved);
    invalidateFileCache(resolved);
    // Update read tracker mtime so subsequent edits don't trigger stale-write detection
    const newStat = fs.statSync(resolved);
    fileReadTracker.set(resolved, { mtimeMs: newStat.mtimeMs, readAt: Date.now() });

    // Build a concise diff preview
    const oldLines = effectiveOldStr.split('\n');
    const newLines = newStr.split('\n');
    let diffPreview = '';
    if (oldLines.length <= 5 && newLines.length <= 5) {
      const removed = oldLines.map(l => `- ${l}`).join('\n');
      const added = newLines.map(l => `+ ${l}`).join('\n');
      diffPreview = `\n${removed}\n${added}`;
    } else {
      diffPreview = ` (${oldLines.length} lines → ${newLines.length} lines)`;
    }

    // Only warn about partial read if the edit target is near or beyond the read boundary.
    // A normal Read(limit=2000) on a 10K line file shouldn't warn if editing line 50.
    let partialWarning = '';
    if (partialInfo) {
      const editLine = content.slice(0, content.indexOf(effectiveOldStr)).split('\n').length;
      const nearBoundary = editLine >= partialInfo.endLine - 10 || editLine < partialInfo.startLine;
      if (nearBoundary) {
        partialWarning = `\nWarning: file was only partially read (lines ${partialInfo.startLine}-${partialInfo.endLine} of ${partialInfo.totalLines}). This edit is near the boundary — consider reading more of the file.`;
      }
    }

    return {
      output: `Updated ${resolved} — ${matchCount} replacement${matchCount > 1 ? 's' : ''} made.${diffPreview}${partialWarning}`,
      diff: { file: resolved, oldLines, newLines, count: matchCount },
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { output: `Error editing file: ${msg}`, isError: true };
  }
}

export const editCapability: CapabilityHandler = {
  spec: {
    name: 'Edit',
    description: `Perform exact string replacements in files.

Usage:
- You MUST use Read at least once before editing. This tool will error if you attempt an edit without reading the file first.
- When editing text from Read output, ensure you preserve the exact indentation (tabs/spaces) as it appears AFTER the line number prefix. The line number prefix format is: line number + tab. Everything after that is the actual file content to match. Never include any part of the line number prefix in the old_string or new_string.
- ALWAYS prefer editing existing files in the codebase. NEVER write new files unless explicitly required.
- Only use emojis if the user explicitly requests it. Avoid adding emojis to files unless asked.
- The edit will FAIL if old_string is not unique in the file. Either provide a larger string with more surrounding context to make it unique, or use replace_all to change every instance of old_string.
- Use replace_all for replacing and renaming strings across the file. This parameter is useful if you want to rename a variable for instance.
- old_string and new_string must be different.
- If the file has been modified since your last Read (by linter, formatter, or another tool), the edit will fail with a stale-write warning. Read the file again to get the current content.

IMPORTANT: Always use Edit instead of sed or awk via Bash.`,
    input_schema: {
      type: 'object',
      properties: {
        file_path: { type: 'string', description: 'The absolute path to the file to modify' },
        old_string: { type: 'string', description: 'The text to replace (must be different from new_string)' },
        new_string: { type: 'string', description: 'The text to replace it with' },
        replace_all: { type: 'boolean', description: 'Replace all occurrences of old_string (default false)' },
      },
      required: ['file_path', 'old_string', 'new_string'],
    },
  },
  execute,
  concurrent: false,
};
