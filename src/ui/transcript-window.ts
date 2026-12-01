/**
 * Transcript viewport model for the interactive Ink UI.
 *
 * The UI runs in the terminal's alternate screen, so Franklin owns the chat
 * history instead of the terminal's scrollback. Every transcript entry is
 * rendered here into terminal rows that are already styled (ANSI) and already
 * wrapped to the terminal's *display* width, so the viewport can window them
 * by row without Ink re-wrapping anything.
 *
 * Width is measured with string-width, not String#length: CJK and most emoji
 * occupy two columns, and a row that is wider than the terminal gets cut off
 * by Ink's truncate-end — measuring by .length silently dropped half of every
 * Chinese line.
 */
import chalk from 'chalk';
import stringWidth from 'string-width';
import wrapAnsi from 'wrap-ansi';
import { stripVTControlCharacters } from 'node:util';
import { renderMarkdown } from './markdown.js';
import { formatTokens, shortModelName } from '../stats/format.js';

/** Max transcript entries kept in memory; older ones stay in the session file. */
export const TRANSCRIPT_ENTRY_CAP = 1000;

export interface TranscriptToolSummary {
  name: string;
  preview?: string;
  error: boolean;
  elapsed: number;
  diff?: { oldLines: string[]; newLines: string[] };
  /** First lines of output, shown for failed tools. */
  errorLines?: string[];
}

export interface TranscriptMessage {
  key: string;
  text: string;
  tokens?: { input: number; output: number; calls: number };
  cost?: number;
  model?: string;
  tier?: string;
  savings?: number;
  ctxPct?: number;
  thinkMs?: number;
  thinkChars?: number;
  /** Completed tool result. `text` is ignored when set. */
  tool?: TranscriptToolSummary;
  /** Pre-styled text (help, notices) — wrapped but not run through markdown. */
  note?: boolean;
}

export interface TranscriptRow {
  key: string;
  /** Styled text that fits in the viewport width. */
  text: string;
}

export interface TranscriptRenderOptions {
  userColor?: string;
}

const SGR_MOUSE_EVENT = /(?:\x1b)?\[<(\d+);\d+;\d+[Mm]/g;
const MAX_INLINE_DIFF_LINES = 8;

export function isSgrMouseInput(input: string): boolean {
  return /^(?:(?:\x1b)?\[<\d+;\d+;\d+[Mm])+$/u.test(input);
}

/** Remove SGR mouse reports that a text field received as typed input. */
export function stripSgrMouse(value: string): string {
  return value.replace(SGR_MOUSE_EVENT, '');
}

/**
 * Wheel delta for an input chunk made only of SGR mouse reports.
 * Positive = wheel up (reveal older content). Null when the chunk is not
 * purely mouse input, so callers can fall through to normal key handling.
 */
export function getTranscriptWheelDelta(input: string): number | null {
  SGR_MOUSE_EVENT.lastIndex = 0;
  let remainder = '';
  let match: RegExpExecArray | null;
  let delta = 0;
  let count = 0;
  let cursor = 0;

  while ((match = SGR_MOUSE_EVENT.exec(input)) !== null) {
    remainder += input.slice(cursor, match.index);
    cursor = match.index + match[0].length;
    count++;
    const button = Number(match[1]);
    if ((button & 0x40) !== 0) delta += (button & 0x03) === 0 ? 1 : -1;
  }
  remainder += input.slice(cursor);
  SGR_MOUSE_EVENT.lastIndex = 0;
  if (remainder.length > 0 || count === 0) return null;
  return delta * 3;
}

/** Display width of a styled string (ANSI ignored, wide glyphs count as 2). */
export function displayWidth(text: string): number {
  return stringWidth(text);
}

/**
 * Wrap styled text to `width` terminal columns. Each input line yields one or
 * more output rows; styles that span a wrap point are re-opened on the next
 * row by wrap-ansi, so markdown bold/links survive wrapping.
 */
export function wrapForTerminal(text: string, width: number): string[] {
  const cols = Math.max(1, Math.floor(width));
  return text
    .split('\n')
    .flatMap(line => wrapAnsi(line, cols, { hard: true, trim: false }).split('\n'));
}

function indentRows(rows: string[], firstPrefix: string, restPrefix = firstPrefix): string[] {
  return rows.map((row, index) => (index === 0 ? firstPrefix : restPrefix) + row);
}

function formatElapsed(ms: number): string {
  return ms >= 1000 ? `${(ms / 1000).toFixed(1)}s` : `${ms}ms`;
}

function renderUser(message: TranscriptMessage, width: number, options: TranscriptRenderOptions): string[] {
  // Resumed transcripts and live prompts both carry a "❯ " marker; normalize
  // to exactly one before styling.
  const content = stripVTControlCharacters(message.text).replace(/^(?:\s*❯\s*)+/, '');
  const style = chalk.hex(options.userColor ?? '#FFD700').bold;
  const body = wrapForTerminal(content, width - 2);
  return ['', ...indentRows(body, '❯ ', '  ').map(row => style(row))];
}

function renderTool(tool: TranscriptToolSummary, width: number): string[] {
  const rows: string[] = [];
  const mark = tool.error ? chalk.red('✗') : chalk.green('✓');
  const preview = tool.preview ? chalk.dim(`(${tool.preview.slice(0, 80)})`) : '';
  rows.push(...indentRows(
    wrapForTerminal(`${mark} ${chalk.bold(tool.name)}${preview}${chalk.dim(` ${formatElapsed(tool.elapsed)}`)}`, width - 2),
    '  ',
  ));

  const detailWidth = width - 7;
  const detail = (line: string, color: (s: string) => string) =>
    // Detail lines stay single-row (like the pre-viewport Static output) so a
    // long diff line can't flood the transcript.
    `    ${color('⎿  ' + truncateToWidth(line, detailWidth))}`;

  if (tool.diff && !tool.error) {
    const { oldLines, newLines } = tool.diff;
    if (oldLines.length <= MAX_INLINE_DIFF_LINES && newLines.length <= MAX_INLINE_DIFF_LINES) {
      rows.push(...oldLines.map(line => detail(`- ${line}`, chalk.red)));
      rows.push(...newLines.map(line => detail(`+ ${line}`, chalk.green)));
    } else {
      rows.push(detail(`${oldLines.length} lines → ${newLines.length} lines`, chalk.dim));
    }
  }
  if (tool.error && tool.errorLines?.length) {
    rows.push(...tool.errorLines.slice(0, 3).map(line => detail(line, chalk.red)));
  }
  return rows;
}

function renderAssistantMeta(message: TranscriptMessage): string | null {
  const tokens = message.tokens;
  if (!tokens || (tokens.input <= 0 && tokens.output <= 0)) return null;
  const parts: string[] = [];
  const label = message.tier
    ? chalk.cyan(`[${message.tier}] `)
    : message.model ? chalk.dim('[direct] ') : '';
  let line = label + chalk.dim(message.model ? `${shortModelName(message.model)}  ·  ` : '');
  parts.push(tokens.calls > 0 && tokens.input === 0
    ? `${tokens.calls} calls`
    : `${formatTokens(tokens.input)} in / ${formatTokens(tokens.output)} out`);
  if (message.cost && message.cost > 0) parts.push(`$${message.cost.toFixed(4)}`);
  line += chalk.dim(parts.join('  ·  '));
  if (message.savings !== undefined && message.savings > 0) {
    line += chalk.green(`  saved ${Math.round(message.savings * 100)}%`);
  }
  if (message.ctxPct !== undefined && message.ctxPct >= 5) {
    const ctx = `  ·  ctx ${message.ctxPct}%`;
    line += message.ctxPct >= 80 ? chalk.red(ctx) : message.ctxPct >= 50 ? chalk.yellow(ctx) : chalk.dim(ctx);
  }
  return line;
}

function renderAssistant(message: TranscriptMessage, width: number): string[] {
  const rows: string[] = [];
  const meta = renderAssistantMeta(message);
  if (meta) rows.push('', chalk.dim('─'.repeat(Math.min(60, width))));
  if (message.thinkMs !== undefined && message.thinkMs >= 500) {
    const tokens = message.thinkChars && message.thinkChars > 20
      ? ` · ~${Math.round(message.thinkChars / 4)} tokens`
      : '';
    rows.push(`  ${chalk.magenta.dim(`✻ Thought for ${(message.thinkMs / 1000).toFixed(1)}s${tokens}`)}`);
  }
  // Render markdown over the whole message (fences, lists and tables need
  // their surrounding lines), then wrap the styled lines to the viewport.
  rows.push(...indentRows(wrapForTerminal(renderMarkdown(message.text), width - 2), '  '));
  if (meta) rows.push(...indentRows(wrapForTerminal(meta, width - 2), '  '), '');
  return rows;
}

function renderMessage(message: TranscriptMessage, width: number, options: TranscriptRenderOptions): string[] {
  if (message.tool) return renderTool(message.tool, width);
  if (message.note) return indentRows(wrapForTerminal(message.text, width - 2), '  ');
  if (message.key.startsWith('user-')) return renderUser(message, width, options);
  return renderAssistant(message, width);
}

// Entries are immutable once committed, so each one renders once per width.
const rowCache = new WeakMap<TranscriptMessage, { width: number; userColor?: string; rows: TranscriptRow[] }>();

/** Convert conversation entries into styled, width-fitted rows for the viewport. */
export function buildTranscriptRows(
  messages: TranscriptMessage[],
  terminalWidth: number,
  options: TranscriptRenderOptions = {},
): TranscriptRow[] {
  // Two columns of slack: several terminals auto-wrap a row that touches the
  // last column, which would shift every row below it.
  const width = Math.max(20, Math.floor(terminalWidth) - 2);
  const rows: TranscriptRow[] = [];
  for (const message of messages) {
    let cached = rowCache.get(message);
    if (!cached || cached.width !== width || cached.userColor !== options.userColor) {
      const rendered = renderMessage(message, width, options);
      cached = {
        width,
        userColor: options.userColor,
        rows: rendered.map((text, index) => ({ key: `${message.key}:${index}`, text })),
      };
      rowCache.set(message, cached);
    }
    rows.push(...cached.rows);
  }
  return rows;
}

/** Cut a styled string to `width` columns, adding an ellipsis when cut. */
export function truncateToWidth(text: string, width: number): string {
  const cols = Math.max(1, Math.floor(width));
  if (stringWidth(text) <= cols) return text;
  const plain = stripVTControlCharacters(text);
  let out = '';
  let used = 0;
  for (const ch of plain) {
    const w = stringWidth(ch);
    if (used + w > cols - 1) break;
    out += ch;
    used += w;
  }
  return `${out}…`;
}

/** Window rows from the bottom; positive scrollFromBottom reveals older chat. */
export function sliceTranscriptWindow(
  rows: TranscriptRow[],
  height: number,
  scrollFromBottom: number,
): { rows: TranscriptRow[]; start: number; end: number } {
  const size = Math.max(1, Math.floor(height));
  const end = Math.max(0, rows.length - Math.max(0, Math.floor(scrollFromBottom)));
  const start = Math.max(0, end - size);
  return { rows: rows.slice(start, end), start, end };
}

/**
 * Window a dialog body from the top. Used by the permission and ask-user
 * dialogs so a long trade plan never pushes the decision row off screen; the
 * caller shows how many lines are hidden above/below.
 */
export function windowDialogBody(
  lines: string[],
  maxRows: number,
  offset: number,
): { visible: string[]; hiddenAbove: number; hiddenBelow: number; maxOffset: number } {
  const size = Math.max(1, Math.floor(maxRows));
  if (lines.length <= size) return { visible: lines, hiddenAbove: 0, hiddenBelow: 0, maxOffset: 0 };
  const maxOffset = lines.length - size;
  const start = Math.min(maxOffset, Math.max(0, Math.floor(offset)));
  return {
    visible: lines.slice(start, start + size),
    hiddenAbove: start,
    hiddenBelow: lines.length - (start + size),
    maxOffset,
  };
}

/** Keep the question and all wrapped options in the same scrollable body. */
export function windowAskUserDialog(
  question: string,
  options: readonly string[],
  width: number,
  terminalRows: number,
  sharedRows: number,
  offset: number,
) {
  const questionLines = wrapForTerminal(question, width);
  const optionLines = options.flatMap((option, i) =>
    indentRows(wrapForTerminal(`${i + 1}. ${option}`, width - 3), '', '   '),
  );
  const lines = [...questionLines, ...optionLines];
  // Margin, header, top border, bottom border, and the first answer row.
  const availableRows = Math.max(1, terminalRows - 5 - sharedRows);
  if (lines.length <= availableRows) {
    return {
      ...windowDialogBody(lines, availableRows, offset),
      questionRows: questionLines.length,
      bodyRows: lines.length,
    };
  }

  // The first and last pages show one marker. Interior pages show both.
  const edgeRows = Math.max(1, availableRows - 1);
  const maxOffset = lines.length - edgeRows;
  const start = Math.min(maxOffset, Math.max(0, Math.floor(offset)));
  const bodyRows = start === 0 || start === maxOffset ? edgeRows : Math.max(1, availableRows - 2);
  return {
    visible: lines.slice(start, start + bodyRows),
    hiddenAbove: start,
    hiddenBelow: lines.length - start - bodyRows,
    maxOffset,
    questionRows: questionLines.length,
    bodyRows,
  };
}
