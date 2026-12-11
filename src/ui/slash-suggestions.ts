/**
 * Slash-command menu logic for the terminal composer. Pure functions over the
 * catalogue from src/agent/commands.ts, so the UI rules (what shows, what Enter
 * runs) are testable without rendering Ink.
 */
import type { SlashCommandEntry } from '../agent/commands.js';

export interface SlashMenu {
  /** The `/token` being typed, lower-cased. */
  token: string;
  items: SlashCommandEntry[];
  /**
   * True when the items start with the token. False means the list is a
   * substring fallback for a typo: shown, but Enter never runs one of them.
   */
  prefix: boolean;
}

/** Rows of commands the menu shows at once. */
export const SLASH_MENU_ROWS = 6;

/**
 * Commands matching the slash token being typed, or null when no menu should
 * show: the input is not a slash command, or arguments have started.
 */
export function slashMenu(input: string, commands: readonly SlashCommandEntry[]): SlashMenu | null {
  const trimmed = input.trimStart();
  if (!trimmed.startsWith('/')) return null;
  const token = trimmed.split(/\s/, 1)[0].toLowerCase();
  // Once arguments start the command is chosen; don't cover what they type.
  if (trimmed.length > token.length) return null;

  const byPrefix = commands.filter(c => c.command.startsWith(token));
  if (byPrefix.length > 0) {
    // An exact match leads, so the default highlight is what was typed.
    const exact = byPrefix.filter(c => c.command === token);
    return { token, items: [...exact, ...byPrefix.filter(c => c.command !== token)], prefix: true };
  }
  const needle = token.slice(1);
  const bySubstring = needle ? commands.filter(c => c.command.includes(needle)) : [];
  return bySubstring.length > 0 ? { token, items: bySubstring, prefix: false } : null;
}

/**
 * What Enter submits. Enter runs the highlighted command only when the user
 * can see it and it is what they started typing:
 *   - the menu is on screen (never while the agent is busy or the input is a
 *     recalled history entry, when no menu is drawn);
 *   - the highlighted command starts with the token (typo matches are only
 *     shown, never run);
 *   - a token that is already a command or skill runs as typed unless the
 *     user moved the highlight, so a skill named `/do` runs, not `/doctor`.
 * Anything else is submitted exactly as typed.
 */
export function resolveSlashSubmit(
  submitted: string,
  opts: {
    menu: SlashMenu | null;
    menuVisible: boolean;
    selectedIndex: number;
    isKnown: (token: string) => boolean;
  },
): string {
  const { menu, menuVisible, selectedIndex, isKnown } = opts;
  if (!menu || !menuVisible || !menu.prefix) return submitted;
  if (submitted.toLowerCase() !== menu.token) return submitted;
  if (selectedIndex === 0 && isKnown(menu.token)) return submitted;
  return menu.items[selectedIndex]?.command ?? submitted;
}

/** First visible row of the menu window, keeping the selection in view. */
export function slashMenuWindowStart(total: number, selectedIndex: number, rows = SLASH_MENU_ROWS): number {
  const maxStart = Math.max(0, total - rows);
  return Math.min(maxStart, Math.max(0, selectedIndex - Math.floor(rows / 2)));
}
