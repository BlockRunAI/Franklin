/**
 * RunCode ink-based terminal UI.
 * Real-time streaming, thinking animation, tool progress, slash commands.
 */

import chalk from 'chalk';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import React, { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import { render, Box, Text, useApp, useBoxMetrics, useInput, useStdout, type DOMElement } from 'ink';
import Spinner from 'ink-spinner';
import TextInput from 'ink-text-input';
import VimInput, { type VimMode } from './vim-input.js';
import type { StreamEvent } from '../agent/types.js';
import { renderMarkdown, renderMarkdownStreaming } from './markdown.js';
import {
  resolveModel,
  getPickerCategories,
  getExpandedPickerCategories,
  PICKER_CATEGORIES,
  PICKER_MODELS_FLAT,
  type ModelCategory,
} from './model-picker.js';
import { estimateCost } from '../pricing.js';
import { formatTokens, shortModelName } from '../stats/format.js';
import { mouse, forceDisableMouseTracking, type MouseEvent as TermMouseEvent } from './mouse.js';
import { resolveAskUserAnswer } from './ask-user-answer.js';
import { looksLikeImagePasteStub } from './paste-heuristics.js';
import {
  buildTranscriptRows,
  getTranscriptWheelDelta,
  isSgrMouseInput,
  sliceTranscriptWindow,
  stripSgrMouse,
  windowAskUserDialog,
  windowDialogBody,
  wrapForTerminal,
  displayWidth,
  TRANSCRIPT_ENTRY_CAP,
  type TranscriptMessage,
  type TranscriptRow,
} from './transcript-window.js';
import { getBannerLines } from '../banner.js';
import { resolveSlashSubmit, slashMenu, slashMenuWindowStart, SLASH_MENU_ROWS } from './slash-suggestions.js';
import { isKnownSlashCommand, isSkillSlashCommand, listSlashCommands, type SlashSkillInfo } from '../agent/commands.js';
import { loadAllSkills } from '../skills/bootstrap.js';

// ─── Full-width input box ──────────────────────────────────────────────────

const BRACKETED_PASTE_START = '[200~';
const BRACKETED_PASTE_END = '[201~';
const ENABLE_BRACKETED_PASTE = '\x1b[?2004h';
const DISABLE_BRACKETED_PASTE = '\x1b[?2004l';
const USER_PROMPT_COLOR = '#FFD700';
const PASTE_BLOCK_START = '\uE000PASTE:';
const PASTE_BLOCK_END = ':PASTE\uE001';
// Image attachments work the same way as text paste blocks: the input string
// carries an encoded token, renderInputValue shows a placeholder, decodePromptValue
// replaces with the absolute file path when the prompt is submitted. The downstream
// flow already understands paths \u2014 messageNeedsVision routes to a vision model and
// the Read tool inlines the bytes \u2014 so an image paste just needs the path injected.
const IMG_BLOCK_START = '\uE000IMG:';
const IMG_BLOCK_END = ':IMG\uE001';
// Clipboard images bigger than this are rejected upfront so a 12MB retina
// screenshot doesn't sit in /tmp and then fail at Read time. Matches read.ts's cap.
const MAX_CLIPBOARD_IMG_BYTES = 3_750_000;
// Only collapse pastes of >= this many lines into a [Pasted ~N lines] block.
// Short pastes (one-liners, 2-4 line snippets) inline as plain text so the
// model sees them verbatim and the user can read what they pasted in the
// input box. 5 lines is a sweet spot — long enough to skip multi-line code
// dumps and log tails, short enough that ordinary prose pastes still show
// inline.
const PASTE_COLLAPSE_LINE_THRESHOLD = 5;

const DISABLE_AUTO_WRAP = '\x1b[?7l';
const ENABLE_AUTO_WRAP = '\x1b[?7h';

function stripPasteMarkers(input: string): string {
  return input
    .replaceAll(BRACKETED_PASTE_START, '')
    .replaceAll(BRACKETED_PASTE_END, '');
}

function normalizeInputNewlines(input: string): string {
  return input.replace(/\r\n|\r|\n/g, '\n').replace(/\x1b/g, '');
}

interface PasteBlock {
  start: number;
  end: number;
  /** Decoded content. For text blocks this is the original text; for image
   * blocks it is the absolute path to the saved clipboard image. */
  content: string;
  kind: 'text' | 'image';
}

function encodePasteBlock(content: string): string {
  return `${PASTE_BLOCK_START}${Buffer.from(content, 'utf8').toString('base64')}${PASTE_BLOCK_END}`;
}

function encodeImageBlock(absolutePath: string): string {
  return `${IMG_BLOCK_START}${Buffer.from(absolutePath, 'utf8').toString('base64')}${IMG_BLOCK_END}`;
}

/**
 * Probe the clipboard for an image and return the input-block to splice in at
 * the cursor — an encoded `[IMG:…]` block on success, an inline
 * `[Image rejected: …]` notice if the image was found but unusable, or null
 * when there's no image. Shared by PromptTextInput's Ctrl+V path and VimInput
 * (which renders instead of PromptTextInput in vim mode).
 */
async function readClipboardImageInjection(): Promise<string | null> {
  const img = await tryReadClipboardImage();
  if (img && 'path' in img) return encodeImageBlock(img.path);
  if (img && 'error' in img) return `[Image rejected: ${img.error}] `;
  return null;
}

function decodeBlockPayload(token: string, startMarker: string, endMarker: string): string {
  if (!token.startsWith(startMarker) || !token.endsWith(endMarker)) return token;
  const payload = token.slice(startMarker.length, -endMarker.length);
  try {
    return Buffer.from(payload, 'base64').toString('utf8');
  } catch {
    return token;
  }
}

function findPasteBlocks(value: string): PasteBlock[] {
  const blocks: PasteBlock[] = [];
  let searchFrom = 0;

  // Scan for both text and image blocks in a single pass, taking whichever
  // starts earlier so they can be interleaved in any order in the input.
  while (searchFrom < value.length) {
    const textStart = value.indexOf(PASTE_BLOCK_START, searchFrom);
    const imgStart = value.indexOf(IMG_BLOCK_START, searchFrom);
    let kind: 'text' | 'image';
    let start: number;
    let startMarker: string;
    let endMarker: string;
    if (textStart < 0 && imgStart < 0) break;
    if (textStart < 0 || (imgStart >= 0 && imgStart < textStart)) {
      kind = 'image';
      start = imgStart;
      startMarker = IMG_BLOCK_START;
      endMarker = IMG_BLOCK_END;
    } else {
      kind = 'text';
      start = textStart;
      startMarker = PASTE_BLOCK_START;
      endMarker = PASTE_BLOCK_END;
    }
    const endIdx = value.indexOf(endMarker, start + startMarker.length);
    if (endIdx < 0) break;
    const end = endIdx + endMarker.length;
    blocks.push({
      start,
      end,
      kind,
      content: decodeBlockPayload(value.slice(start, end), startMarker, endMarker),
    });
    searchFrom = end;
  }

  return blocks;
}

function decodePromptValue(value: string): string {
  let decoded = '';
  let cursor = 0;

  for (const block of findPasteBlocks(value)) {
    // Image blocks decode to a bare filesystem path. Pad it with spaces so the
    // path stays a standalone token even when the user typed text flush against
    // the placeholder — otherwise `foo[Image]bar` → `foo/tmp/x.pngbar`, which
    // breaks both the vision-routing regex and the model's path parsing.
    const piece = block.kind === 'image' ? ` ${block.content} ` : block.content;
    decoded += value.slice(cursor, block.start) + piece;
    cursor = block.end;
  }

  return decoded + value.slice(cursor);
}

function promptValueForDisplay(value: string): string {
  let rendered = '';
  let cursor = 0;

  for (const block of findPasteBlocks(value)) {
    rendered += value.slice(cursor, block.start) + pasteSummary(block);
    cursor = block.end;
  }

  return rendered + value.slice(cursor);
}

/**
 * Read the system clipboard, and if it currently holds an image, save it to
 * a temp file and return the absolute path. Otherwise return null.
 *
 * Probed synchronously because it's only called on a paste event where the
 * user is actively waiting — the 30-100 ms shell-out is imperceptible. Bound
 * by a short timeout so a hung clipboard tool can never block the input loop.
 *
 * macOS: `pbpaste -Prefer image` writes the clipboard image to stdout (PNG
 * if available, otherwise nothing/text). Empty stdout means no image.
 * Linux: tries `wl-paste --type image/png` (Wayland) then `xclip -selection
 * clipboard -t image/png -o` (X11). The first one that returns non-empty
 * bytes wins.
 *
 * Files land in $TMPDIR/franklin-clip-<ts>.png. macOS scrubs /tmp on reboot
 * and most Linux distros sweep entries older than 10 days via tmpfiles.d, so
 * we deliberately do NOT add our own cleanup — the OS handles it.
 */
/**
 * Down-scale an oversize clipboard image so it fits under MAX_CLIPBOARD_IMG_BYTES
 * instead of being rejected. Reuses the same strategy as Read on a .png file
 * (`src/tools/read.ts`): long edge → 1280 px, JPEG q85 (mozjpeg), preserving
 * PNG when there's real transparency. Overwrites the original file in place.
 *
 * Best-effort: if sharp is missing or chokes, we return null and the caller
 * surfaces the original-size rejection rather than silently shipping a 12 MB
 * paste downstream.
 */
async function shrinkImageInPlace(filePath: string): Promise<{ from: number; to: number } | null> {
  try {
    const before = fs.statSync(filePath).size;
    const raw = fs.readFileSync(filePath);
    // See the note in src/tools/read.ts: sharp 0.35's default export is the
    // constructor, so the old namespace cast no longer type-checks.
    const { default: sharp } = await import('sharp');
    const meta = await sharp(raw, { failOn: 'none' }).metadata();
    let hasAlpha = false;
    if (meta.hasAlpha) {
      const stats = await sharp(raw, { failOn: 'none' }).stats();
      const alpha = stats.channels[stats.channels.length - 1];
      hasAlpha = alpha?.min !== undefined && alpha.min < 255;
    }
    const MAX_LONG_EDGE = 1280;
    const longEdge = Math.max(meta.width ?? 0, meta.height ?? 0);
    let pipeline = sharp(raw, { failOn: 'none' });
    if (longEdge > MAX_LONG_EDGE) {
      pipeline = pipeline.resize({
        width: meta.width && meta.width >= (meta.height ?? 0) ? MAX_LONG_EDGE : undefined,
        height: meta.height && meta.height > (meta.width ?? 0) ? MAX_LONG_EDGE : undefined,
        fit: 'inside',
        withoutEnlargement: true,
      });
    }
    const out = hasAlpha
      ? await pipeline.png({ compressionLevel: 9 }).toBuffer()
      : await pipeline.jpeg({ quality: 85, mozjpeg: true }).toBuffer();
    fs.writeFileSync(filePath, out);
    return { from: before, to: out.length };
  } catch {
    return null;
  }
}

async function tryReadClipboardImage(): Promise<{ path: string; bytes: number; resizedFrom?: number } | { error: string } | null> {
  const filename = `franklin-clip-${Date.now()}-${Math.floor(Math.random() * 1e6)}.png`;
  const out = path.join(os.tmpdir(), filename);

  if (process.platform === 'darwin') {
    // pbpaste does NOT stream image bytes (its -Prefer only takes txt/rtf/ps);
    // the supported path on macOS is AppleScript reading the clipboard as the
    // PNGf class and writing the bytes itself. Returns "ok" / "no" so we can
    // tell the difference between "no image on the clipboard" and "actual error".
    let result: string;
    try {
      result = execFileSync('osascript', [
        '-e', 'try',
        '-e', `set the_data to the clipboard as «class PNGf»`,
        '-e', `set fp to (open for access POSIX file "${out}" with write permission)`,
        '-e', 'write the_data to fp',
        '-e', 'close access fp',
        '-e', 'return "ok"',
        '-e', 'on error',
        '-e', 'return "no"',
        '-e', 'end try',
      ], { timeout: 1500, encoding: 'utf8' }).trim();
    } catch { return null; /* osascript missing or hung */ }
    if (result !== 'ok') return null;
  } else if (process.platform === 'linux') {
    // wl-paste / xclip both stream image bytes to stdout. Try Wayland first
    // (more common on modern distros), fall back to X11. Either may not be
    // installed — that's fine, we just fall through to the text paste path.
    let buf: Buffer | null = null;
    try {
      buf = execFileSync('wl-paste', ['--type', 'image/png'], { timeout: 1500, maxBuffer: 16 * 1024 * 1024 });
    } catch { /* try xclip next */ }
    if (!buf || buf.length === 0) {
      try {
        buf = execFileSync('xclip', ['-selection', 'clipboard', '-t', 'image/png', '-o'], { timeout: 1500, maxBuffer: 16 * 1024 * 1024 });
      } catch { return null; }
    }
    if (!buf || buf.length === 0) return null;
    try { fs.writeFileSync(out, buf); } catch (err) { return { error: `Failed to save clipboard image: ${(err as Error).message}` }; }
  } else {
    return null; // Windows / others not supported yet.
  }

  // Stat + magic-byte check. Cleans up the file if it's not a real image —
  // belt-and-suspenders against osascript writing a weird non-PNG payload, or
  // the clipboard tool returning something that isn't actually an image.
  let stat: fs.Stats;
  try { stat = fs.statSync(out); } catch { return null; }
  if (stat.size === 0) { try { fs.unlinkSync(out); } catch { /* ok */ } return null; }
  let resizedFrom: number | undefined;
  if (stat.size > MAX_CLIPBOARD_IMG_BYTES) {
    // Auto-shrink instead of hard-rejecting — Claude Code went through the
    // same iteration after users hit "Image too large" on retina screenshots.
    const r = await shrinkImageInPlace(out);
    if (!r) {
      try { fs.unlinkSync(out); } catch { /* ok */ }
      return { error: `Image too large (${(stat.size / 1_000_000).toFixed(1)}MB) and could not be resized. Crop or re-save smaller.` };
    }
    resizedFrom = r.from;
    // Re-stat for the post-resize size we'll show in the placeholder.
    try { stat = fs.statSync(out); } catch { return null; }
    if (stat.size > MAX_CLIPBOARD_IMG_BYTES) {
      // Defensive: if the resize somehow didn't bring it under the cap (highly
      // unusual at 1280px JPEG q85), bail rather than ship an oversize payload.
      try { fs.unlinkSync(out); } catch { /* ok */ }
      return { error: `Image still ${(stat.size / 1_000_000).toFixed(1)}MB after resize. Crop manually.` };
    }
  }
  try {
    const head = fs.readFileSync(out, { encoding: null }).subarray(0, 4);
    const isPng = head[0] === 0x89 && head[1] === 0x50 && head[2] === 0x4e && head[3] === 0x47;
    const isJpeg = head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff;
    if (!isPng && !isJpeg) { try { fs.unlinkSync(out); } catch { /* ok */ } return null; }
  } catch { return null; }

  return { path: out, bytes: stat.size, resizedFrom };
}

function pasteSummary(block: { content: string; kind: 'text' | 'image' }): string {
  if (block.kind === 'image') {
    // content is the absolute path; show the basename + size hint so the user
    // can tell which image they pasted when they have several.
    let sizeLabel = '';
    try {
      const stat = fs.statSync(block.content);
      sizeLabel = stat.size >= 1024
        ? ` ${(stat.size / 1024).toFixed(0)}KB`
        : ` ${stat.size}B`;
    } catch { /* file gone? show without size */ }
    return `[Image${sizeLabel}]`;
  }
  const lines = block.content.length === 0 ? 0 : block.content.split('\n').length;
  const lineLabel = lines > 1 ? `~${lines} lines` : '~1 line';
  return `[Pasted ${lineLabel}]`;
}

function renderInputValue(value: string, cursorOffset: number, focused: boolean): string {
  const blocks = findPasteBlocks(value);
  if (blocks.length > 0) {
    let rendered = '';
    let cursor = 0;

    for (const block of blocks) {
      rendered += renderPlainInputSegment(value.slice(cursor, block.start), cursorOffset - cursor, focused && cursorOffset >= cursor && cursorOffset <= block.start);
      if (focused && cursorOffset === block.start) rendered += chalk.inverse(' ');
      rendered += chalk.hex(USER_PROMPT_COLOR).bold(pasteSummary(block));
      if (focused && cursorOffset === block.end) rendered += chalk.inverse(' ');
      cursor = block.end;
    }

    rendered += renderPlainInputSegment(value.slice(cursor), cursorOffset - cursor, focused && cursorOffset >= cursor);
    return rendered || (focused ? chalk.inverse(' ') : '');
  }

  return renderPlainInputSegment(value, cursorOffset, focused);
}

function renderPlainInputSegment(value: string, cursorOffset: number, focused: boolean): string {
  const displayValue = value.replace(/\r\n|\r|\n/g, ' ');
  if (!focused) return displayValue;

  const safeCursor = Math.max(0, Math.min(cursorOffset, displayValue.length));
  if (displayValue.length === 0) return chalk.inverse(' ');

  const before = displayValue.slice(0, safeCursor);
  const current = displayValue[safeCursor] ?? ' ';
  const after = displayValue.slice(safeCursor + (safeCursor < displayValue.length ? 1 : 0));
  return before + chalk.inverse(current) + after;
}

export function PromptTextInput({ value, onChange, onSubmit, placeholder = '', focus = true }: {
  value: string;
  onChange: (value: string) => void;
  onSubmit: (value: string) => void;
  placeholder?: string;
  focus?: boolean;
}) {
  const [cursorOffset, setCursorOffset] = useState(value.length);
  const valueRef = useRef(value);
  const cursorOffsetRef = useRef(value.length);
  const pasteActiveRef = useRef(false);
  const pasteBufferRef = useRef('');

  useEffect(() => {
    // A value this component did not type (Tab completion, history recall)
    // puts the cursor at the end, so the next keystroke appends instead of
    // landing inside the replaced text.
    const external = value !== valueRef.current;
    valueRef.current = value;
    setCursorOffset((offset) => {
      const nextOffset = external ? value.length : Math.min(offset, value.length);
      cursorOffsetRef.current = nextOffset;
      return nextOffset;
    });
  }, [value]);

  const updateValue = useCallback((nextValue: string, nextCursorOffset: number) => {
    valueRef.current = nextValue;
    cursorOffsetRef.current = Math.max(0, Math.min(nextCursorOffset, nextValue.length));
    onChange(nextValue);
    setCursorOffset(cursorOffsetRef.current);
  }, [onChange]);

  const insertClipboardImageAt = useCallback((insertAt: number) => {
    readClipboardImageInjection().then((injected) => {
      if (!injected) return; // no image on clipboard — nothing to do
      const cur = valueRef.current;
      const at = Math.min(insertAt, cur.length);
      updateValue(cur.slice(0, at) + injected + cur.slice(at), at + injected.length);
    }).catch(() => { /* best-effort */ });
  }, [updateValue]);

  useInput((input, key) => {
    if (!focus || isSgrMouseEvent(input)) return;

    const currentValue = valueRef.current;
    const currentCursorOffset = cursorOffsetRef.current;
    const pasteBlockBeforeCursor = findPasteBlocks(currentValue).find((block) => block.end === currentCursorOffset);
    const pasteBlockAfterCursor = findPasteBlocks(currentValue).find((block) => block.start === currentCursorOffset);

    const hasPasteStart = input.includes(BRACKETED_PASTE_START);
    const hasPasteEnd = input.includes(BRACKETED_PASTE_END);
    const isPasting = pasteActiveRef.current || hasPasteStart;

    if (hasPasteStart && !pasteActiveRef.current) {
      pasteActiveRef.current = true;
      pasteBufferRef.current = '';
    }

    if (key.return && !isPasting) {
      onSubmit(currentValue);
      return;
    }

    if (key.home || (key.ctrl && input === 'a')) {
      cursorOffsetRef.current = 0;
      setCursorOffset(0);
      return;
    }

    if (key.end || (key.ctrl && input === 'e')) {
      cursorOffsetRef.current = currentValue.length;
      setCursorOffset(currentValue.length);
      return;
    }

    if (key.leftArrow) {
      const previousBlock = findPasteBlocks(currentValue).find((block) => block.end === currentCursorOffset);
      const nextOffset = previousBlock ? previousBlock.start : Math.max(0, currentCursorOffset - 1);
      cursorOffsetRef.current = nextOffset;
      setCursorOffset(nextOffset);
      return;
    }

    if (key.rightArrow) {
      const nextBlock = findPasteBlocks(currentValue).find((block) => block.start === currentCursorOffset);
      const nextOffset = nextBlock ? nextBlock.end : Math.min(currentValue.length, currentCursorOffset + 1);
      cursorOffsetRef.current = nextOffset;
      setCursorOffset(nextOffset);
      return;
    }

    if (key.backspace || key.delete) {
      if (key.backspace && pasteBlockBeforeCursor) {
        updateValue(currentValue.slice(0, pasteBlockBeforeCursor.start) + currentValue.slice(pasteBlockBeforeCursor.end), pasteBlockBeforeCursor.start);
        return;
      }

      if (key.delete && pasteBlockAfterCursor) {
        updateValue(currentValue.slice(0, pasteBlockAfterCursor.start) + currentValue.slice(pasteBlockAfterCursor.end), pasteBlockAfterCursor.start);
        return;
      }

      if (currentCursorOffset > 0) {
        updateValue(
          currentValue.slice(0, currentCursorOffset - 1) + currentValue.slice(currentCursorOffset),
          currentCursorOffset - 1,
        );
      }
      return;
    }

    // Some Linux terminals do not emit a bracketed-paste event for image-only
    // clipboard contents. Ctrl+V gives users a raw-key fallback that probes the
    // same clipboard image path without relying on terminal paste behavior.
    if (key.ctrl && input === 'v') {
      insertClipboardImageAt(currentCursorOffset);
      return;
    }

    if (key.upArrow || key.downArrow || key.tab || key.ctrl || key.meta) return;

    let text = normalizeInputNewlines(stripPasteMarkers(input));
    if (key.return && isPasting) text = '\n';

    if (isPasting) {
      pasteBufferRef.current += text;

      if (!hasPasteEnd) return;

      const buffered = pasteBufferRef.current;
      pasteBufferRef.current = '';
      pasteActiveRef.current = false;

      // Image-paste detection. Cmd+V on a clipboard image arrives as an empty
      // bracketed paste on macOS Terminal/iTerm2; several Linux terminals
      // instead emit a filename, a `file://` URI, or the raw image header
      // alongside it (3.25.0 only probed on an empty buffer, so those Linux
      // shapes silently dropped the image — fixed in #77). We probe the system
      // clipboard for an image only when the buffer *looks* like one of those
      // stubs; genuine text is inserted synchronously below so the common
      // paste path never waits on the async osascript / xclip / wl-paste
      // shell-out (30-100 ms, but a cold spawn can be more).
      const insertAt = currentCursorOffset;
      const insertPastedText = (buf: string, baseOffset: number) => {
        if (buf.length === 0) return;
        const lineCount = buf.split('\n').length;
        const textToInsert = lineCount >= PASTE_COLLAPSE_LINE_THRESHOLD
          ? encodePasteBlock(buf)
          : buf;
        const cur = valueRef.current;
        const at = Math.min(baseOffset, cur.length);
        updateValue(cur.slice(0, at) + textToInsert + cur.slice(at), at + textToInsert.length);
      };

      if (looksLikeImagePasteStub(buffered)) {
        // The probe is async; the handler returns now and updateValue happens
        // when the Promise resolves. insertAt (captured above) pins the result
        // to where the user pasted even if the cursor moved meanwhile.
        tryReadClipboardImage().then((img) => {
          if (img && 'path' in img) {
            // Image wins — drop the bracketed-paste buffer (the terminal stub).
            const injected = encodeImageBlock(img.path);
            const cur = valueRef.current;
            const at = Math.min(insertAt, cur.length);
            updateValue(cur.slice(0, at) + injected + cur.slice(at), at + injected.length);
            return;
          }
          if (img && 'error' in img) {
            const injected = `[Image rejected: ${img.error}] `;
            const cur = valueRef.current;
            const at = Math.min(insertAt, cur.length);
            updateValue(cur.slice(0, at) + injected + cur.slice(at), at + injected.length);
            return;
          }
          // No image after all — the stub was literal text (e.g. a lone
          // "photo.png" the user actually typed). Insert it as text.
          insertPastedText(buffered, insertAt);
        }).catch(() => {
          // Probe failed unexpectedly — don't lose the paste; insert as text.
          insertPastedText(buffered, insertAt);
        });
        return;
      }

      // Genuine text paste — insert synchronously, no clipboard probe.
      insertPastedText(buffered, currentCursorOffset);
      return;
    }

    if (!text) {
      if (hasPasteEnd) pasteActiveRef.current = false;
      return;
    }

    updateValue(
      currentValue.slice(0, currentCursorOffset) + text + currentValue.slice(currentCursorOffset),
      currentCursorOffset + text.length,
    );

    if (hasPasteEnd) pasteActiveRef.current = false;
  }, { isActive: focus });

  const rendered = value.length > 0
    ? renderInputValue(value, cursorOffset, focus)
    : (focus && placeholder ? chalk.inverse(placeholder[0]) + chalk.grey(placeholder.slice(1)) : chalk.grey(placeholder));

  return <Text>{rendered}</Text>;
}

function formatUserPromptForDisplay(value: string): string {
  return `❯ ${promptValueForDisplay(value)}`;
}

function disableTerminalAutoWrap(): (() => void) | undefined {
  if (!process.stdout.isTTY) return undefined;

  let restored = false;
  const restore = () => {
    if (restored || !process.stdout.writable) return;
    restored = true;
    process.stdout.write(ENABLE_AUTO_WRAP);
  };

  process.stdout.write(DISABLE_AUTO_WRAP);
  process.once('exit', restore);

  return () => {
    process.off('exit', restore);
    restore();
  };
}

function enableTranscriptMouseScroll(): (() => void) | undefined {
  if (!process.stdin.isTTY || !process.stdout.isTTY) return undefined;
  // Mouse reporting makes the terminal hand wheel events to Franklin, but it
  // also suspends plain click-drag selection (Shift/Option-drag still works).
  // FRANKLIN_MOUSE=0 opts out entirely; PgUp/PgDn keep scrolling the chat.
  // Clear any tracking a crashed earlier process left on, even when opted
  // out, or its reports would arrive as typed garbage.
  forceDisableMouseTracking();
  if (process.env.FRANKLIN_MOUSE === '0') return undefined;

  const disable = '\x1b[?1006l\x1b[?1000l';
  let restored = false;
  const restore = () => {
    if (restored || !process.stdout.writable) return;
    restored = true;
    process.stdout.write(disable);
  };

  // SGR mouse reporting sends wheel events to Franklin instead of asking the
  // terminal to scroll the shell's primary-screen history.
  process.stdout.write('\x1b[?1000h\x1b[?1006h');
  process.once('exit', restore);
  return () => {
    process.off('exit', restore);
    restore();
  };
}

/** /help text, committed to the transcript so it scrolls like chat. */
function buildHelpNote(): string {
  const cmd = (name: string, desc: string) => `  ${chalk.cyan(name)}${desc}`;
  return [
    chalk.bold('Commands'),
    '',
    cmd('/model', ' [name]  Switch model (picker if no name)'),
    cmd('/wallet', '        Show wallet address & balance'),
    cmd('/cost', '          Session cost & savings'),
    cmd('/retry', '         Retry the last prompt'),
    cmd('/compact', '       Compress conversation history'),
    chalk.dim('  ── Coding ──'),
    cmd('/test', '          Run tests'),
    cmd('/fix', '           Fix last error'),
    cmd('/review', '        Code review'),
    cmd('/explain', ' file  Explain code'),
    cmd('/search', ' query  Search codebase'),
    cmd('/session-search', ' q  Search past sessions'),
    cmd('/refactor', ' desc Refactor code'),
    cmd('/scaffold', ' desc Generate boilerplate'),
    chalk.dim('  ── Git ──'),
    cmd('/commit', '        Commit changes'),
    cmd('/push', '          Push to remote'),
    cmd('/pr', '            Create pull request'),
    cmd('/status', '        Git status'),
    cmd('/diff', '          Git diff'),
    cmd('/log', '           Git log'),
    cmd('/branch', ' [name] Branches'),
    cmd('/stash', '         Stash changes'),
    cmd('/undo', '          Undo last commit'),
    chalk.dim('  ── Analysis ──'),
    cmd('/security', '      Security audit'),
    cmd('/lint', '          Quality check'),
    cmd('/optimize', '      Performance check'),
    cmd('/todo', '          Find TODOs'),
    cmd('/deps', '          Dependencies'),
    cmd('/clean', '         Dead code removal'),
    cmd('/context', '       Session info (model, tokens, mode)'),
    cmd('/plan', '          Enter plan mode (read-only tools)'),
    cmd('/execute', '       Exit plan mode (enable all tools)'),
    cmd('/sessions', '      List saved sessions'),
    cmd('/resume', ' id     Resume a saved session'),
    cmd('/clear', '         Clear conversation history'),
    cmd('/doctor', '        Diagnose setup issues'),
    cmd('/vim', '           Toggle Vim input mode'),
    cmd('/help', '          This help'),
    cmd('/exit', '          Quit'),
    '',
    chalk.dim('  Shortcuts: sonnet, opus, gpt, gemini, deepseek, flash, free, r1, o4, nano, mini, haiku'),
  ].join('\n');
}

function isSgrMouseEvent(input: string): boolean {
  return isSgrMouseInput(input);
}

function enableBracketedPaste(): (() => void) | undefined {
  if (!process.stdout.isTTY) return undefined;

  let restored = false;
  const restore = () => {
    if (restored || !process.stdout.writable) return;
    restored = true;
    process.stdout.write(DISABLE_BRACKETED_PASTE);
  };

  process.stdout.write(ENABLE_BRACKETED_PASTE);
  process.once('exit', restore);

  return () => {
    process.off('exit', restore);
    restore();
  };
}

// Subscribe to terminal resize so React re-renders with fresh dimensions.
// Without this, useStdout() returns a stable ref and children that read
// stdout.columns on each render still need React to re-execute them — which
// only happens if some state changes. stdout.on('resize') → setState does that.
function useTerminalSize() {
  const { stdout } = useStdout();
  const [size, setSize] = useState(() => ({
    cols: stdout?.columns ?? 80,
    rows: stdout?.rows ?? 24,
  }));
  useEffect(() => {
    if (!stdout) return;
    const onResize = () => setSize({
      cols: stdout.columns ?? 80,
      rows: stdout.rows ?? 24,
    });
    stdout.on('resize', onResize);
    return () => { stdout.off('resize', onResize); };
  }, [stdout]);
  return size;
}

function InputBox({ input, setInput, onSubmit, model, balance, chain, walletTail, sessionCost, queued, queuedCount, focused, busy, awaitingApproval, awaitingAnswer, contextPct, vimMode, onVimModeChange, placeholderOverride }: {
  input: string;
  setInput: (v: string) => void;
  onSubmit: (v: string) => void;
  model: string;
  balance: string;
  /** 'base' | 'solana' — shown next to the balance so users with wallets on both chains can tell which one they're seeing. */
  chain?: string;
  /** Last 4 chars of the wallet address — disambiguates installations on the same chain. */
  walletTail?: string;
  sessionCost: number;
  queued?: string;
  queuedCount?: number;
  focused?: boolean;
  busy?: boolean;
  /** True when a Permission required dialog is up — input box swaps its
   *  spinner+placeholder for an unmissable "approve above" pointer so users
   *  in another window don't see "Working..." and assume the agent is busy. */
  awaitingApproval?: boolean;
  /** True when an AskUser dialog is up. Same idea, different wording. */
  awaitingAnswer?: boolean;
  contextPct?: number;
  vimMode?: boolean;
  onVimModeChange?: (mode: VimMode) => void;
  placeholderOverride?: string;
}) {
  const { cols } = useTerminalSize();
  // Avoid drawing right up to the terminal edge. Several terminals auto-wrap
  // a full-width border glyph onto the next row, which leaves "ghost" top
  // borders behind on re-render after errors / status changes.
  const boxWidth = Math.max(20, cols - 2);

  // Awaiting-input states beat "Working..." — the agent isn't busy, it's
  // blocked on the user. Saying "Working..." here while a permission dialog
  // sits in the scrollback above is exactly how users miss it (verified
  // 2026-05-04 from a real screenshot — "Working..." spinner kept turning
  // while the agent waited on a Bash approval).
  const placeholder = placeholderOverride ?? (awaitingApproval
    ? '⚠  Approval needed — press [y]/[a]/[n] in the prompt above'
    : awaitingAnswer
    ? '⚠  Question above — type your answer'
    : busy
    ? (queued
        ? `⏎ ${queuedCount ?? 1} queued: ${queued.slice(0, 40)}`
        : 'Working...')
    : 'Type a message...');

  // Color the input-box border to match the urgency. Awaiting-user states
  // get a bright yellow border so the focal point physically moves down to
  // the input field, even peripheral vision picks it up.
  const borderColor = awaitingApproval || awaitingAnswer ? 'yellow' : undefined;
  const showSpinner = busy && !input && !awaitingApproval && !awaitingAnswer;
  const leadingGlyph = (awaitingApproval || awaitingAnswer)
    ? <Text color="yellow" bold>⚠ </Text>
    : (showSpinner ? <Text color="yellow"><Spinner type="dots" /> </Text> : null);

  return (
    <Box flexDirection="column" marginTop={1}>
      <Box borderStyle="round" borderColor={borderColor} borderDimColor={!borderColor} paddingX={1} width={boxWidth}>
        {leadingGlyph}
        <Box flexGrow={1}>
          {vimMode ? (
            <VimInput
              value={input}
              onChange={setInput}
              onSubmit={onSubmit}
              placeholder={placeholder}
              focus={focused !== false}
              showMode={true}
              onModeChange={onVimModeChange}
              onClipboardImage={readClipboardImageInjection}
            />
          ) : (
            <PromptTextInput
              value={input}
              onChange={setInput}
              onSubmit={onSubmit}
              placeholder={placeholder}
              focus={focused !== false}
            />
          )}
        </Box>
      </Box>
      <Box marginLeft={2}>
        <Text dimColor>
          {busy ? <Text color="yellow"><Spinner type="dots" /></Text> : null}
          {busy ? ' ' : ''}{shortModelName(model)}  ·  {(() => {
            // Color the balance by funding state. Real session 2026-05-04
            // had a user staring at "$0.08 USDC" in dim text wondering
            // whether it meant "out of money" or "wrong chain". Make
            // low/critical balances unmistakable. Thresholds match the
            // ~$0.10 / ~$0.50 ranges where a typical Opus turn ($0.08–
            // $0.15) tips over: <$0.50 = red bold + low hint;
            // <$1.00 = yellow; otherwise plain dim.
            const m = balance.match(/\$([\d.]+)/);
            const num = m ? parseFloat(m[1]) : null;
            if (num !== null && num < 0.50) {
              return <><Text color="red" bold>{balance}</Text><Text color="red"> ⚠ low — deposit: franklin panel --open wallet, or /model free</Text></>;
            }
            if (num !== null && num < 1.00) {
              return <Text color="yellow">{balance}</Text>;
            }
            return balance;
          })()}
          {chain ? <Text>  ·  <Text color="magenta">{chain}</Text>{walletTail ? <Text dimColor>:{walletTail}</Text> : ''}</Text> : ''}
          {sessionCost > 0.00001 ? <Text color="yellow">  -${sessionCost.toFixed(4)}</Text> : ''}
          {contextPct !== undefined && contextPct > 0 ? (() => {
            // Visual context bar: ▓▓▓▓▓▓░░░░ 75%
            const filled = Math.round(contextPct / 10);
            const empty = 10 - filled;
            const barColor = contextPct > 85 ? 'red' : contextPct > 70 ? 'yellow' : 'green';
            return (
              <Text>
                {'  '}
                <Text color={barColor}>{'▓'.repeat(filled)}</Text>
                <Text dimColor>{'░'.repeat(empty)}</Text>
                <Text color={barColor}>{' '}{contextPct}%</Text>
              </Text>
            );
          })() : null}
          {(queuedCount ?? 0) > 0 ? <Text color="cyan">  ·  {queuedCount} queued</Text> : null}
          {'  ·  esc'}
        </Text>
      </Box>
    </Box>
  );
}

function formatAgentErrorForDisplay(error: string): string {
  const lines = error.split('\n').map((line) => line.trim()).filter(Boolean);
  const tipIndex = lines.findIndex((line) => /^tip:/i.test(line));
  const mainLines = tipIndex >= 0 ? lines.slice(0, tipIndex) : lines;
  const tipLines = tipIndex >= 0 ? lines.slice(tipIndex) : [];

  let main = mainLines.join(' ').replace(/\s+/g, ' ').trim();
  let tip = tipLines.join(' ').replace(/\s+/g, ' ').trim();

  const labelMatch = /^\[([^\]]+)\]\s*/.exec(main);
  const label = labelMatch?.[1];
  if (labelMatch) main = main.slice(labelMatch[0].length).trim();
  if (tip) tip = tip.replace(/^tip:\s*/i, '');

  const out = ['**Request failed**'];
  if (label) out.push(`- Type: ${label}`);
  if (main) out.push(`- Message: ${main}`);
  if (tip) out.push(`- Tip: ${tip}`);
  return out.join('\n');
}

function fitPickerText(value: string, width: number): string {
  if (value.length <= width) return value.padEnd(width);
  if (width <= 1) return value.slice(0, width);
  return `${value.slice(0, width - 1)}…`;
}

// Picker model list is imported from ./model-picker.js (single source of truth
// for curation). PICKER_CATEGORIES is the static editorial list, used as the
// initial paint and the offline fallback; getPickerCategories() reconciles the
// curated list against the live gateway catalog. Ctrl+A expands the picker via
// getExpandedPickerCategories() to show every live chat model grouped by
// provider.

interface ToolStatus {
  name: string;
  startTime: number;
  done: boolean;
  error: boolean;
  preview: string;    // input preview (command/path) shown in spinner
  liveOutput: string; // latest output line while running
  liveLines: string[]; // accumulated output lines (last 5) for multi-line display
  elapsed: number;
  fullOutput: string; // complete tool output for expandable display
  diff?: { file: string; oldLines: string[]; newLines: string[]; count: number }; // structured diff for Edit
  expanded: boolean;  // whether this tool result is expanded (shows full output)
}

type UIMode = 'input' | 'model-picker';

interface PermissionRequest {
  toolName: string;
  description: string;
  resolve: (result: 'yes' | 'no' | 'always') => void;
}

interface AskUserRequest {
  question: string;
  options?: string[];
  resolve: (answer: string) => void;
}

type StatusTone = 'success' | 'warning' | 'error';

// ─── Main App ──────────────────────────────────────────────────────────────

interface AppProps {
  version: string;
  /** Startup notices (wallet, dashboard, update hint) shown under the banner. */
  startupNotes?: string[];
  initialModel: string;
  workDir: string;
  walletAddress: string;
  walletBalance: string;
  initialTranscript?: Array<{ role: 'user' | 'assistant'; text: string }>;
  startWithPicker?: boolean;
  chain: string;
  onSubmit: (input: string) => void;
  onModelChange: (model: string, reason?: 'user' | 'system') => void;
  onAbort: () => void;
  onExit: () => void;
}

function RunCodeApp({
  version, startupNotes, initialModel, workDir, walletAddress, walletBalance, chain,
  initialTranscript, startWithPicker, onSubmit, onModelChange, onAbort, onExit,
}: AppProps) {
  const { exit } = useApp();
  // Track terminal rows so we can cap the dynamic-region height. Ink wipes the
  // terminal scrollback (via ansiEscapes.clearTerminal → \x1b[3J) whenever the
  // dynamic output exceeds rows, so any tall live region (streaming text,
  // model picker) must be windowed to preserve "scroll to the start" history.
  const { cols: termCols, rows: termRows } = useTerminalSize();
  const bannerLines = useMemo(
    // Keep the established banner artwork, but treat it as the first lines
    // of chat history so it scrolls away naturally as the conversation grows.
    () => getBannerLines(version, { columns: termCols, rows: termRows, isTTY: true }),
    [version, termCols, termRows],
  );
  const [input, setInput] = useState('');
  // Installed skills join the slash menu. They are re-read each time the
  // agent goes idle (the loop reloads them per input the same way), so a
  // skill installed mid-session shows up without a restart.
  const [skillsEpoch, setSkillsEpoch] = useState(0);
  const menuSkills = useMemo<SlashSkillInfo[]>(() => {
    try {
      return loadAllSkills(workDir).registry.list().map(l => ({
        name: l.skill.name, description: l.skill.description, hidden: l.skill.hidden,
      }));
    } catch {
      return [];
    }
  }, [workDir, skillsEpoch]);
  const slashCommands = useMemo(() => listSlashCommands(menuSkills), [menuSkills]);
  const slashMenuState = useMemo(() => slashMenu(input, slashCommands), [input, slashCommands]);
  const [slashSuggestionIdx, setSlashSuggestionIdx] = useState(0);
  const [streamText, setStreamText] = useState('');
  const [thinking, setThinking] = useState(false);
  const [waiting, setWaiting] = useState(false);
  const [tools, setTools] = useState<Map<string, ToolStatus>>(new Map());
  // Completed tool results retained for the in-app conversation viewport.
  const [completedTools, setCompletedTools] = useState<Array<ToolStatus & { key: string }>>([]);
  // Last completed tool — shown in dynamic area so it can be expanded/collapsed with Tab
  const [expandableTool, setExpandableTool] = useState<(ToolStatus & { key: string }) | null>(null);
  // Full responses retained for Franklin's scrollable conversation viewport.
  // The UI lives in the alternate screen, so this list IS the visible history:
  // entries past TRANSCRIPT_ENTRY_CAP drop out of the viewport (they remain in
  // the session file and come back with --continue / --resume).
  const [committedResponses, setCommittedResponses] = useState<TranscriptMessage[]>(() =>
    (initialTranscript ?? []).slice(-TRANSCRIPT_ENTRY_CAP).map((entry, idx) => ({
      key: `${entry.role === 'user' ? 'user' : 'resume'}-${idx}`,
      text: entry.text,
      tokens: { input: 0, output: 0, calls: 0 },
      cost: 0,
    }))
  );
  const appendTranscript = useCallback((entry: TranscriptMessage) => {
    setCommittedResponses(rs => {
      // Idempotent by key: commitToolResult runs inside setExpandableTool's
      // updater, which React may invoke more than once for one update.
      if (rs.some(r => r.key === entry.key)) return rs;
      const next = [...rs, entry];
      return next.length > TRANSCRIPT_ENTRY_CAP ? next.slice(-TRANSCRIPT_ENTRY_CAP) : next;
    });
  }, []);
  const startupNoteRows = useMemo(
    () => (startupNotes ?? []).flatMap(line => wrapForTerminal(line, Math.max(20, termCols - 2))),
    [startupNotes, termCols],
  );
  const transcriptRows = useMemo<TranscriptRow[]>(
    () => [
      // Banner rows keep their art intact (truncated, never re-wrapped).
      ...bannerLines.map((text, index) => ({ key: `banner:${index}`, text })),
      ...startupNoteRows.map((text, index) => ({ key: `startup:${index}`, text })),
      ...buildTranscriptRows(committedResponses, termCols, { userColor: USER_PROMPT_COLOR }),
    ],
    [bannerLines, startupNoteRows, committedResponses, termCols],
  );
  // Short preview of latest response shown in dynamic area (last ~5 lines, cleared on next turn)
  const [responsePreview, setResponsePreview] = useState('');
  const [currentModel, setCurrentModel] = useState(initialModel || PICKER_MODELS_FLAT[0].id);
  // Gateway-reconciled picker list. Seeded with the static curation so the
  // first paint is instant and an offline session still gets a usable picker;
  // replaced by the hydrated list once the catalog fetch lands.
  const [pickerCats, setPickerCats] = useState<ModelCategory[]>(PICKER_CATEGORIES);
  const [pickerMoreCount, setPickerMoreCount] = useState(0);
  const [pickerExpanded, setPickerExpanded] = useState(false);
  const pickerFlat = useMemo(() => pickerCats.flatMap(c => c.models), [pickerCats]);
  // Track the live model without re-firing the hydration effect on every model
  // change — the effect should run when the picker opens, not when the model
  // switches, but it still needs the current id to re-anchor the cursor.
  const currentModelRef = useRef(initialModel);
  const [ready, setReady] = useState(!startWithPicker);
  const [mode, setMode] = useState<UIMode>(startWithPicker ? 'model-picker' : 'input');
  useEffect(() => { if (ready) setSkillsEpoch(n => n + 1); }, [ready]);
  const [pickerIdx, setPickerIdx] = useState(0);
  const [statusMsg, setStatusMsg] = useState('');
  const [statusTone, setStatusTone] = useState<StatusTone>('success');
  const [turnTokens, setTurnTokens] = useState({ input: 0, output: 0, calls: 0 });
  const [contextPct, setContextPct] = useState(0);
  const [totalCost, setTotalCost] = useState(0);
  const [showWallet, setShowWallet] = useState(false);
  const [vimEnabled, setVimEnabled] = useState(false);
  const [currentVimMode, setCurrentVimMode] = useState<VimMode>('insert');
  const [balance, setBalance] = useState(walletBalance);
  // Parse the fetched balance to a number so we can compute live balance = fetchedBalance - sessionCost.
  // costAtLastFetch tracks totalCost when balance was last fetched, to avoid double-subtracting.
  const parseBalanceNum = (s: string): number | null => {
    const m = s.match(/\$([\d.]+)/);
    return m ? parseFloat(m[1]) : null;
  };
  const [baseBalanceNum, setBaseBalanceNum] = useState<number | null>(() => parseBalanceNum(walletBalance));
  const [costAtLastFetch, setCostAtLastFetch] = useState(0);
  const costAtLastFetchRef = useRef(0);
  const baseBalanceNumRef = useRef<number | null>(parseBalanceNum(walletBalance));
  const [thinkingText, setThinkingText] = useState('');
  const [lastPrompt, setLastPrompt] = useState('');
  const [inputHistory, setInputHistory] = useState<string[]>([]);
  const [historyIdx, setHistoryIdx] = useState(-1);
  const [transcriptScrollFromBottom, setTranscriptScrollFromBottom] = useState(0);
  // Measured height of the transcript viewport. It shrinks while dialogs or
  // streaming text take room, so scroll limits and page size follow it.
  const transcriptBoxRef = useRef<DOMElement>(null);
  const transcriptMetrics = useBoxMetrics(transcriptBoxRef);
  // The composer grows with a long, wrapped draft; budget its real height.
  const composerBoxRef = useRef<DOMElement>(null);
  const composerMetrics = useBoxMetrics(composerBoxRef);
  const transcriptVisibleRows = transcriptMetrics.hasMeasured && transcriptMetrics.height > 0
    ? transcriptMetrics.height
    : Math.max(1, termRows - 5);
  // Top offset into the open permission / ask-user dialog body.
  const [dialogScroll, setDialogScroll] = useState(0);
  const dialogMaxOffsetRef = useRef(0);
  const dialogPageRowsRef = useRef(1);
  const [permissionRequest, setPermissionRequest] = useState<PermissionRequest | null>(null);
  const [askUserRequest, setAskUserRequest] = useState<AskUserRequest | null>(null);
  // Every new dialog opens scrolled to its first line.
  useEffect(() => { setDialogScroll(0); }, [permissionRequest, askUserRequest]);
  // Scroll position is counted from the bottom. When rows are appended while
  // the user is reading back (tool results mid-turn), grow the offset by the
  // same amount so the text under their eyes stays put. Committing a reply or
  // submitting a prompt resets it to 0 first, which still snaps to the end.
  const prevTranscriptRowCountRef = useRef(transcriptRows.length);
  useEffect(() => {
    const grew = transcriptRows.length - prevTranscriptRowCountRef.current;
    prevTranscriptRowCountRef.current = transcriptRows.length;
    // Rows can also shrink (wider terminal re-wraps, the entry cap trims old
    // entries): pull the offset back with them. The viewport itself grows when
    // the live area empties at the end of a turn. Either way keep the offset in
    // range, or a stale one pins a short window to the bottom of a tall box.
    const maxOffset = Math.max(0, transcriptRows.length - transcriptVisibleRows);
    setTranscriptScrollFromBottom(offset => (offset > 0 ? Math.min(maxOffset, Math.max(0, offset + grew)) : 0));
  }, [transcriptRows.length, transcriptVisibleRows]);
  const [askUserInput, setAskUserInput] = useState('');

  useEffect(() => { setSlashSuggestionIdx(0); }, [input]);

  // Ring the terminal bell exactly once when a permission/askUser dialog
  // first appears. Helpful when the user has Franklin in a background
  // tab and the agent stops to ask for approval — verified 2026-05-04
  // from a real screenshot where the user missed the dialog because the
  // input box still read "Working...". Opt-out via FRANKLIN_NO_BELL=1.
  // Single sync point for currentModelRef — cheaper to keep correct than
  // updating the ref at every setCurrentModel call site.
  useEffect(() => { currentModelRef.current = currentModel; }, [currentModel]);

  // Reconcile the picker against the live gateway catalog whenever it opens —
  // covers both /model with no args and --model-picker startup. Runs in the
  // background: the picker has already painted from the static curation (or the
  // 5-min cached catalog), so a slow gateway delays nothing. gateway-models.ts
  // dedupes concurrent fetches and serves stale-on-error, so re-opening the
  // picker is cheap and an offline session simply keeps the static list.
  useEffect(() => {
    if (mode !== 'model-picker') return;
    let cancelled = false;
    void (pickerExpanded ? getExpandedPickerCategories() : getPickerCategories())
      .then(({ categories, moreCount, live }) => {
        if (cancelled || !live) return;
        setPickerCats(categories);
        setPickerMoreCount(moreCount);
        // Rows may have dropped out from under the cursor — re-anchor on the
        // model actually in use rather than leaving the highlight on whatever
        // slid into that index.
        const flat = categories.flatMap(c => c.models);
        const at = flat.findIndex(m => m.id === currentModelRef.current);
        setPickerIdx(at >= 0 ? at : 0);
      })
      .catch(() => { /* keep the static list — the picker must stay usable */ });
    return () => { cancelled = true; };
  }, [mode, pickerExpanded]);

  const bellPlayedRef = useRef(false);
  useEffect(() => {
    const dialogActive = !!permissionRequest || !!askUserRequest;
    if (dialogActive && !bellPlayedRef.current) {
      bellPlayedRef.current = true;
      if (process.env.FRANKLIN_NO_BELL !== '1') {
        try { process.stderr.write('\x07'); } catch { /* swallow — never break the UI on a TTY without bell */ }
      }
    } else if (!dialogActive) {
      bellPlayedRef.current = false;
    }
  }, [permissionRequest, askUserRequest]);
  // Messages queued while agent is busy — auto-submitted FIFO when turns complete.
  const [queuedInputs, setQueuedInputs] = useState<string[]>([]);
  const turnDoneCallbackRef = useRef<(() => void) | null>(null);

  // ── Render throttling: batch rapid text_delta/thinking_delta into 50ms frames ──
  // Without this, each delta (20-100/sec) triggers a full React re-render.
  // With this, we accumulate in refs and flush at ~20fps — smooth and efficient.
  const pendingTextRef = useRef('');
  const pendingThinkingRef = useRef('');
  const flushTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // Per-turn reasoning meter: first thinking delta starts the clock, first text
  // delta (or turn_done) stops it. Persists on the committed response as
  // "✻ Thought for 3.2s · ~420 tokens" so users see the cost of reasoning even
  // after the live thinking spinner collapses.
  const thinkStartRef = useRef<number | null>(null);
  const thinkCharsRef = useRef(0);
  const thinkMsRef = useRef<number | null>(null);

  const flushPendingText = useCallback(() => {
    flushTimerRef.current = null;
    const text = pendingTextRef.current;
    const thinking = pendingThinkingRef.current;
    if (text) {
      pendingTextRef.current = '';
      setWaiting(false);
      setThinking(false);
      // Text started: freeze the reasoning meter
      if (thinkStartRef.current !== null && thinkMsRef.current === null) {
        thinkMsRef.current = Date.now() - thinkStartRef.current;
      }
      setStreamText(prev => prev + text);
    }
    if (thinking) {
      pendingThinkingRef.current = '';
      setWaiting(false);
      setThinking(true);
      if (thinkStartRef.current === null) thinkStartRef.current = Date.now();
      thinkCharsRef.current += thinking.length;
      setThinkingText(prev => {
        const updated = prev + thinking;
        return updated.length > 500 ? updated.slice(-500) : updated;
      });
    }
  }, []);

  const scheduleFlush = useCallback(() => {
    if (!flushTimerRef.current) {
      flushTimerRef.current = setTimeout(flushPendingText, 50);
    }
  }, [flushPendingText]);

  // Refs to read current state values inside memoized event handlers (avoids stale closures)
  const streamTextRef = useRef('');
  const turnTokensRef = useRef({ input: 0, output: 0, calls: 0 });
  const totalCostRef = useRef(0);
  const turnCostRef = useRef(0); // per-turn cost (reset each turn)
  const turnModelRef = useRef<string | undefined>(undefined);
  const turnTierRef = useRef<string | undefined>(undefined);
  const turnSavingsRef = useRef<number | undefined>(undefined);
  const turnCtxPctRef = useRef<number | undefined>(undefined);
  const queuedInputsRef = useRef<string[]>([]);
  const lastCtrlCRef = useRef(0);

  // Keep refs in sync so memoized event handlers can read current values
  streamTextRef.current = streamText;
  turnTokensRef.current = turnTokens;
  totalCostRef.current = totalCost;
  queuedInputsRef.current = queuedInputs;
  costAtLastFetchRef.current = costAtLastFetch;
  baseBalanceNumRef.current = baseBalanceNum;

  // Compute live balance = fetchedBalance - spend_since_last_fetch
  const liveBalance = baseBalanceNum !== null
    ? `$${Math.max(0, baseBalanceNum - (totalCost - costAtLastFetch)).toFixed(2)} USDC`
    : balance;

  const showStatus = useCallback((text: string, tone: StatusTone = 'success', durationMs = 3000) => {
    setStatusTone(tone);
    setStatusMsg(text);
    if (durationMs > 0) {
      setTimeout(() => setStatusMsg(''), durationMs);
    }
  }, []);

  const requestExit = useCallback((abortTurn = false) => {
    if (abortTurn) onAbort();
    onExit();
    exit();
  }, [onAbort, onExit, exit]);

  useInput((ch, key) => {
    if (!(key.ctrl && ch === 'c')) return;

    const now = Date.now();
    if (now - lastCtrlCRef.current < 2000) {
      requestExit(true);
      return;
    }

    lastCtrlCRef.current = now;
    showStatus('Press Ctrl+C again to exit', 'warning', 2000);
  });

  const commitResponse = useCallback((
    text: string,
    tokens = turnTokensRef.current,
    cost = turnCostRef.current
  ) => {
    if (!text.trim()) return;

    // Snapshot the thinking meter for this turn (reset happens in turn_done,
    // which covers the empty-response-but-thinking case too)
    const thinkMs = thinkMsRef.current ?? (thinkStartRef.current !== null
      ? Date.now() - thinkStartRef.current
      : undefined);
    const thinkChars = thinkCharsRef.current || undefined;

    appendTranscript({
      key: String(Date.now() + Math.random()),
      text,
      tokens,
      cost,
      model: turnModelRef.current,
      tier: turnTierRef.current,
      savings: turnSavingsRef.current,
      ctxPct: turnCtxPctRef.current,
      thinkMs,
      thinkChars,
    });
    setTranscriptScrollFromBottom(0);

    setResponsePreview('');
  }, [appendTranscript]);

  const commitToolResult = useCallback((tool: ToolStatus & { key: string }) => {
    appendTranscript({
      key: `tool-${tool.key}`,
      text: '',
      tool: {
        name: tool.name,
        preview: tool.preview,
        error: tool.error,
        elapsed: tool.elapsed,
        diff: tool.diff ? { oldLines: tool.diff.oldLines, newLines: tool.diff.newLines } : undefined,
        errorLines: tool.error && tool.fullOutput
          ? tool.fullOutput.split('\n').filter(Boolean).slice(0, 3)
          : undefined,
      },
    });
  }, [appendTranscript]);

  // Permission dialog key handler — captures y/n/a when dialog is visible.
  // ink 6.x: useInput handlers all fire regardless of TextInput focus prop,
  // so we handle here AND block TextInput onChange (see focused prop below).
  useInput((ch, _key) => {
    if (!permissionRequest) return;
    // Clear any character that leaked into the text input
    setInput('');
    const c = ch.toLowerCase();
    if (c === 'y') {
      const r = permissionRequest.resolve;
      setPermissionRequest(null);
      r('yes');
    } else if (c === 'n') {
      const r = permissionRequest.resolve;
      setPermissionRequest(null);
      r('no');
    } else if (c === 'a') {
      const r = permissionRequest.resolve;
      setPermissionRequest(null);
      r('always');
    }
  }, { isActive: !!permissionRequest });

  // Key handler for picker + abort. Esc aborts active work or closes dialogs;
  // it must not exit the app while idle — Ctrl+C and /exit are the exit paths.
  const isPickerOrAbort = mode === 'model-picker' || !ready;
  useInput((ch, key) => {
    // Escape during generation → abort current turn (skip if permission dialog open)
    if (key.escape && !ready && !permissionRequest) {
      onAbort();
      showStatus('Aborted', 'warning', 3000);
      setReady(true);
      setWaiting(false);
      setThinking(false);
      return;
    }

    // Arrow key navigation for model picker
    if (mode !== 'model-picker') return;
    if (key.ctrl && ch === 'a') {
      const nextExpanded = !pickerExpanded;
      setPickerExpanded(nextExpanded);
      if (!nextExpanded) setPickerCats(PICKER_CATEGORIES);
      setPickerMoreCount(0);
      setPickerIdx(0);
      return;
    }
    if (key.upArrow) setPickerIdx(i => Math.max(0, i - 1));
    else if (key.downArrow) setPickerIdx(i => Math.min(pickerFlat.length - 1, i + 1));
    else if (key.return) {
      // Hydration can shrink the list under the cursor (a retired row drops
      // out), so treat the index as untrusted rather than assuming a hit.
      const selected = pickerFlat[pickerIdx] ?? pickerFlat[0];
      if (!selected) return;
      setCurrentModel(selected.id);
      onModelChange(selected.id, 'user');
      showStatus(`Model → ${selected.label}`, 'success', 3000);
      // Clear any stale draft that was in the input when the picker opened —
      // previously a paste/typed value could leak back into the chat box after
      // the picker closed, which is both confusing and a privacy risk.
      setInput('');
      setHistoryIdx(-1);
      setPickerExpanded(false);
      setMode('input');
      setReady(true);
    }
    else if (key.escape) {
      setInput('');
      setHistoryIdx(-1);
      setPickerExpanded(false);
      setMode('input');
      setReady(true);
    }
  }, { isActive: isPickerOrAbort });

  // The slash menu shows only while the user types a command at an idle
  // prompt. It is hidden while the agent works (Enter then queues exactly what
  // was typed) and while Up/Down is walking history: a recalled `/wallet`
  // would otherwise capture the arrows and strand the user on it. Editing the
  // recalled entry brings the menu back.
  const browsingHistory = historyIdx >= 0 && input === inputHistory[historyIdx];
  const slashMenuVisible = slashMenuState !== null && ready && mode === 'input'
    && !browsingHistory && !permissionRequest && !askUserRequest;

  // Tab key: complete the highlighted slash command, else toggle
  // expand/collapse on the last completed tool.
  useInput((_ch, key) => {
    if (!key.tab) return;
    if (slashMenuVisible && slashMenuState) {
      const suggestion = slashMenuState.items[slashSuggestionIdx] ?? slashMenuState.items[0];
      if (suggestion) {
        setInput(`${suggestion.command} `);
        setHistoryIdx(-1);
      }
      return;
    }
    if (expandableTool) setExpandableTool(prev => prev ? { ...prev, expanded: !prev.expanded } : null);
  }, { isActive: mode === 'input' && !permissionRequest && !askUserRequest });

  // Mouse wheel + PgUp/PgDn. Active whenever the transcript is on screen —
  // including mid-turn — so the user can read back while the agent works.
  // While a dialog's body is taller than its window, scrolling moves the
  // dialog instead, so a long trade plan can be read in full before deciding.
  useInput((ch, key) => {
    const wheelDelta = getTranscriptWheelDelta(ch);
    const dialogScrolls = dialogMaxOffsetRef.current > 0;
    const pageRows = Math.max(1, (dialogScrolls ? dialogPageRowsRef.current : transcriptVisibleRows) - 2);
    const delta = wheelDelta ?? (key.pageUp ? pageRows : key.pageDown ? -pageRows : null);
    if (delta === null || delta === 0) return;
    if (dialogScrolls) {
      // Wheel up / PgUp reveals earlier lines of the dialog body.
      setDialogScroll(offset => Math.min(dialogMaxOffsetRef.current, Math.max(0, offset - delta)));
      return;
    }
    setTranscriptScrollFromBottom(offset => Math.min(
      Math.max(0, transcriptRows.length - transcriptVisibleRows),
      Math.max(0, offset + delta),
    ));
  }, { isActive: mode !== 'model-picker' });

  // Input history: Up/Down arrow when in ready input mode
  useInput((ch, key) => {
    if (isSgrMouseEvent(ch)) return;
    if (slashMenuVisible && slashMenuState && (key.upArrow || key.downArrow)) {
      const last = slashMenuState.items.length - 1;
      setSlashSuggestionIdx(index => key.upArrow ? Math.max(0, index - 1) : Math.min(last, index + 1));
      return;
    }
    if (key.upArrow && inputHistory.length > 0) {
      const newIdx = historyIdx < 0 ? inputHistory.length - 1 : Math.max(0, historyIdx - 1);
      setHistoryIdx(newIdx);
      setInput(inputHistory[newIdx]);
    } else if (key.downArrow) {
      if (historyIdx >= 0 && historyIdx < inputHistory.length - 1) {
        const newIdx = historyIdx + 1;
        setHistoryIdx(newIdx);
        setInput(inputHistory[newIdx]);
      } else {
        setHistoryIdx(-1);
        setInput('');
      }
    }
  }, { isActive: ready && mode === 'input' });

  // `replay` marks a message queued during a turn and sent when it ended:
  // it goes out exactly as it was queued, never through the slash menu.
  const handleSubmit = useCallback((value: string, source: 'typed' | 'replay' = 'typed') => {
    const submitted = value.trim();
    // Enter on a partial slash token runs the highlighted command, but only
    // when the menu is on screen and the token is not a command or skill of
    // its own (see resolveSlashSubmit). Otherwise submit exactly what was typed.
    const resolved = source === 'replay'
      ? { kind: 'submit' as const, text: submitted }
      : resolveSlashSubmit(submitted, {
        menu: slashMenuState,
        menuVisible: slashMenuVisible,
        selectedIndex: slashSuggestionIdx,
        isKnown: token => isKnownSlashCommand(token, menuSkills),
        isSkill: token => isSkillSlashCommand(token, menuSkills),
      });
    if (resolved.kind === 'complete') {
      setInput(resolved.text);
      setHistoryIdx(-1);
      return;
    }
    const trimmed = resolved.text;
    if (!trimmed) return;

    // Exit commands bypass the busy-queue gate — if the user wants out,
    // they want out immediately, not after whatever turn is in flight.
    // Covers bare 'exit' / 'quit' / 'q' and slash-prefixed /exit / /quit.
    const lower = trimmed.toLowerCase();
    const isExit =
      lower === 'exit' || lower === 'quit' || lower === 'q' ||
      lower === '/exit' || lower === '/quit';
    if (isExit) {
      requestExit(true);
      return;
    }

    // If agent is busy, queue the message — it will be auto-submitted when the turn finishes
    if (!ready) {
      setQueuedInputs(prev => [...prev, trimmed]);
      setInput('');
      showStatus(`Queued message (${queuedInputsRef.current.length + 1} pending)`, 'warning', 1500);
      return;
    }

    // ── Slash commands ──
    if (trimmed.startsWith('/')) {
      setInput('');
      setShowWallet(false);
      const parts = trimmed.split(/\s+/);
      const cmd = parts[0].toLowerCase();

      switch (cmd) {
        // /exit and /quit are handled earlier (before the busy-queue gate)
        // so they exit the session immediately even mid-turn.

        case '/model':
        case '/models':
          if (parts[1]) {
            const resolved = resolveModel(parts[1]);
            setCurrentModel(resolved);
            onModelChange(resolved, 'user');
            showStatus(`Model → ${resolved}`, 'success', 3000);
          } else {
            const idx = pickerFlat.findIndex(m => m.id === currentModel);
            setPickerIdx(idx >= 0 ? idx : 0);
            // Gateway reconciliation is kicked off by an effect on picker mode
            // (see below), so it covers this path and --model-picker startup.
            // Defensive: ensure no draft text survives into the picker —
            // closing handlers clear input too, so both ends are covered.
            setInput('');
            setHistoryIdx(-1);
            setPickerExpanded(false);
            setPickerCats(PICKER_CATEGORIES);
            setPickerMoreCount(0);
            setMode('model-picker');
          }
          return;

        case '/wallet':
        case '/balance':
          setShowWallet(true);
          return;

        case '/cost':
        case '/usage':
          showStatus(`Cost: $${totalCost.toFixed(4)} this session`, 'success', 4000);
          return;

        case '/help':
          setShowWallet(false);
          appendTranscript({ key: `help-${Date.now()}`, text: buildHelpNote(), note: true });
          setTranscriptScrollFromBottom(0);
          return;

        case '/vim':
          setVimEnabled(prev => !prev);
          showStatus(vimEnabled ? 'Vim mode OFF' : 'Vim mode ON — Esc for normal, i for insert', 'success', 3000);
          return;

        case '/clear':
          setStreamText('');
          setTools(new Map());
          setTurnTokens({ input: 0, output: 0, calls: 0 });
          turnCostRef.current = 0;
          turnModelRef.current = undefined;
          turnTierRef.current = undefined;
          turnSavingsRef.current = undefined;
          turnCtxPctRef.current = undefined;
          setWaiting(true);
          setReady(false);
          // Pass through to agent loop to clear the actual conversation history
          onSubmit('/clear');
          return;

        case '/retry':
          if (!lastPrompt) {
            showStatus('No previous prompt to retry', 'warning', 3000);
            return;
          }
          setStreamText('');
          setThinking(false);
          setThinkingText('');
          setTools(new Map());
          setReady(false);
          setWaiting(true);
          setTurnTokens({ input: 0, output: 0, calls: 0 });
          turnCostRef.current = 0;
          turnModelRef.current = undefined;
          turnTierRef.current = undefined;
          turnSavingsRef.current = undefined;
          turnCtxPctRef.current = undefined;
          onSubmit(decodePromptValue(lastPrompt).trim());
          return;

        default:
          // All other slash commands pass through to the agent loop's command registry.
          // Decode here too: a slash command can carry an encoded paste/image block
          // as an argument, and the registry expects real text / file paths,
          // not the encoded block sentinels.
          setStreamText('');
          setThinking(false);
          setThinkingText('');
          setTools(new Map());
          setWaiting(true);
          setReady(false);
          onSubmit(decodePromptValue(trimmed).trim());
          return;
      }
    }

    // ── Normal prompt ──
    // Show user message in scrollback so the conversation is readable
    setTranscriptScrollFromBottom(0);
    appendTranscript({
      key: `user-${Date.now()}`,
      text: formatUserPromptForDisplay(trimmed),
      tokens: { input: 0, output: 0, calls: 0 },
      cost: 0,
    });
    setResponsePreview('');
    setLastPrompt(trimmed);
    setInputHistory(prev => [...prev.slice(-49), trimmed]); // Keep last 50
    setHistoryIdx(-1);
    setInput('');
    setStreamText('');
    setThinking(false);
    setThinkingText('');
    setTools(new Map());
    // Preserve the final tool result in the transcript before clearing.
    setExpandableTool(prev => {
      if (prev) {
        setCompletedTools(prev2 => (prev2.some(t => t.key === prev.key) ? prev2 : [...prev2, { ...prev, expanded: false }]));
        commitToolResult(prev);
      }
      return null;
    });
    setCompletedTools([]);
    setReady(false);
    setWaiting(true);
    setStatusMsg('');
    setShowWallet(false);
    setTurnTokens({ input: 0, output: 0, calls: 0 });
    turnCostRef.current = 0;
    turnModelRef.current = undefined;
    turnTierRef.current = undefined;
    turnSavingsRef.current = undefined;
    turnCtxPctRef.current = undefined;
    onSubmit(decodePromptValue(trimmed).trim());
  }, [ready, currentModel, totalCost, onSubmit, onModelChange, requestExit, lastPrompt, inputHistory, showStatus, commitToolResult, slashSuggestionIdx, slashMenuState, slashMenuVisible, menuSkills]);

  // Click-to-expand and drag-to-copy remain opt-in because they share stdin
  // with Ink. Basic wheel scrolling is handled separately by the transcript.
  useEffect(() => {
    if (process.env.FRANKLIN_MOUSE !== '1') return;

    const cleanup = mouse.enable();

    const handleClick = (event: TermMouseEvent) => {
      // Ignore clicks in the input area (bottom 4 rows of the terminal)
      const termRows = process.stdout.rows ?? 24;
      if (event.row >= termRows - 4) return;
      // Click: toggle expandable tool
      setExpandableTool(prev => prev ? { ...prev, expanded: !prev.expanded } : null);
    };

    const handleCopied = (info: { text: string; length: number }) => {
      // Show status when text is copied via drag-select
      showStatus(`Copied ${info.length} chars to clipboard`, 'success', 2000);
    };

    mouse.on('click', handleClick);
    mouse.on('copied', handleCopied);

    return () => {
      mouse.removeListener('click', handleClick);
      mouse.removeListener('copied', handleCopied);
      cleanup();
    };
  }, []);

  // Expose event handler, balance updater, and permission bridge
  useEffect(() => {
    (globalThis as Record<string, unknown>).__franklin_ui = {
      updateModel: (model: string) => { setCurrentModel(model); },
      updateBalance: (bal: string) => {
        setBalance(bal);
        const num = parseBalanceNum(bal);
        if (num !== null) {
          setBaseBalanceNum(num);
          // Reset cost baseline — the fetched balance already reflects costs up to this point
          setCostAtLastFetch(totalCostRef.current);
        }
      },
      onTurnDone: (cb: () => void) => { turnDoneCallbackRef.current = cb; },
      requestPermission: (toolName: string, description: string): Promise<'yes' | 'no' | 'always'> => {
        return new Promise((resolve) => {
          // Ring the terminal bell — causes tab to show notification badge in iTerm2/Terminal.app
          process.stderr.write('\x07');
          setPermissionRequest({ toolName, description, resolve });
        });
      },
      requestAskUser: (question: string, options?: string[]): Promise<string> => {
        return new Promise((resolve) => {
          process.stderr.write('\x07');
          setAskUserInput('');
          setAskUserRequest({ question, options, resolve });
        });
      },
      handleEvent: (event: StreamEvent) => {
        switch (event.kind) {
          case 'text_delta':
            // Throttled: accumulate in ref, flush every 50ms (~20fps)
            pendingTextRef.current += event.text;
            scheduleFlush();
            break;
          case 'thinking_delta':
            // Throttled: accumulate in ref, flush every 50ms
            pendingThinkingRef.current += event.text;
            scheduleFlush();
            break;
          case 'capability_start':
            setWaiting(false);
            setTools(prev => {
              const next = new Map(prev);
              next.set(event.id, {
                name: event.name, startTime: Date.now(),
                done: false, error: false,
                preview: event.preview || '',
                liveOutput: '',
                liveLines: [],
                fullOutput: '',
                expanded: false,
                elapsed: 0,
              });
              return next;
            });
            break;
          case 'capability_progress':
            setTools(prev => {
              const t = prev.get(event.id);
              if (!t || t.done) return prev;
              const next = new Map(prev);
              // Accumulate output lines for multi-line display (keep last 5)
              const newLines = [...t.liveLines];
              const incoming = event.text.split('\n').filter(Boolean);
              newLines.push(...incoming);
              while (newLines.length > 5) newLines.shift();
              next.set(event.id, { ...t, liveOutput: event.text, liveLines: newLines });
              return next;
            });
            break;
          case 'capability_done': {
            setTools(prev => {
              const next = new Map(prev);
              const t = next.get(event.id);
              if (t) {
                // On success: show input preview (command/path). On error: show error output.
                const resultPreview = event.result.isError
                  ? event.result.output.replace(/\n/g, ' ').slice(0, 150)
                  : (t.preview || event.result.output.replace(/\n/g, ' ').slice(0, 120));
                const completed: ToolStatus & { key: string } = {
                  ...t,
                  key: event.id,
                  done: true,
                  error: !!event.result.isError,
                  preview: resultPreview,
                  liveOutput: '',
                  liveLines: [],
                  fullOutput: event.result.output || '',
                  diff: event.result.diff,
                  expanded: false,
                  elapsed: Date.now() - t.startTime,
                };
                // Preserve the previous result in chat; keep the latest expandable.
                setExpandableTool(prevExpTool => {
                  if (prevExpTool) {
                    setCompletedTools(prev2 => (prev2.some(t => t.key === prevExpTool.key) ? prev2 : [...prev2, { ...prevExpTool, expanded: false }]));
                    commitToolResult(prevExpTool);
                  }
                  return completed;
                });
                next.delete(event.id);
              }
              return next;
            });
            break;
          }
          case 'usage': {
            // DO NOT setCurrentModel(event.model) here. currentModel
            // represents the user's selection (e.g. 'blockrun/auto'),
            // not what the router resolved for this specific turn. The
            // per-turn resolved model is already captured in
            // turnModelRef (rendered in the turn-summary line below
            // each response) and in onModelChange('system') when the
            // loop itself decides to swap (empty-response / 402 fallback).
            // Overriding currentModel from every usage event made the
            // status bar permanently show the last resolved model and
            // create a false impression that auto mode was stuck.
            setTurnTokens(prev => ({
              input: prev.input + event.inputTokens,
              output: prev.output + event.outputTokens,
              calls: prev.calls + (event.calls ?? 1),
            }));
            const turnCallCost = estimateCost(event.model, event.inputTokens, event.outputTokens, event.calls ?? 1);
            turnCostRef.current += turnCallCost;
            setTotalCost(prev => prev + turnCallCost);
            // Capture routing metadata for this turn
            turnModelRef.current = event.model;
            if (event.tier) turnTierRef.current = event.tier;
            if (event.savings !== undefined) turnSavingsRef.current = event.savings;
            if (event.contextPct !== undefined) {
              setContextPct(event.contextPct);
              turnCtxPctRef.current = event.contextPct;
            }
            break;
          }
          case 'turn_done': {
            // Flush any pending throttled text immediately
            if (flushTimerRef.current) {
              clearTimeout(flushTimerRef.current);
              flushTimerRef.current = null;
            }
            // Merge pending text into the ref so commitResponse sees the full text
            if (pendingTextRef.current) {
              streamTextRef.current += pendingTextRef.current;
              pendingTextRef.current = '';
            }
            pendingThinkingRef.current = '';
            // Freeze reasoning meter if turn ended while thinking (no text emitted)
            if (thinkStartRef.current !== null && thinkMsRef.current === null) {
              thinkMsRef.current = Date.now() - thinkStartRef.current;
            }

            // Preserve the final tool result before committing the response.
            setExpandableTool(prev => {
              if (prev) {
                setCompletedTools(prev2 => (prev2.some(t => t.key === prev.key) ? prev2 : [...prev2, { ...prev, expanded: false }]));
                commitToolResult(prev);
              }
              return null;
            });

            const text = streamTextRef.current;
            if (text.trim()) {
              commitResponse(text, turnTokensRef.current, turnCostRef.current);
              setStreamText('');
            }

            if (event.reason === 'error' && event.error) {
              commitResponse(formatAgentErrorForDisplay(event.error), turnTokensRef.current, turnCostRef.current);
              showStatus('Turn failed', 'error', 5000);
            } else if (event.reason === 'aborted') {
              showStatus('Aborted', 'warning', 3000);
            } else if (event.reason === 'max_turns') {
              showStatus('Stopped after reaching max turns', 'warning', 5000);
            } else {
              setStatusMsg('');
            }

            setReady(true);
            setWaiting(false);
            setThinking(false);
            setThinkingText('');
            // Reset reasoning meter for the next turn
            thinkStartRef.current = null;
            thinkMsRef.current = null;
            thinkCharsRef.current = 0;
            // Trigger balance refresh after each completed turn
            turnDoneCallbackRef.current?.();
            // Ring the terminal bell so the user knows the AI finished
            // (shows notification badge in iTerm2/Terminal.app when tabbed away)
            process.stderr.write('\x07');
            // Auto-submit any queued message while agent was busy
            const queued = queuedInputsRef.current[0];
            if (queued) {
              setQueuedInputs((prev) => prev.slice(1));
              // Small delay so React can flush the ready=true state first
              setTimeout(() => {
                const fn = (globalThis as Record<string, unknown>).__franklin_submit;
                if (typeof fn === 'function') fn(queued);
              }, 50);
            }
            break;
          }
        }
      },
    };
    (globalThis as Record<string, unknown>).__franklin_submit = (msg: string) => {
      handleSubmit(msg, 'replay');
    };
    return () => {
      delete (globalThis as Record<string, unknown>).__franklin_ui;
      delete (globalThis as Record<string, unknown>).__franklin_submit;
    };
  }, [handleSubmit, commitResponse, showStatus]);

  // ── Render ──
  // Franklin owns the viewport: chat history is windowed inside the app and
  // the composer remains a fixed footer, instead of handing scroll position
  // to the terminal's primary scrollback buffer.
  const inPicker = mode === 'model-picker';
  const inputBoxVisible = !permissionRequest && !askUserRequest;
  // Rows the composer occupies (margin + bordered input + footer), measured
  // once laid out — a long draft wraps and makes it taller than the default.
  const inputBoxRows = composerMetrics.hasMeasured && composerMetrics.height > 0 ? composerMetrics.height : 5;
  const dynamicMaxRows = Math.max(3, termRows - (inputBoxVisible ? inputBoxRows : 0));

  // Dialog bodies are wrapped to the dialog width and windowed so the header
  // and the decision row always fit; the rest scrolls (wheel / PgUp / PgDn).
  const dialogWidth = Math.max(20, termCols - 8);
  const permissionBody = permissionRequest
    ? wrapForTerminal(permissionRequest.description, dialogWidth)
    : [];
  // Other live-area content that stays up while a dialog is open (running
  // tools, thinking and streaming are hidden then): the status line, the
  // /wallet panel, and the typed answer once it wraps past one row.
  const answerRows = askUserRequest
    ? Math.max(1, Math.ceil(displayWidth(`answer> ${askUserInput}`) / Math.max(1, termCols - 5)))
    : 0;
  const dialogSharedRows = (statusMsg ? 1 : 0) + (showWallet ? 7 : 0) + Math.max(0, answerRows - 1);
  const askUserWindow = askUserRequest && !permissionRequest
    ? windowAskUserDialog(
      askUserRequest.question, askUserRequest.options ?? [], dialogWidth, termRows, dialogSharedRows, dialogScroll,
    )
    : null;
  // The permission dialog reserves a row for the tool name.
  const dialogBodyRows = askUserWindow?.bodyRows ?? Math.max(3, termRows - 8 - 2 - dialogSharedRows);
  const dialogWindow = askUserWindow ?? windowDialogBody(permissionBody, dialogBodyRows, dialogScroll);
  const dialogMaxOffset = permissionRequest || askUserRequest ? dialogWindow.maxOffset : 0;
  // The scroll handler reads these; write them after commit so a render React
  // discards can't leave values from a tree that never reached the screen.
  useEffect(() => {
    dialogMaxOffsetRef.current = dialogMaxOffset;
    dialogPageRowsRef.current = dialogBodyRows;
  }, [dialogMaxOffset, dialogBodyRows]);
  const dialogScrollHint = '(wheel or PgUp/PgDn)';

  // The slice is as tall as the terminal; the flex box clips it from the top,
  // so the newest row always sits right above the live area / composer.
  const transcriptWindow = sliceTranscriptWindow(
    transcriptRows,
    termRows,
    transcriptScrollFromBottom,
  );

  // Slash menu window. It renders inside the measured composer box, so the
  // transcript budget already counts it; on a short terminal it shows fewer
  // rows rather than squeezing the chat history away.
  const slashItems = slashMenuVisible && slashMenuState ? slashMenuState.items : [];
  const slashRows = Math.max(1, Math.min(SLASH_MENU_ROWS, termRows - 16));
  const slashWindowStart = slashMenuWindowStart(slashItems.length, slashSuggestionIdx, slashRows);
  const slashWindowEnd = Math.min(slashItems.length, slashWindowStart + slashRows);
  const slashNameWidth = Math.min(28, Math.max(10, ...slashItems.map(item =>
    (item.args ? item.command.length + item.args.length + 1 : item.command.length) + 2)));

  return (
    <Box flexDirection="column" height={termRows} overflow="hidden">
      {/* Bounded transcript viewport. The banner and chat share one flow; the
          wheel / PgUp / PgDn browse retained history while the composer stays
          fixed. The outer box shrinks to whatever the live area below leaves
          free and clips from the top; the inner box must not shrink, or Yoga
          squeezes individual rows to zero height and drops lines mid-screen. */}
      {!inPicker && (
        <Box ref={transcriptBoxRef} flexDirection="column" flexGrow={1} flexShrink={1} minHeight={0} overflow="hidden" justifyContent="flex-end">
          <Box flexDirection="column" flexShrink={0}>
            {transcriptWindow.rows.map(row => (
              // Ink gives an empty <Text> zero height; keep spacer rows.
              <Text key={row.key} wrap="truncate-end">{row.text || ' '}</Text>
            ))}
            {committedResponses.length === 0 && !streamText && (
              <Text dimColor>  Start a conversation — type a message below.</Text>
            )}
          </Box>
        </Box>
      )}

      {/* With the transcript hidden (picker open), keep the composer anchored
          to the bottom of the screen instead of floating up under the list. */}
      {inPicker && <Box flexGrow={1} />}

      {/* Live area: status, dialogs, running tools, streaming text, picker.
          Never shrinks (same row-dropping reason as above); capped so the
          composer below always stays on screen, clipping from the top. */}
      <Box flexDirection="column" flexShrink={0} maxHeight={dynamicMaxRows} overflow="hidden" justifyContent="flex-end">
      <Box flexDirection="column" flexShrink={0}>
      {/* Status message */}
      {statusMsg && (
        <Box marginLeft={2}>
          <Text color={statusTone === 'error' ? 'red' : statusTone === 'warning' ? 'yellow' : 'green'}>
            {statusMsg}
          </Text>
        </Box>
      )}

      {/* Wallet panel */}
      {showWallet && (
        <Box flexDirection="column" marginLeft={2} marginTop={1} marginBottom={1}>
          <Text bold>Wallet</Text>
          <Text> </Text>
          <Text>  Chain:   <Text color="magenta">{chain}</Text></Text>
          <Text>  Address: <Text color="cyan">{walletAddress}</Text></Text>
          <Text>  Balance: <Text color="green">{balance}</Text></Text>
        </Box>
      )}

      {/* Permission dialog — rendered inline, captured via useInput above.
          Visual prominence is critical here. The pre-3.15.27 yellow box was
          easy to miss in a busy scrollback (verified from a real screenshot
          where the user didn't notice the prompt and the bottom spinner
          kept reading "Working..."). Now: red ACTION REQUIRED header, the
          input box below changes its placeholder to match (see InputBox),
          and we hide the waiting spinner / stream / response preview while
          this is up so the dialog sits alone right above the input field. */}
      {permissionRequest && (
        <Box flexDirection="column" marginTop={1} marginLeft={2}>
          <Text color="red" bold>━━━━━━━━━━ ⚠  ACTION REQUIRED  ⚠ ━━━━━━━━━━</Text>
          <Text color="yellow">╭─ Permission required ─────────────────</Text>
          <Text color="yellow">│ <Text bold>{permissionRequest.toolName}</Text></Text>
          {dialogWindow.hiddenAbove > 0 && (
            <Text color="yellow" wrap="truncate-end">│ <Text dimColor>↑ {dialogWindow.hiddenAbove} more above {dialogScrollHint}</Text></Text>
          )}
          {dialogWindow.visible.map((line, i) => (
            <Text key={i} wrap="truncate-end" dimColor>│ {line}</Text>
          ))}
          {dialogWindow.hiddenBelow > 0 && (
            <Text color="yellow" wrap="truncate-end">│ <Text bold>↓ {dialogWindow.hiddenBelow} more line{dialogWindow.hiddenBelow === 1 ? '' : 's'} below</Text><Text dimColor> {dialogScrollHint}</Text></Text>
          )}
          <Text color="yellow">╰─────────────────────────────────────</Text>
          <Box marginLeft={2}>
            <Text>
              <Text bold color="green">[y]</Text>
              <Text dimColor> yes  </Text>
              <Text bold color="cyan">[a]</Text>
              <Text dimColor> always </Text>
              <Text dimColor italic>(saved across sessions)</Text>
              <Text dimColor>  </Text>
              <Text bold color="red">[n]</Text>
              <Text dimColor> no</Text>
            </Text>
          </Box>
        </Box>
      )}

      {/* AskUser dialog — text input for agent questions. Same urgency
          treatment as permission: bright header, hidden noise around it. */}
      {askUserRequest && askUserWindow && (
        <Box flexDirection="column" marginTop={1} marginLeft={2}>
          <Text color="magenta" bold>━━━━━━━━━━ ⚠  ANSWER REQUIRED  ⚠ ━━━━━━━━━━</Text>
          <Text color="cyan">╭─ Question ─────────────────────────────</Text>
          {dialogWindow.hiddenAbove > 0 && (
            <Text color="cyan" wrap="truncate-end">│ <Text dimColor>↑ {dialogWindow.hiddenAbove} more above {dialogScrollHint}</Text></Text>
          )}
          {dialogWindow.visible.map((line, i) =>
            dialogWindow.hiddenAbove + i < askUserWindow.questionRows ? (
              <Text key={i} wrap="truncate-end" color="cyan">│ <Text bold>{line}</Text></Text>
            ) : (
              <Text key={i} dimColor wrap="truncate-end">│ {line}</Text>
            ),
          )}
          {dialogWindow.hiddenBelow > 0 && (
            <Text color="cyan" wrap="truncate-end">│ <Text bold color="yellow">↓ {dialogWindow.hiddenBelow} more below — read before answering</Text><Text dimColor> {dialogScrollHint}</Text></Text>
          )}
          <Text color="cyan">╰─────────────────────────────────────</Text>
          <Box marginLeft={2}>
            <Text bold>answer&gt; </Text>
            <TextInput
              value={askUserInput}
              // ink-text-input inserts any unhandled input as text; drop the
              // mouse reports that wheel scrolling sends while it has focus.
              onChange={(value) => setAskUserInput(stripSgrMouse(value))}
              onSubmit={(val) => {
                // resolveAskUserAnswer translates "1" / "2" / ... into the
                // matching label string when the dialog showed a numbered
                // option list. Without it, every onAskUser caller's
                // exact-label match fails for digit answers and silently
                // falls through to the default branch (typically cancel).
                const answer = resolveAskUserAnswer(val, askUserRequest.options);
                const r = askUserRequest.resolve;
                setAskUserRequest(null);
                setAskUserInput('');
                r(answer);
              }}
              focus={true}
            />
          </Box>
        </Box>
      )}

      {/* Expandable tool — last completed tool, can be toggled with Tab.
          Hidden while a dialog is active so the dialog stays at the bottom. */}
      {expandableTool && !permissionRequest && !askUserRequest && (() => {
        const tool = expandableTool;
        const elapsedFmt = tool.elapsed >= 1000
          ? `${(tool.elapsed / 1000).toFixed(1)}s`
          : `${tool.elapsed}ms`;
        const hasExpandableContent = !!(tool.diff || (tool.fullOutput && tool.fullOutput.split('\n').length > 1));
        return (
          <Box flexDirection="column" marginLeft={2}>
            <Text>
              {tool.error ? <Text color="red">✗</Text> : <Text color="green">✓</Text>}
              {' '}<Text bold>{tool.name}</Text>
              {tool.preview ? <Text dimColor>({tool.preview.slice(0, 80)})</Text> : null}
              <Text dimColor> {elapsedFmt}</Text>
              {hasExpandableContent && (
                <Text dimColor> {tool.expanded ? '(tab to collapse)' : '(tab to expand)'}</Text>
              )}
            </Text>
            {/* Collapsed: show diff summary or nothing */}
            {!tool.expanded && tool.diff && !tool.error && tool.diff.oldLines.length <= 8 && tool.diff.newLines.length <= 8 && (
              <Box flexDirection="column" marginLeft={2}>
                {tool.diff.oldLines.map((line, i) => (
                  <Text key={`old-${i}`} color="red" wrap="truncate-end">{'⎿  '}- {line.slice(0, 120)}</Text>
                ))}
                {tool.diff.newLines.map((line, i) => (
                  <Text key={`new-${i}`} color="green" wrap="truncate-end">{'⎿  '}+ {line.slice(0, 120)}</Text>
                ))}
              </Box>
            )}
            {/* Expanded: show full output */}
            {tool.expanded && tool.fullOutput && (
              <Box flexDirection="column" marginLeft={2}>
                {tool.fullOutput.split('\n').slice(0, 30).map((line, i) => (
                  <Text key={i} dimColor wrap="truncate-end">{'⎿  '}{line.slice(0, 120)}</Text>
                ))}
                {tool.fullOutput.split('\n').length > 30 && (
                  <Text dimColor>{'⎿  '}... {tool.fullOutput.split('\n').length - 30} more lines</Text>
                )}
              </Box>
            )}
            {/* Error output */}
            {tool.error && !tool.expanded && tool.fullOutput && (
              <Box flexDirection="column" marginLeft={2}>
                {tool.fullOutput.split('\n').filter(Boolean).slice(0, 3).map((line, i) => (
                  <Text key={i} color="red" wrap="truncate-end">{'⎿  '}{line.slice(0, 120)}</Text>
                ))}
              </Box>
            )}
          </Box>
        );
      })()}

      {/* Active (in-progress) tools — bordered box with multi-line streaming output.
          Hidden during permission/askUser dialogs so the dialog can sit alone
          right above the input field — the user's focal point shouldn't be
          divided while we're waiting on them. */}
      {!permissionRequest && !askUserRequest && Array.from(tools.entries()).map(([id, tool]) => {
        const elapsed = Math.round((Date.now() - tool.startTime) / 1000);
        const elapsedStr = elapsed > 0 ? ` ${elapsed}s` : '';
        return (
          <Box key={id} flexDirection="column" marginLeft={2}>
            <Text>
              <Text color="cyan"><Spinner type="dots" /></Text>
              {' '}<Text bold color="cyan">{tool.name}</Text>
              {tool.preview ? <Text dimColor>({tool.preview.slice(0, 70)})</Text> : null}
              <Text dimColor>{elapsedStr}</Text>
            </Text>
            {tool.liveLines.length > 0 && (
              <Box flexDirection="column" marginLeft={2}>
                {tool.liveLines.map((line, i) => (
                  <Text key={i} dimColor wrap="truncate-end">{'⎿  '}{line.slice(0, 120)}</Text>
                ))}
              </Box>
            )}
          </Box>
        );
      })}

      {/* Thinking — compact by default (just spinner). Preview shown only when
          FRANKLIN_SHOW_THINKING=1 is set, so terminal stays clean for reasoning
          models like o3 that emit long chains of thought. */}
      {thinking && !permissionRequest && !askUserRequest && (
        <Box flexDirection="column" marginLeft={2}>
          <Text color="magenta">
            <Spinner type="dots" />{' '}
            <Text bold>thinking</Text>
            {completedTools.length > 0 ? <Text dimColor>{' '}· step {completedTools.length + 1}</Text> : null}
          </Text>
          {process.env.FRANKLIN_SHOW_THINKING === '1' && thinkingText && (() => {
            const lines = thinkingText.split('\n').filter(Boolean).slice(-3);
            return (
              <Box flexDirection="column" marginLeft={2}>
                {lines.map((line, i) => (
                  <Text key={i} dimColor wrap="truncate-end">{'⎿  '}{line.slice(0, 120)}</Text>
                ))}
              </Box>
            );
          })()}
        </Box>
      )}

      {/* Waiting — model name and step counter */}
      {waiting && !thinking && tools.size === 0 && !permissionRequest && !askUserRequest && (
        <Box marginLeft={2}>
          <Text color="yellow">
            <Spinner type="dots" />{' '}
            <Text dimColor>{shortModelName(currentModel)}{completedTools.length > 0 ? ` · step ${completedTools.length + 1}` : ''}</Text>
          </Text>
        </Box>
      )}

      {/* Streaming response — visible while the model is generating.
          Closed lines render with full markdown; the trailing partial line
          renders as plain text until its newline arrives, so mid-stream
          `**bold` or `[link](` half-pairs can't emit unbalanced ANSI that
          Ink's wrap would then mangle.

          Capped to the last ~(rows - 12) lines: the full text is committed to
          the transcript at turn end (committedResponses), so every word stays
          readable by scrolling. The cap keeps the live area plus the composer
          inside the screen; the transcript above shrinks to make room. */}
      {streamText && !permissionRequest && !askUserRequest && (() => {
        const maxLines = Math.max(8, termRows - 12);
        const lines = streamText.split('\n');
        const truncated = lines.length > maxLines;
        const visible = truncated ? lines.slice(-maxLines).join('\n') : streamText;
        const { rendered, partial } = renderMarkdownStreaming(visible);
        return (
          <Box flexDirection="column" marginTop={0} marginBottom={0} marginLeft={2}>
            {truncated && (
              <Text dimColor>↑ {lines.length - maxLines} earlier line{lines.length - maxLines === 1 ? '' : 's'} — the full response lands in the chat when this turn finishes</Text>
            )}
            <Text wrap="wrap">
              {rendered}
              {rendered && partial ? '\n' : ''}
              {partial}
            </Text>
          </Box>
        );
      })()}

      {/* Preview of latest response — last 5 lines shown in dynamic area for quick reference.
          Full text is already in Static/scrollback above. Cleared when next turn starts.
          Hidden while a dialog is active so the dialog stays at the bottom. */}
      {responsePreview && !streamText && !permissionRequest && !askUserRequest && (
        <Box flexDirection="column" marginBottom={0} marginLeft={2}>
          <Text wrap="wrap">{renderMarkdown(responsePreview)}</Text>
        </Box>
      )}

      {/* Model picker — takes the transcript's place while open (history is
          kept in state and returns on close). Categories shown as dim headers,
          flat cursor (pickerIdx) navigates all non-header rows.

          Viewport: only a window of model rows around pickerIdx is shown, with
          "↑ N more" / "↓ N more" markers, so the picker plus the composer fit
          on one screen. */}
      {inPicker && (() => {
        const totalModels = pickerFlat.length;
        // The picker replaces the transcript while open. Budget: title, the
        // above/below/more markers and footer (~10 rows) plus the composer;
        // category headers cost ~1 row per model on average, hence the /2.
        // The list stays fully navigable by arrows past the window.
        const maxModels = Math.max(2, Math.min(12, Math.floor((termRows - 10 - inputBoxRows) / 2)));
        let start = Math.max(0, pickerIdx - Math.floor(maxModels / 2));
        let end = Math.min(totalModels, start + maxModels);
        // Expand window backward if we hit the bottom of the list, so we
        // always fill `maxModels` rows when the list is long enough.
        if (end - start < maxModels) start = Math.max(0, end - maxModels);
        const hiddenAbove = start;
        const hiddenBelow = totalModels - end;
        // Pre-compute each category's base offset into the flat model list so
        // we can map (cat, localIdx) → globalIdx in one pass without re-walking.
        let cursor = 0;
        const catBases = pickerCats.map((cat) => {
          const base = cursor;
          cursor += cat.models.length;
          return base;
        });
        return (
          <Box flexDirection="column" marginTop={1}>
            <Box marginLeft={2}>
              <Text bold>Select a model </Text>
              <Text dimColor>(↑↓ navigate, Enter select, Ctrl+A {pickerExpanded ? 'curated' : 'all models'}, Esc cancel)</Text>
            </Box>
            {hiddenAbove > 0 && (
              <Box marginLeft={2} marginTop={1}>
                <Text dimColor>↑ {hiddenAbove} more above</Text>
              </Box>
            )}
            {pickerCats.map((cat, catIdx) => {
              const base = catBases[catIdx];
              const visible = cat.models
                .map((m, localIdx) => ({ m, globalIdx: base + localIdx }))
                .filter(({ globalIdx }) => globalIdx >= start && globalIdx < end);
              if (visible.length === 0) return null;
              return (
                <Box key={cat.category} flexDirection="column" marginTop={1}>
                  <Box marginLeft={2}>
                    <Text dimColor>── {cat.category} ──</Text>
                  </Box>
                  {visible.map(({ m, globalIdx }) => {
                    const isSelected = globalIdx === pickerIdx;
                    const isCurrent = m.id === currentModel;
                    const isHighlight = m.highlight === true;
                    return (
                      <Box key={m.id} marginLeft={2}>
                        <Text
                          inverse={isSelected}
                          color={isSelected ? 'cyan' : isHighlight ? 'yellow' : undefined}
                          bold={isSelected || isHighlight}
                        >
                          {' '}{fitPickerText(m.label, 26)}{' '}
                        </Text>
                        <Text dimColor> {fitPickerText(m.shortcut, 14)}</Text>
                        <Text
                          color={m.price === 'FREE' ? 'green' : isHighlight ? 'yellow' : undefined}
                          dimColor={!isHighlight && m.price !== 'FREE'}
                        >
                          {m.price}
                        </Text>
                        {isCurrent && <Text color="green"> ←</Text>}
                      </Box>
                    );
                  })}
                </Box>
              );
            })}
            {hiddenBelow > 0 && (
              <Box marginLeft={2} marginTop={1}>
                <Text dimColor>↓ {hiddenBelow} more below</Text>
              </Box>
            )}
            {pickerMoreCount > 0 && (
              <Box marginTop={1} marginLeft={2}>
                <Text dimColor>
                  + {pickerMoreCount} more on gateway — Ctrl+A to show all, or /model &lt;id&gt; to pick one
                </Text>
              </Box>
            )}
            <Box marginTop={1} marginLeft={2}>
              <Text dimColor>Your conversation is kept — Esc returns to it with all history intact.</Text>
            </Box>
          </Box>
        );
      })()}
      </Box>
      </Box>

      {/* Full-width input box — hidden while a dialog is active (dialog has its own
          input row) so the dialog sits at the visual bottom instead of stranding
          an empty input below it. During the model picker it stays visible but
          unfocused, with picker hints as its placeholder. */}
      {inputBoxVisible && (
        <Box ref={composerBoxRef} flexDirection="column" flexShrink={0}>
          {slashItems.length > 0 && (
            <Box
              flexDirection="column"
              flexShrink={0}
              borderStyle="round"
              borderColor="cyan"
              borderDimColor
              paddingX={1}
              width={Math.max(20, termCols - 2)}
            >
              <Text wrap="truncate-end">
                <Text color="cyan" bold>{slashMenuState?.prefix ? 'Commands' : 'Did you mean'}</Text>
                <Text dimColor>
                  {slashMenuState?.prefix ? '  ·  ↑↓ select  ·  Tab complete  ·  Enter run' : '  ·  ↑↓ select  ·  Tab complete'}
                </Text>
              </Text>
              {slashWindowStart > 0 && (
                <Text dimColor>  ↑ {slashWindowStart} more</Text>
              )}
              {slashItems.slice(slashWindowStart, slashWindowEnd).map((item, offset) => {
                const selected = slashWindowStart + offset === slashSuggestionIdx;
                return (
                  <Text key={item.command} wrap="truncate-end">
                    <Text color={selected ? 'cyan' : undefined} bold={selected}>
                      {selected ? '› ' : '  '}{(item.args ? `${item.command} ${item.args}` : item.command).padEnd(slashNameWidth)}
                    </Text>
                    <Text dimColor>{item.skill ? `skill · ${item.description}` : item.description}</Text>
                  </Text>
                );
              })}
              {slashWindowEnd < slashItems.length && (
                <Text dimColor>  ↓ {slashItems.length - slashWindowEnd} more · keep typing to filter</Text>
              )}
            </Box>
          )}
        <InputBox
          input={input}
          setInput={setInput}
          onSubmit={handleSubmit}
          model={currentModel}
          balance={liveBalance}
          chain={chain}
          walletTail={walletAddress && walletAddress.length >= 4 && !walletAddress.startsWith('not set') ? walletAddress.slice(-4) : undefined}
          sessionCost={totalCost}
          queued={queuedInputs[0] || undefined}
          queuedCount={queuedInputs.length}
          focused={!inPicker && !permissionRequest && !askUserRequest}
          busy={!inPicker && !askUserRequest && (waiting || thinking || tools.size > 0)}
          awaitingApproval={!!permissionRequest}
          awaitingAnswer={!!askUserRequest}
          contextPct={contextPct}
          vimMode={vimEnabled}
          onVimModeChange={setCurrentVimMode}
          placeholderOverride={inPicker ? 'Select a model above · ↑↓ choose · Enter select · Esc cancel' : undefined}
        />
        </Box>
      )}
    </Box>
  );
}

// ─── Launcher ──────────────────────────────────────────────────────────────

export interface InkUIHandle {
  handleEvent: (event: StreamEvent) => void;
  updateModel: (model: string) => void;
  updateBalance: (balance: string) => void;
  onTurnDone: (cb: () => void) => void;
  waitForInput: () => Promise<string | null>;
  onAbort: (cb: () => void) => void;
  cleanup: () => void;
  requestPermission: (toolName: string, description: string) => Promise<'yes' | 'no' | 'always'>;
  requestAskUser: (question: string, options?: string[]) => Promise<string>;
}

export function launchInkUI(opts: {
  model: string;
  workDir: string;
  version: string;
  startupNotes?: string[];
  walletAddress?: string;
  walletBalance?: string;
  initialTranscript?: Array<{ role: 'user' | 'assistant'; text: string }>;
  chain?: string;
  showPicker?: boolean;
  onModelChange?: (model: string, reason?: 'user' | 'system') => void;
}): InkUIHandle {
  let resolveInput: ((value: string | null) => void) | null = null;
  let pendingInput: string | null = null; // Queue for inputs that arrive before waitForInput
  let exiting = false;
  let abortCallback: (() => void) | null = null;
  const restoreTerminalAutoWrap = disableTerminalAutoWrap();
  const restoreBracketedPaste = enableBracketedPaste();
  const restoreTranscriptMouseScroll = enableTranscriptMouseScroll();
  let cleanedUp = false;
  let instance: ReturnType<typeof render> | undefined;

  const cleanup = () => {
    if (cleanedUp) return;
    cleanedUp = true;
    mouse.disable();
    restoreTranscriptMouseScroll?.();
    restoreBracketedPaste?.();
    restoreTerminalAutoWrap?.();
    instance?.unmount();
  };

  instance = render(
    <RunCodeApp
      version={opts.version}
      startupNotes={opts.startupNotes}
      initialModel={opts.model}
      workDir={opts.workDir}
      walletAddress={opts.walletAddress || 'not set — run: franklin setup'}
      walletBalance={opts.walletBalance || 'unknown'}
      initialTranscript={opts.initialTranscript}
      chain={opts.chain || 'base'}
      startWithPicker={opts.showPicker}
      onSubmit={(value) => {
        if (resolveInput) {
          resolveInput(value);
          resolveInput = null;
        } else {
          // Agent loop hasn't called waitForInput yet — queue the input
          pendingInput = value;
        }
      }}
      onModelChange={(model, reason) => { opts.onModelChange?.(model, reason); }}
      onAbort={() => { abortCallback?.(); }}
      onExit={() => {
        exiting = true;
        if (resolveInput) { resolveInput(null); resolveInput = null; }
        cleanup();
      }}
    />,
    {
      exitOnCtrlC: false,
      // Keep Franklin in the terminal's alternate screen so mouse-wheel
      // scrollback cannot reveal the shell/session behind the live UI. Ink
      // restores the original terminal screen when Franklin exits.
      alternateScreen: process.stdin.isTTY && process.stdout.isTTY,
    }
  );

  return {
    handleEvent: (event: StreamEvent) => {
      const ui = (globalThis as Record<string, unknown>).__franklin_ui as {
        handleEvent: (e: StreamEvent) => void;
        updateModel: (m: string) => void;
        updateBalance: (bal: string) => void;
      } | undefined;
      ui?.handleEvent(event);
    },
    updateModel: (model: string) => {
      const ui = (globalThis as Record<string, unknown>).__franklin_ui as {
        updateModel: (m: string) => void;
      } | undefined;
      ui?.updateModel(model);
    },
    updateBalance: (bal: string) => {
      const ui = (globalThis as Record<string, unknown>).__franklin_ui as {
        updateBalance: (bal: string) => void;
      } | undefined;
      ui?.updateBalance(bal);
    },
    onTurnDone: (cb: () => void) => {
      const ui = (globalThis as Record<string, unknown>).__franklin_ui as {
        onTurnDone: (cb: () => void) => void;
      } | undefined;
      ui?.onTurnDone(cb);
    },
    waitForInput: () => {
      if (exiting) return Promise.resolve(null);
      // If user already submitted while we were processing, return immediately
      if (pendingInput !== null) {
        const input = pendingInput;
        pendingInput = null;
        return Promise.resolve(input);
      }
      return new Promise<string | null>((resolve) => { resolveInput = resolve; });
    },
    onAbort: (cb: () => void) => { abortCallback = cb; },
    cleanup,
    requestPermission: (toolName: string, description: string) => {
      const ui = (globalThis as Record<string, unknown>).__franklin_ui as {
        requestPermission: (toolName: string, description: string) => Promise<'yes' | 'no' | 'always'>;
      } | undefined;
      return ui?.requestPermission(toolName, description) ?? Promise.resolve('no' as const);
    },
    requestAskUser: (question: string, options?: string[]) => {
      const ui = (globalThis as Record<string, unknown>).__franklin_ui as {
        requestAskUser: (question: string, options?: string[]) => Promise<string>;
      } | undefined;
      return ui?.requestAskUser(question, options) ?? Promise.resolve('(no response)');
    },
  };
}
