/**
 * Token optimization strategies for Franklin.
 *
 * Five layers of optimization to minimize token usage:
 * 1. Tool result size budgeting — cap large outputs, keep preview
 * 2. Thinking block stripping — remove old/invalid thinking from history
 * 3. Time-based cleanup — clear stale tool results after idle gap
 * 4. Adaptive max_tokens — start low (8K), escalate on hit
 * 5. Pre-compact stripping — remove images/docs before summarization
 */

import type { Dialogue, ContentPart, UserContentPart, TextSegment, ImageSegment } from './types.js';
import { peekGatewayModel, warmGatewayModelsCache } from '../gateway-models.js';
import { estimateTokens } from './tokens.js';

// ─── Constants ─────────────────────────────────────────────────────────────

/** Max chars per individual tool result before truncation (history-level safety net) */
const MAX_TOOL_RESULT_CHARS = 32_000;

/** Max aggregate tool result chars per user message */
const MAX_TOOL_RESULTS_PER_MESSAGE_CHARS = 100_000;

/** Preview size when truncating */
const PREVIEW_CHARS = 2_000;

/** Default max_tokens (low to save output slot reservation) */
export const CAPPED_MAX_TOKENS = 16_384;

/** Escalated max_tokens after hitting the cap */
export const ESCALATED_MAX_TOKENS = 65_536;

/** Per-model max output tokens — prevents requesting more than the model supports */
const MODEL_MAX_OUTPUT: Record<string, number> = {
  // Opus 4.8 / 4.7 support 128k output per the BlockRun gateway model entry
  // (anthropic/claude-opus-4.8 maxOutput: 128000). Bumping from 32k to
  // 128k unlocks the full headroom — runaway generations are gated
  // separately by CAPPED_MAX_TOKENS / ESCALATED_MAX_TOKENS budgets.
  'anthropic/claude-fable-5': 128_000,
  'anthropic/claude-opus-5.5': 128_000, // catalog max_output, 2026-11-27
  'anthropic/claude-opus-5': 128_000,
  'anthropic/claude-opus-4.8': 128_000,
  'anthropic/claude-opus-4.7': 128_000,
  'anthropic/claude-opus-4.6': 32_000,
  'anthropic/claude-opus-4.5': 32_000,
  'anthropic/claude-sonnet-5.5': 128_000, // catalog max_output, 2026-11-27
  'anthropic/claude-sonnet-5': 128_000,
  'anthropic/claude-sonnet-4.6': 128_000, // Anthropic-documented; gateway corrected 2026-07-21
  'anthropic/claude-sonnet-4.5': 64_000,
  // Anthropic documents 64000 for Haiku 4.5. Held at 16384 until 2026-07-21
  // because the gateway clamped to 8192 — asking for more only inflated the
  // price quote (quotedOutputTokens scales with the ceiling) while the reply
  // stayed capped. blockrun#266 corrected the gateway and it is live, so the
  // real ceiling is now reachable.
  'anthropic/claude-haiku-4.5': 64_000,
  // Haiku 5.5: catalog max_output, 2026-12-06 (not probed).
  'anthropic/claude-haiku-5.5': 128_000,
  // GPT-6.2 Sol / GPT-6 Luna: catalog max_output, 2026-11-27 (not probed).
  'openai/gpt-6.2-sol': 128_000,
  'openai/gpt-6-luna': 128_000,
  // GPT-6.3 Astra: catalog max_output, 2026-12-11 (not probed).
  'openai/gpt-6.3-astra': 128_000,
  'openai/gpt-5.6-sol': 128_000,
  'openai/gpt-5.6-terra': 128_000,
  'openai/gpt-5.6-luna': 128_000,
  // 128000 is measured, not read off the catalog. The earlier probe that
  // seemed to refute it was invalid — both SDKs rejected max_tokens > 100000
  // client-side, so nothing reached a provider. Re-probed 2026-07-21 with that
  // guard bypassed: both accept 128000, as did every model advertising a
  // ceiling above 100000. The catalog was right; the measurement was broken.
  //
  // Franklin does not run that SDK guard on either request path — the agent
  // loop and the proxy both use raw fetch and import only payment helpers from
  // @blockrun/llm — so these values are independent of whether the SDK-side
  // fix lands. (blockrun-llm#27 / blockrun-llm-ts#15, open at time of writing.)
  'openai/gpt-5.5': 128_000,
  'openai/gpt-5.4': 128_000,
  'openai/gpt-5.4-mini': 128_000,
  'openai/gpt-5.4-nano': 32_768,
  // Probed accepted at 65536 through the live gateway (2026-07-21) — a real
  // request, not a catalog reading. Note this is a FLOOR, not a proven
  // ceiling: 65536 also happens to be ESCALATED_MAX_TOKENS, so nothing here
  // could distinguish a higher true limit even if one exists.
  'openai/gpt-5-mini': 65_536, // retires 2026-12-11 (gateway redirects to gpt-5.6-luna)
  // 2.5 Pro / 2.5 Flash retire 2026-12-01 and 3.5 Flash 2026-11-24 (the
  // gateway redirects each); kept so a pinned id still gets its ceiling.
  'google/gemini-2.5-pro': 65_536,
  'google/gemini-2.5-flash': 65_536,
  'google/gemini-3.5-flash': 65_536,
  // Successors — catalog max_output, 2026-11-27.
  'google/gemini-3.5-flash-lite': 65_536,
  'google/gemini-3.6-flash': 65_536,
  'google/gemini-3.8-flash': 65_536,
  // DeepSeek V4 family — upstream max_output is 65K on V4 Flash + V4 Pro;
  // gateway re-aliased deepseek-chat/-reasoner to V4 Flash modes 2026-05-03.
  'deepseek/deepseek-chat': 65_536,
  'deepseek/deepseek-reasoner': 65_536,
  'deepseek/deepseek-v4-pro': 65_536,
  'deepseek/deepseek-v4.1-flash': 65_536,
  // Grok 4.7 — catalog max_output 16384 (2026-11-27), pinned so a cold
  // catalog cache cannot over-ask.
  'xai/grok-4.7': 16_384,
  // Kimi K3 (flagship, 2026-07) supports 65K output per the BlockRun gateway
  // model entry (max_output: 65536). Without this entry the default 16K cap
  // left users with 4× headroom on the table for long-form coding outputs
  // and dashboard scaffolds the model can otherwise emit in a single response.
  'moonshot/kimi-k3': 65_536,
  // K3.1 Pro (the `kimi` alias since 2026-11-27): catalog max_output 65536
  // (2026-11-28). Pinned so a cold catalog cache does not fall to the 16K cap.
  'moonshot/kimi-k3.1-pro': 65_536,
  'moonshot/kimi-k2.7': 65_536,
  'moonshot/kimi-k2.6': 65_536,
  // Qwen3.7 Max — gateway model entry reports max_output: 65536. Same 4×
  // headroom the K3 entry above recovers; without it the paid model gets the
  // 16K default and truncates mid-answer, burning USDC on continuation calls.
  'qwen/qwen3.7-max': 65_536,
};

/**
 * Get max output tokens for a model.
 *
 * The static table above wins. The gateway catalog is consulted only for
 * models with no entry — its own max_output values are demonstrably wrong for
 * models we do have knowledge of (it reports 8192 for claude-haiku-4.5, which
 * Anthropic documents as 64000), so it is a gap-filler, not a source of truth.
 */
export function getMaxOutputTokens(model: string): number {
  const known = MODEL_MAX_OUTPUT[model];
  if (known) return known;
  const live = peekGatewayModel(model)?.max_output;
  if (live && live > 0) return live;
  warmGatewayModelsCache();
  return 16_384;
}

/** Idle gap (minutes) after which old tool results are cleared.
 * Set to 30 min — a coffee break shouldn't lose tool context.
 * Was 5 min which was too aggressive (comment said 60, code said 5). */
const IDLE_GAP_THRESHOLD_MINUTES = 30;

/** Number of recent tool results to keep during time-based cleanup */
const KEEP_RECENT_TOOL_RESULTS = 3;

// ─── 1. Tool Result Size Budgeting ─────────────────────────────────────────

/**
 * Cap tool result sizes to prevent context bloat.
 * Large results (>50K chars) are truncated with a preview.
 * Per-message aggregate is also capped at 200K chars.
 */
export function budgetToolResults(history: Dialogue[]): Dialogue[] {
  const result: Dialogue[] = [];

  for (const msg of history) {
    if (msg.role !== 'user' || typeof msg.content === 'string' || !Array.isArray(msg.content)) {
      result.push(msg);
      continue;
    }

    let messageTotal = 0;
    let modified = false;
    const budgeted: UserContentPart[] = [];

    for (const part of msg.content as UserContentPart[]) {
      if (part.type !== 'tool_result') {
        budgeted.push(part);
        continue;
      }

      // Decompose tool_result content. Two shapes are valid per
      // CapabilityOutcome (types.ts:38): a bare string OR an array of
      // text + image segments. Pre-fix, we collapsed array content to
      // JSON.stringify(content), which made base64 image bytes count
      // toward the char budget — a 275KB image would tip past the 32K
      // cap, the whole content array (including the image block) got
      // replaced with a truncated text preview, and the image was
      // destroyed before reaching the wire. Verified 2026-05-10 from a
      // gateway log (sonnet-4.6, ~21K input tokens — would have been
      // ~150K with the image present): the tool_result body was a
      // 2KB self-referential string starting with "[Output truncated:
      // 275,952 chars → 2000 preview]\n\n[{\"type\":\"text\"…". Vision
      // hallucinated everything in that session.
      //
      // Fix: only the TEXT segments count toward MAX_TOOL_RESULT_CHARS.
      // Image segments pass through untouched. If text is over budget,
      // truncate ONLY the text — keep the image array alongside.
      const isArrayContent = Array.isArray(part.content);
      const textBlocks: TextSegment[] = isArrayContent
        ? (part.content as Array<TextSegment | ImageSegment>).filter((b): b is TextSegment => b.type === 'text')
        : [];
      const imageBlocks: ImageSegment[] = isArrayContent
        ? (part.content as Array<TextSegment | ImageSegment>).filter((b): b is ImageSegment => b.type === 'image')
        : [];
      const textOnly = isArrayContent
        ? textBlocks.map(b => b.text).join('\n')
        : (part.content as string);
      const size = textOnly.length;

      // Per-tool cap (text-only — images stay)
      if (size > MAX_TOOL_RESULT_CHARS) {
        modified = true;
        // Truncate at line boundary for cleaner output
        let preview = textOnly.slice(0, PREVIEW_CHARS);
        const lastNewline = preview.lastIndexOf('\n');
        if (lastNewline > PREVIEW_CHARS * 0.5) {
          preview = preview.slice(0, lastNewline);
        }
        const truncatedText = `[Output truncated: ${size.toLocaleString()} chars → ${PREVIEW_CHARS} preview]\n\n${preview}\n\n... (${size - PREVIEW_CHARS} chars omitted)`;
        budgeted.push({
          type: 'tool_result',
          tool_use_id: part.tool_use_id,
          content: imageBlocks.length > 0
            ? [{ type: 'text', text: truncatedText }, ...imageBlocks]
            : truncatedText,
          is_error: part.is_error,
        });
        messageTotal += PREVIEW_CHARS + 200;
        continue;
      }

      // Per-message aggregate cap — once exceeded, truncate remaining results.
      // Same rule: drop only the text payload; images survive so multi-image
      // tool flows aren't silently broken when a single chatty text result
      // pushes the message over the cap.
      if (messageTotal + size > MAX_TOOL_RESULTS_PER_MESSAGE_CHARS) {
        modified = true;
        const placeholder = `[Output omitted: message budget exceeded (${MAX_TOOL_RESULTS_PER_MESSAGE_CHARS / 1000}K chars/msg)]`;
        budgeted.push({
          type: 'tool_result',
          tool_use_id: part.tool_use_id,
          content: imageBlocks.length > 0
            ? [{ type: 'text', text: placeholder }, ...imageBlocks]
            : placeholder,
          is_error: part.is_error,
        });
        messageTotal = MAX_TOOL_RESULTS_PER_MESSAGE_CHARS;
        continue;
      }

      budgeted.push(part);
      messageTotal += size;
    }

    result.push(modified ? { role: 'user', content: budgeted } : msg);
  }

  return result;
}

// ─── 2. Thinking Block Stripping ───────────────────────────────────────────

/**
 * Remove thinking blocks from older assistant messages and any unsigned native
 * thinking blocks. Anthropic-compatible APIs require `thinking.signature` when
 * a prior assistant thinking block is replayed; an unsigned block poisons the
 * next request with a 400, so it must never survive into outbound history.
 *
 * Keeps only signed thinking in the most recent N assistant messages (default:
 * last 2 turns). Older thinking blocks are large and not needed after the
 * decision is made.
 */
const KEEP_THINKING_TURNS = 2;

export function stripOldThinking(history: Dialogue[]): Dialogue[] {
  // Find the last N assistant message indices to preserve their thinking
  const assistantIndices: number[] = [];
  for (let i = history.length - 1; i >= 0; i--) {
    if (history[i].role === 'assistant') {
      assistantIndices.push(i);
      if (assistantIndices.length >= KEEP_THINKING_TURNS) break;
    }
  }

  if (assistantIndices.length === 0) return history;
  const keepSet = new Set(assistantIndices);

  const result: Dialogue[] = [];
  let modified = false;

  for (let i = 0; i < history.length; i++) {
    const msg = history[i];

    // Strip old thinking, plus unsigned thinking even on recent turns.
    if (msg.role === 'assistant' && Array.isArray(msg.content)) {
      const filtered = (msg.content as ContentPart[]).filter((part) => {
        if (part.type !== 'thinking') return true;
        const signature = (part as { signature?: unknown }).signature;
        return keepSet.has(i) && typeof signature === 'string' && signature.trim().length > 0;
      });

      if (filtered.length < (msg.content as ContentPart[]).length) {
        modified = true;
        result.push({
          role: 'assistant',
          content: filtered.length > 0 ? filtered : [{ type: 'text', text: '[thinking omitted]' }],
        });
        continue;
      }
    }

    result.push(msg);
  }

  return modified ? result : history;
}

// ─── 3. Time-Based Cleanup ─────────────────────────────────────────────────

/**
 * After an idle gap (>30 min), clear old tool results.
 * When the user comes back after being away, old results are stale anyway.
 */
export function timeBasedCleanup(
  history: Dialogue[],
  lastActivityTimestamp?: number
): { history: Dialogue[]; cleaned: boolean } {
  if (!lastActivityTimestamp) {
    return { history, cleaned: false };
  }

  const gapMs = Date.now() - lastActivityTimestamp;
  if (gapMs < 0) return { history, cleaned: false }; // Clock skew protection
  const gapMinutes = gapMs / 60_000;
  if (gapMinutes < IDLE_GAP_THRESHOLD_MINUTES) {
    return { history, cleaned: false };
  }

  // Find all tool_result positions
  const toolPositions: number[] = [];
  for (let i = 0; i < history.length; i++) {
    const msg = history[i];
    if (
      msg.role === 'user' &&
      Array.isArray(msg.content) &&
      msg.content.length > 0 &&
      typeof msg.content[0] !== 'string' &&
      'type' in msg.content[0] &&
      (msg.content[0] as UserContentPart).type === 'tool_result'
    ) {
      toolPositions.push(i);
    }
  }

  if (toolPositions.length <= KEEP_RECENT_TOOL_RESULTS) {
    return { history, cleaned: false };
  }

  // Clear all but the most recent N
  const toClear = toolPositions.slice(0, -KEEP_RECENT_TOOL_RESULTS);
  const result = [...history];

  for (const pos of toClear) {
    const msg = result[pos];
    if (!Array.isArray(msg.content)) continue;

    const cleared = (msg.content as UserContentPart[]).map((part): UserContentPart => {
      if (part.type === 'tool_result') {
        return {
          type: 'tool_result',
          tool_use_id: part.tool_use_id,
          content: '[Stale tool result cleared after idle gap]',
          is_error: part.is_error,
        };
      }
      return part;
    });

    result[pos] = { role: 'user', content: cleared };
  }

  return { history: result, cleaned: true };
}

// ─── 4. Pre-Compact Stripping ──────────────────────────────────────────────

/**
 * Strip heavy content before sending to compaction model.
 * Removes image/document references since the summarizer can't see them anyway.
 */
export function stripHeavyContent(history: Dialogue[]): Dialogue[] {
  return history.map((msg) => {
    if (typeof msg.content === 'string') return msg;
    if (!Array.isArray(msg.content)) return msg;

    let modified = false;
    const stripped = msg.content.map((part) => {
      // Strip image blocks (if they ever appear)
      if ('type' in part && (part.type as string) === 'image') {
        modified = true;
        return { type: 'text' as const, text: '[image]' };
      }
      // Strip document blocks
      if ('type' in part && (part.type as string) === 'document') {
        modified = true;
        return { type: 'text' as const, text: '[document]' };
      }
      return part;
    });

    return modified ? { ...msg, content: stripped } : msg;
  }) as Dialogue[];
}

// ─── 5. Full Optimization Pipeline ─────────────────────────────────────────

export interface OptimizeOptions {
  debug?: boolean;
  lastActivityTimestamp?: number;
}

/**
 * Run the full optimization pipeline on conversation history.
 * Called before each model request to minimize token usage.
 *
 * Pipeline order (cheapest first):
 * 1. Strip old thinking blocks (free, local)
 * 2. Budget tool results (free, local)
 * 3. Time-based cleanup (free, local, only after idle)
 *
 * Returns the optimized history (may be same reference if no changes).
 */
export function optimizeHistory(
  history: Dialogue[],
  opts?: OptimizeOptions
): Dialogue[] {
  let result = history;
  let changed = false;

  // 1. Strip old thinking
  const stripped = stripOldThinking(result);
  if (stripped !== result) {
    result = stripped;
    changed = true;
    if (opts?.debug) console.error('[franklin] Stripped old thinking blocks');
  }

  // 2. Budget tool results
  const budgeted = budgetToolResults(result);
  if (budgeted !== result) {
    result = budgeted;
    changed = true;
    if (opts?.debug) console.error('[franklin] Budgeted oversized tool results');
  }

  // 3. Time-based cleanup
  const { history: cleaned, cleaned: didClean } = timeBasedCleanup(
    result,
    opts?.lastActivityTimestamp
  );
  if (didClean) {
    result = cleaned;
    changed = true;
    if (opts?.debug) console.error('[franklin] Cleared stale tool results after idle gap');
  }

  return result;
}
