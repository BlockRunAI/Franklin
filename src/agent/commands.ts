/**
 * Slash command registry for Franklin.
 * Extracted from loop.ts for maintainability.
 *
 * Two types of commands:
 * 1. "Handled" — execute directly, emit events, return { handled: true }
 * 2. "Rewrite" — transform input into a prompt for the agent, return { handled: false, rewritten }
 */

import fs from 'node:fs';
import path from 'node:path';
import { execSync } from 'node:child_process';
import { BLOCKRUN_DIR, VERSION } from '../config.js';
import { estimateHistoryTokens, getAnchoredTokenCount, getContextWindow, resetTokenAnchor } from './tokens.js';
import { forceCompact } from './compact.js';
import { getStatsSummary, recordUsage } from '../stats/tracker.js';
import { resolveModel } from '../ui/model-picker.js';
import type { ModelClient } from './llm.js';
import type { AgentConfig, Dialogue, StreamEvent } from './types.js';
import { isFreeModelId } from '../free-models.js';
import {
  listSessions,
  loadSessionHistory,
  type SessionMeta,
} from '../session/storage.js';
import type { Registry } from '../skills/registry.js';
import { matchSkill } from '../skills/invoke.js';
import type { ParsedSkill } from '../skills/types.js';
import { sanitizeSubprocessEnv } from '../tools/subprocess-env.js';
import { withCurrentDate } from './context.js';

type EventEmitter = (event: StreamEvent) => void;

interface CommandContext {
  history: Dialogue[];
  config: AgentConfig;
  client: ModelClient;
  sessionId: string;
  onEvent: EventEmitter;
  /** Skills loaded for this session — see src/skills/. */
  skillRegistry?: Registry;
  /** Runtime variables substituted into skill bodies before $ARGUMENTS. */
  skillVars?: Record<string, string>;
}

interface CommandResult {
  handled: boolean;      // true = command fully handled, skip agent loop
  rewritten?: string;    // if set, replace input with this prompt
  skill?: ParsedSkill;   // set when the rewrite came from a file-loaded skill
}

// ─── Git helpers ──────────────────────────────────────────────────────────

function gitExec(cmd: string, cwd: string, timeout = 5000, maxBuffer?: number): string {
  return execSync(cmd, {
    env: sanitizeSubprocessEnv(),
    cwd,
    encoding: 'utf-8',
    timeout,
    maxBuffer: maxBuffer || 1024 * 1024,
    stdio: ['pipe', 'pipe', 'pipe'],
  }).trim();
}

function gitCmd(ctx: CommandContext, cmd: string, timeout?: number, maxBuffer?: number): string | null {
  try {
    return gitExec(cmd, ctx.config.workingDir || process.cwd(), timeout, maxBuffer);
  } catch (e) {
    // Prefer stderr (actual git error message) over the noisy "Command failed: ..." header
    const errObj = e as Error & { stderr?: Buffer | string };
    const stderr = errObj.stderr ? String(errObj.stderr).trim() : '';
    // Take only the first meaningful line (git sometimes dumps full usage on errors)
    const firstLine = (stderr || errObj.message || 'unknown').split('\n')[0].trim();
    ctx.onEvent({ kind: 'text_delta', text: `Git: ${firstLine}\n` });
    return null;
  }
}

function emitDone(ctx: CommandContext) {
  ctx.onEvent({ kind: 'turn_done', reason: 'completed' });
}

// ─── Exchange grouping ────────────────────────────────────────────────────────
// An "exchange" = one user text prompt + all following entries until the next
// user text prompt (tool calls, tool results, assistant replies).
// Operating on exchanges — not raw indices — guarantees history stays in valid
// user/assistant alternation after deletion (API rejects non-alternating roles).

interface Exchange {
  userText: string;
  assistantText: string;
  toolNames: string[];
  startIdx: number; // inclusive raw history index
  endIdx: number;   // inclusive raw history index
}

function buildExchanges(history: Dialogue[]): Exchange[] {
  const exchanges: Exchange[] = [];
  let i = 0;
  while (i < history.length) {
    const msg = history[i];
    if (msg.role !== 'user') { i++; continue; }
    const userText = extractText(msg);
    if (!userText) { i++; continue; } // skip tool_result-only user messages

    const startIdx = i;
    let endIdx = i;
    let assistantText = '';
    const toolNames: string[] = [];

    let j = i + 1;
    while (j < history.length) {
      const next = history[j];
      if (next.role === 'user' && extractText(next)) break; // next exchange
      if (next.role === 'assistant') {
        const t = extractText(next);
        if (t && !assistantText) assistantText = t;
        if (Array.isArray(next.content)) {
          for (const p of next.content) {
            if (p.type === 'tool_use' && !toolNames.includes(p.name)) toolNames.push(p.name);
          }
        }
      }
      endIdx = j;
      j++;
    }
    exchanges.push({
      userText: userText.slice(0, 120) + (userText.length > 120 ? '…' : ''),
      assistantText: (assistantText.slice(0, 80) + (assistantText.length > 80 ? '…' : '')) || '(no text)',
      toolNames,
      startIdx,
      endIdx,
    });
    i = j;
  }
  return exchanges;
}

function extractText(msg: Dialogue): string {
  if (typeof msg.content === 'string') return msg.content.trim();
  if (!Array.isArray(msg.content)) return '';
  for (const p of msg.content) {
    if (p.type === 'text' && p.text.trim()) return p.text.trim();
  }
  return '';
}

// ─── Command Definitions ──────────────────────────────────────────────────

// Direct-handled commands (don't go to agent)
const DIRECT_COMMANDS: Record<string, (ctx: CommandContext) => Promise<void> | void> = {
  '/noplan': (ctx) => {
    (ctx.config as unknown as Record<string, unknown>).planDisabled = true;
    ctx.onEvent({ kind: 'text_delta', text: 'Plan-then-execute disabled for this session. Complex tasks will use a single model.\n' });
    emitDone(ctx);
  },
  '/stash': (ctx) => {
    const r = gitCmd(ctx, 'git stash push -m "franklin auto-stash"', 10000);
    if (r !== null) ctx.onEvent({ kind: 'text_delta', text: r ? `${r}\n` : 'No changes to stash.\n' });
    emitDone(ctx);
  },
  '/unstash': (ctx) => {
    const r = gitCmd(ctx, 'git stash pop', 10000);
    if (r !== null) ctx.onEvent({ kind: 'text_delta', text: r ? `${r}\n` : 'Stash applied.\n' });
    emitDone(ctx);
  },
  '/log': (ctx) => {
    const r = gitCmd(ctx, 'git log --oneline -15 --no-color');
    if (r !== null) ctx.onEvent({ kind: 'text_delta', text: r ? `\`\`\`\n${r}\n\`\`\`\n` : 'No commits yet.\n' });
    emitDone(ctx);
  },
  '/status': (ctx) => {
    const r = gitCmd(ctx, 'git status --short --branch');
    if (r !== null) ctx.onEvent({ kind: 'text_delta', text: r ? `\`\`\`\n${r}\n\`\`\`\n` : 'Working tree clean.\n' });
    emitDone(ctx);
  },
  '/diff': (ctx) => {
    // git diff with stat header then full diff
    const stat = gitCmd(ctx, 'git diff --stat --no-color');
    if (stat === null) { emitDone(ctx); return; }
    const full = gitCmd(ctx, 'git diff --no-color');
    if (full === null) { emitDone(ctx); return; }
    if (!stat && !full) {
      ctx.onEvent({ kind: 'text_delta', text: 'No unstaged changes.\n' });
    } else {
      ctx.onEvent({ kind: 'text_delta', text: `\`\`\`diff\n${[stat, full].filter(Boolean).join('\n---\n')}\n\`\`\`\n` });
    }
    emitDone(ctx);
  },
  '/undo': (ctx) => {
    const r = gitCmd(ctx, 'git reset --soft HEAD~1');
    if (r !== null) ctx.onEvent({ kind: 'text_delta', text: `Last commit undone. Changes preserved in staging.\n` });
    emitDone(ctx);
  },
  '/tokens': (ctx) => {
    const { estimated, apiAnchored } = getAnchoredTokenCount(ctx.history);
    const contextWindow = getContextWindow(ctx.config.model);
    const pct = (estimated / contextWindow) * 100;
    // Count tool results and thinking blocks
    let toolResults = 0;
    let thinkingBlocks = 0;
    let totalToolChars = 0;
    for (const msg of ctx.history) {
      if (typeof msg.content === 'string') continue;
      if (!Array.isArray(msg.content)) continue;
      for (const part of msg.content) {
        if ('type' in part) {
          if (part.type === 'tool_result') {
            toolResults++;
            // Sibling of PR #54's tokens.ts fix: image base64 must NOT
            // count toward the displayed char total — `/context` would
            // otherwise show ~70K chars per attached image and confuse
            // the user about why the ring is at 1% but "total tool
            // chars" is huge.
            if (typeof part.content === 'string') {
              totalToolChars += part.content.length;
            } else if (Array.isArray(part.content)) {
              for (const block of part.content) {
                const t = (block as { type?: string }).type;
                if (t === 'text') {
                  totalToolChars += ((block as { text?: string }).text || '').length;
                } else if (t === 'image') {
                  totalToolChars += 6000; // ~1500 tokens × 4 chars/tok
                }
              }
            }
          }
          if (part.type === 'thinking') thinkingBlocks++;
        }
      }
    }
    ctx.onEvent({ kind: 'text_delta', text:
      `**Token Usage**\n` +
      `  Estimated:  ~${estimated.toLocaleString()} tokens ${apiAnchored ? '(API-anchored)' : '(estimated)'}\n` +
      `  Context:    ${(contextWindow / 1000).toFixed(0)}k window (${pct.toFixed(1)}% used)\n` +
      `  Messages:   ${ctx.history.length}\n` +
      `  Tool results: ${toolResults} (${(totalToolChars / 1024).toFixed(0)}KB)\n` +
      `  Thinking:   ${thinkingBlocks} blocks\n` +
      (pct > 80 ? '  ⚠ Near limit — run /compact\n' : '') +
      (pct > 60 ? '' : '  ✓ Healthy\n')
    });
    emitDone(ctx);
  },
  '/help': (ctx) => {
    const ultrathinkOn = (ctx.config as { ultrathink?: boolean }).ultrathink;
    const skills = ctx.skillRegistry
      ? ctx.skillRegistry.list().map(l => ({ name: l.skill.name, description: l.skill.description, hidden: l.skill.hidden }))
      : [];
    const lines = slashCommandSections(skills).map(section => section.title === 'Skills'
      ? `  **Skills:**\n${section.entries.map(e => `    ${e.command.padEnd(23)} ${e.description}`).join('\n')}`
      : `  **${section.title}:** ${section.entries.map(e => (e.usage ? `${e.command} ${e.usage}` : e.command)).join(' · ')}`);
    ctx.onEvent({ kind: 'text_delta', text:
      `**Franklin Commands**\n\n${lines.join('\n')}\n` +
      (ultrathinkOn ? `\n  Ultrathink: ON\n` : '')
    });
    emitDone(ctx);
  },
  '/history': (ctx) => {
    const { history, config } = ctx;
    const modelName = config.model.split('/').pop() || config.model;
    const exchanges = buildExchanges(history);
    let output = '**Conversation History**\n\n';
    if (exchanges.length === 0) {
      output += 'No history in the current session yet.\n';
    } else {
      for (let i = 0; i < exchanges.length; i++) {
        const ex = exchanges[i];
        const tools = ex.toolNames.length > 0 ? ` · used: ${ex.toolNames.join(', ')}` : '';
        output += `[${i + 1}] [user] ${ex.userText}\n`;
        output += `     [${modelName}] ${ex.assistantText}${tools}\n\n`;
      }
    }
    output += 'Use `/delete <number>` to remove exchanges (e.g., `/delete 2` or `/delete 3-5`).\n';
    output += 'Use `/transcript` for the full, un-truncated transcript.\n';
    ctx.onEvent({ kind: 'text_delta', text: output });
    emitDone(ctx);
  },
  '/transcript': (ctx) => {
    // Dump the FULL, un-truncated conversation as a single fresh stdout
    // block. Works around the limitation that the terminal's native
    // scrollback fills up faster than we can render long Franklin sessions
    // — by the time you scroll up to look for the first message, the
    // older Ink output has been pushed out of the terminal's ring buffer.
    // The fresh emit here becomes one contiguous block, so the user can
    // scroll *that* to read everything in order.
    const { history, config } = ctx;
    const modelName = config.model.split('/').pop() || config.model;
    const exchanges = buildExchanges(history);
    if (exchanges.length === 0) {
      ctx.onEvent({ kind: 'text_delta', text: 'No history in the current session yet.\n' });
      emitDone(ctx);
      return;
    }
    let output = `**Full Transcript** — ${exchanges.length} exchange${exchanges.length === 1 ? '' : 's'}, session \`${ctx.sessionId}\`\n\n`;
    output += '─'.repeat(70) + '\n\n';
    for (let i = 0; i < exchanges.length; i++) {
      const ex = exchanges[i];
      // Re-read full text from raw history (buildExchanges truncated).
      const userMsg = history[ex.startIdx];
      const fullUser = extractText(userMsg);
      // Find first assistant text in this exchange (full, not truncated).
      let fullAssistant = '';
      for (let j = ex.startIdx + 1; j <= ex.endIdx; j++) {
        const m = history[j];
        if (m.role === 'assistant') {
          const t = extractText(m);
          if (t && !fullAssistant) fullAssistant = t;
        }
      }
      output += `❯ [${i + 1}] ${fullUser}\n\n`;
      if (fullAssistant) output += `${fullAssistant}\n`;
      if (ex.toolNames.length > 0) {
        output += `\n  _tools: ${ex.toolNames.join(', ')}_\n`;
      }
      output += `\n[${modelName}]\n\n`;
      output += '─'.repeat(70) + '\n\n';
    }
    output += `End of transcript — ${history.length} raw messages, ${exchanges.length} user/assistant exchanges.\n`;
    ctx.onEvent({ kind: 'text_delta', text: output });
    emitDone(ctx);
  },
  '/bug': (ctx) => {
    ctx.onEvent({ kind: 'text_delta', text: 'Report issues at: https://github.com/BlockRunAI/Franklin/issues\n' });
    emitDone(ctx);
  },
  '/version': (ctx) => {
    ctx.onEvent({ kind: 'text_delta', text: `RunCode v${VERSION}\n` });
    emitDone(ctx);
  },
  '/mcp': async (ctx) => {
    const { listMcpServers, listMcpFailures, getMcpStderrTail } = await import('../mcp/client.js');
    const servers = listMcpServers();
    const failures = listMcpFailures();
    let text = '';

    if (servers.length === 0 && failures.length === 0) {
      text = 'No MCP servers connected.\nAdd servers to `~/.blockrun/mcp.json` or `.mcp.json` in your project.\n';
    } else {
      if (servers.length > 0) {
        text += `**${servers.length} MCP server(s) connected:**\n\n`;
        for (const s of servers) {
          const oauthFlag = s.hasOAuth ? (s.oauthAuthorized ? ' · oauth ✓' : ' · oauth ✗') : '';
          const filterNote = s.filtered > 0 ? ` (+${s.filtered} hidden by enabled_tools/disabled_tools)` : '';
          text += `  **${s.name}** [${s.transport}] — ${s.toolCount} tools${filterNote}${oauthFlag}\n`;
          for (const t of s.tools) text += `    · ${t}\n`;
        }
      }
      if (failures.length > 0) {
        text += `\n**${failures.length} MCP server(s) failed to connect:**\n\n`;
        for (const f of failures) {
          text += `  **${f.name}** [${f.transport}] — ${f.reason}\n`;
          if (f.stderrTail.length > 0) {
            text += `    stderr (last ${f.stderrTail.length} lines):\n`;
            for (const line of f.stderrTail.slice(-10)) {
              text += `      | ${line.slice(0, 200)}\n`;
            }
          }
        }
      }
      // Surface live stderr from running stdio servers (debug helper).
      for (const s of servers) {
        const tail = getMcpStderrTail(s.name);
        if (tail.length > 0 && s.transport === 'stdio') {
          text += `\n  ${s.name} recent stderr (${tail.length} lines):\n`;
          for (const line of tail.slice(-5)) {
            text += `    | ${line.slice(0, 200)}\n`;
          }
        }
      }
    }
    ctx.onEvent({ kind: 'text_delta', text });
    emitDone(ctx);
  },
  '/context': async (ctx) => {
    const { estimated, apiAnchored } = getAnchoredTokenCount(ctx.history);
    const contextWindow = getContextWindow(ctx.config.model);
    const pct = (estimated / contextWindow) * 100;
    const usagePct = pct.toFixed(1);
    const warning = pct > 80 ? '  ⚠ Near limit — consider /compact\n' : '';
    ctx.onEvent({ kind: 'text_delta', text:
      `**Session Context**\n` +
      `  Model:      ${ctx.config.model}\n` +
      `  Mode:       ${ctx.config.permissionMode || 'default'}\n` +
      `  Messages:   ${ctx.history.length}\n` +
      `  Tokens:     ~${estimated.toLocaleString()} / ${(contextWindow / 1000).toFixed(0)}k (${usagePct}%)${apiAnchored ? ' ✓' : ' ~'}\n` +
      warning +
      `  Session:    ${ctx.sessionId}\n` +
      `  Directory:  ${ctx.config.workingDir || process.cwd()}\n`
    });
    emitDone(ctx);
  },
  '/doctor': async (ctx) => {
    const checks: string[] = [];
    try { execSync('git --version', { stdio: 'pipe' }); checks.push('✓ git available'); }
    catch { checks.push('✗ git not found'); }
    try { execSync('rg --version', { stdio: 'pipe' }); checks.push('✓ ripgrep available'); }
    catch { checks.push('⚠ ripgrep not found (using native grep fallback)'); }
    const hasWallet = fs.existsSync(path.join(BLOCKRUN_DIR, 'wallet.json'))
      || fs.existsSync(path.join(BLOCKRUN_DIR, 'solana-wallet.json'));
    checks.push(hasWallet ? '✓ wallet configured' : '⚠ no wallet — run: franklin setup');
    checks.push(fs.existsSync(path.join(BLOCKRUN_DIR, 'franklin-config.json')) || fs.existsSync(path.join(BLOCKRUN_DIR, 'runcode-config.json')) ? '✓ config file exists' : '⚠ no config — using defaults');
    // Check MCP
    const { listMcpServers } = await import('../mcp/client.js');
    const mcpServers = listMcpServers();
    checks.push(mcpServers.length > 0
      ? `✓ MCP: ${mcpServers.length} server(s), ${mcpServers.reduce((a, s) => a + s.toolCount, 0)} tools`
      : '⚠ no MCP servers connected');
    checks.push(`✓ model: ${ctx.config.model}`);
    checks.push(`✓ history: ${ctx.history.length} messages, ~${estimateHistoryTokens(ctx.history).toLocaleString()} tokens`);
    checks.push(`✓ session: ${ctx.sessionId}`);
    checks.push(`✓ version: v${VERSION}`);
    ctx.onEvent({ kind: 'text_delta', text: `**Health Check**\n${checks.map(c => '  ' + c).join('\n')}\n` });
    emitDone(ctx);
  },
  '/plan': (ctx) => {
    if (ctx.config.permissionMode === 'plan') {
      ctx.onEvent({ kind: 'text_delta', text: 'Already in plan mode. Use /execute to exit.\n' });
    } else {
      (ctx.config as { permissionMode: string }).permissionMode = 'plan';
      ctx.onEvent({ kind: 'text_delta', text: '**Plan mode active.** Tools restricted to read-only. Use /execute when ready to implement.\n' });
    }
    emitDone(ctx);
  },
  '/ultrathink': (ctx) => {
    const cfg = ctx.config as { ultrathink?: boolean };
    cfg.ultrathink = !cfg.ultrathink;
    if (cfg.ultrathink) {
      ctx.onEvent({ kind: 'text_delta', text:
        '**Ultrathink mode ON.** Extended reasoning active — the model will think deeply before responding.\n' +
        'Use `/ultrathink` again to disable, or `/ultrathink <query>` to send a one-shot deep analysis.\n'
      });
    } else {
      ctx.onEvent({ kind: 'text_delta', text: '**Ultrathink mode OFF.** Normal response mode restored.\n' });
    }
    emitDone(ctx);
  },
  '/dump': (ctx) => {
    const instructions = withCurrentDate(ctx.config.systemInstructions);
    const joined = instructions.join('\n\n---\n\n');
    ctx.onEvent({ kind: 'text_delta', text:
      `**System Prompt** (${instructions.length} section${instructions.length !== 1 ? 's' : ''}):\n\n` +
      `\`\`\`\n${joined.slice(0, 4000)}${joined.length > 4000 ? `\n... (${joined.length - 4000} chars truncated)` : ''}\n\`\`\`\n`
    });
    emitDone(ctx);
  },
  '/execute': (ctx) => {
    if (ctx.config.permissionMode !== 'plan') {
      ctx.onEvent({ kind: 'text_delta', text: 'Not in plan mode. Use /plan to enter.\n' });
    } else {
      (ctx.config as { permissionMode: string }).permissionMode = 'default';
      ctx.onEvent({ kind: 'text_delta', text: '**Execution mode.** All tools enabled with permissions.\n' });
    }
    emitDone(ctx);
  },
  '/sessions': async (ctx) => {
    const sessions = listSessions();
    if (sessions.length === 0) {
      ctx.onEvent({ kind: 'text_delta', text: 'No saved sessions.\n' });
    } else {
      const { formatTokens, formatUsd, shortModelName } = await import('../stats/format.js');
      let text = `**${sessions.length} saved sessions:**\n\n`;
      for (const s of sessions.slice(0, 10)) {
        const date = new Date(s.updatedAt).toLocaleString();
        const dir = s.workDir ? path.basename(s.workDir) : '';
        const current = s.id === ctx.sessionId ? ' (current)' : '';
        const model = shortModelName(s.model);
        const tokens = (s.inputTokens || s.outputTokens)
          ? `  ${formatTokens(s.inputTokens ?? 0)} in / ${formatTokens(s.outputTokens ?? 0)} out`
          : '';
        const cost = s.costUsd ? `  ${formatUsd(s.costUsd)}` : '';
        const saved = s.savedVsOpusUsd && s.savedVsOpusUsd > 0.001
          ? `  saved ${formatUsd(s.savedVsOpusUsd)}`
          : '';
        text += `  ${model} — ${s.messageCount} messages${tokens}${cost}${saved}\n`;
        text += `  ${date} · ${dir}${current}\n\n`;
      }
      if (sessions.length > 10) text += `  ... and ${sessions.length - 10} more\n`;
      text += 'Use /resume to restore the latest session, or /resume <session-id> for a specific one.\n';
      ctx.onEvent({ kind: 'text_delta', text });
    }
    emitDone(ctx);
  },
  '/cost': async (ctx) => {
    const { stats, saved } = getStatsSummary();
    const { getSessionModelBreakdown } = await import('../stats/session-tracker.js');
    const { formatTokens, formatUsd, shortModelName } = await import('../stats/format.js');
    const breakdown = getSessionModelBreakdown();

    let text =
      `**Session Cost**\n` +
      `  Requests: ${stats.totalRequests}\n` +
      `  Cost:     $${stats.totalCostUsd.toFixed(4)} USDC\n` +
      `  Saved:    $${saved.toFixed(2)} vs Opus tier\n` +
      `  Tokens:   ${formatTokens(stats.totalInputTokens)} in / ${formatTokens(stats.totalOutputTokens)} out\n`;

    if (breakdown.length > 0) {
      text += `\n  **By model:**\n`;
      for (const m of breakdown) {
        const name = shortModelName(m.model).padEnd(28);
        const cost = formatUsd(m.costUsd).padStart(8);
        const reqs = `${m.requests} req`.padStart(6);
        const tier = m.lastTier ? `  ${m.lastTier}` : '';
        text += `    ${name} ${cost}  ${reqs}${tier}\n`;
      }
    }

    ctx.onEvent({ kind: 'text_delta', text });
    emitDone(ctx);
  },
  '/clear': (ctx) => {
    ctx.history.length = 0;
    resetTokenAnchor();
    ctx.onEvent({ kind: 'text_delta', text: 'Conversation history cleared.\n' });
    emitDone(ctx);
  },
  '/failures': async (ctx) => {
    const { getFailureStats } = await import('../stats/failures.js');
    const stats = getFailureStats();

    if (stats.total === 0) {
      ctx.onEvent({ kind: 'text_delta', text: 'No failures recorded.\n' });
      emitDone(ctx);
      return;
    }

    let text = `**Failure Log** (${stats.total} total)\n\n`;

    if (stats.byType.size > 0) {
      text += '  **By type:**\n';
      for (const [type, count] of [...stats.byType.entries()].sort((a, b) => b[1] - a[1])) {
        text += `    ${type.padEnd(20)} ${count}\n`;
      }
    }

    if (stats.byTool.size > 0) {
      text += '\n  **By tool:**\n';
      for (const [tool, count] of [...stats.byTool.entries()].sort((a, b) => b[1] - a[1])) {
        text += `    ${tool.padEnd(20)} ${count}\n`;
      }
    }

    if (stats.recentFailures.length > 0) {
      text += '\n  **Recent:**\n';
      for (const f of stats.recentFailures.slice(-5)) {
        const date = new Date(f.timestamp).toLocaleDateString();
        const tool = f.toolName ? ` ${f.toolName}:` : '';
        text += `    [${date}]${tool} ${f.errorMessage.slice(0, 80)}\n`;
      }
    }

    ctx.onEvent({ kind: 'text_delta', text });
    emitDone(ctx);
  },
  '/compact': async (ctx) => {
    const beforeTokens = estimateHistoryTokens(ctx.history);
    const { history: compacted, compacted: didCompact } =
      await forceCompact(ctx.history, ctx.config.model, ctx.client, ctx.config.debug);
    if (didCompact) {
      ctx.history.length = 0;
      ctx.history.push(...compacted);
      resetTokenAnchor();
      const afterTokens = estimateHistoryTokens(ctx.history);
      const saved = beforeTokens - afterTokens;
      const pct = Math.round((saved / beforeTokens) * 100);
      ctx.onEvent({ kind: 'text_delta', text:
        `Compacted: ~${beforeTokens.toLocaleString()} → ~${afterTokens.toLocaleString()} tokens (saved ${pct}%)\n`
      });
    } else {
      ctx.onEvent({ kind: 'text_delta', text:
        `Nothing to compact — history is already minimal (${beforeTokens.toLocaleString()} tokens, ${ctx.history.length} messages).\n`
      });
    }
    emitDone(ctx);
  },
};

// Prompt-rewrite commands (transformed into agent prompts)
const REWRITE_COMMANDS: Record<string, string> = {
  '/commit': 'Review the current git diff and staged changes. Stage relevant files with `git add`, then create a commit with a concise message summarizing the changes. Do NOT push to remote.',
  '/push': 'Push the current branch to the remote repository using `git push`. Show the result.',
  '/pr': 'Create a pull request for the current branch. First check `git log --oneline main..HEAD` to see commits, then use `gh pr create` with a descriptive title and body summarizing the changes. If gh CLI is not available, show the manual steps.',
  '/review': 'Review the current git diff. For each changed file, check for: bugs, security issues, missing error handling, performance problems, and style issues. Provide a brief summary of findings.',
  '/fix': 'Look at the most recent error or issue we discussed and fix it. Check the relevant files, identify the root cause, and apply the fix.',
  '/test': 'Detect the project test framework (look for package.json scripts, pytest, etc.) and run the test suite. Show a summary of results.',
  '/debug': 'Look at the most recent error in this session. Read the relevant source files, analyze the root cause, and suggest a fix with specific code changes.',
  '/init': 'Read the project structure: check package.json (or equivalent), README, and key config files. Summarize: what this project is, main language/framework, entry points, and how to run/test it.',
  '/todo': 'Search the codebase for TODO, FIXME, HACK, and XXX comments using Grep. Show the results grouped by file.',
  '/deps': 'Read the project dependency file (package.json, requirements.txt, go.mod, Cargo.toml, etc.) and list key dependencies with their versions.',
  '/optimize': 'Analyze the codebase for performance issues. Check for: unnecessary re-renders, N+1 queries, missing indexes, unoptimized loops, large bundle sizes, and memory leaks. Provide specific recommendations.',
  '/security': 'Audit the codebase for security issues. Check for: SQL injection, XSS, command injection, hardcoded secrets, insecure dependencies, OWASP top 10 vulnerabilities. Report findings with severity.',
  '/lint': 'Check for code quality issues: unused imports, inconsistent naming, missing type annotations, long functions, duplicated code. Suggest improvements.',
  '/migrate': 'Check for pending database migrations, outdated dependencies, or breaking changes that need addressing. List required migration steps.',
  '/clean': 'Find and remove dead code: unused imports, unreachable code, commented-out blocks, unused variables and functions. Show what would be removed before making changes.',
  '/tasks': 'List all current tasks using the Task tool.',
  '/ultraplan': 'Enter ultraplan mode: create a detailed, step-by-step implementation plan before writing any code. ' +
    'First, thoroughly read ALL relevant files. Map out every dependency and potential side effect. ' +
    'Identify edge cases, security considerations, and performance implications. ' +
    'Then produce a numbered implementation plan with specific file paths, function names, and code changes. ' +
    'Do NOT write any code yet — only the plan.',
};

// Commands with arguments (prefix match → rewrite)
const ARG_COMMANDS: Array<{ prefix: string; rewrite: (arg: string) => string }> = [
  { prefix: '/ultrathink ', rewrite: (a) =>
    `Think deeply, carefully, and thoroughly before responding. ` +
    `Consider multiple approaches, check edge cases, reason through implications step by step, ` +
    `and challenge your initial assumptions. Take your time — quality of reasoning matters more than speed. ` +
    `Now respond to: ${a}`
  },
  { prefix: '/explain ', rewrite: (a) => `Read and explain the code in ${a}. Cover: what it does, key functions/classes, how it connects to the rest of the codebase.` },
  { prefix: '/search ', rewrite: (a) => `Search the codebase for "${a}" using Grep. Show the matching files and relevant code context.` },
  { prefix: '/find ', rewrite: (a) => `Find files matching the pattern "${a}" using Glob. Show the results.` },
  { prefix: '/refactor ', rewrite: (a) => `Refactor: ${a}. Read the relevant code first, then make targeted changes. Explain each change.` },
  { prefix: '/scaffold ', rewrite: (a) => `Create the scaffolding/boilerplate for: ${a}. Generate the file structure and initial code. Ask me if you need clarification on requirements.` },
  { prefix: '/doc ', rewrite: (a) => `Generate documentation for ${a}. Include: purpose, API/interface description, usage examples, and important notes.` },
  { prefix: '/moa ', rewrite: (a) => `Use the MixtureOfAgents tool to get a high-quality answer by querying multiple AI models in parallel: ${a}` },
  { prefix: '/moa', rewrite: () => `Use the MixtureOfAgents tool. Ask me what question I want answered by multiple models.` },
];

// ─── Command catalogue ────────────────────────────────────────────────────
// The slash-command menu (src/ui/slash-suggestions.ts) and the "did you mean"
// hint both read this. Names come from the dispatch tables above plus the
// commands handled inline below and in the terminal UI; COMMAND_INFO adds the
// description and the menu order. test/slash-suggestions.local.mjs fails when
// a dispatchable command has no entry here, so a new command cannot ship
// without showing up in the menu.

/** Dispatched inline in handleSlashCommand rather than through the tables. */
const INLINE_COMMANDS = [
  '/auto', '/brain', '/branch', '/delete', '/dream', '/flush', '/goal', '/insights',
  '/learnings', '/loop', '/market', '/model', '/remember', '/resume', '/session-search', '/wallet',
];

/** Handled by the terminal UI before dispatch (src/ui/app.tsx). */
const UI_COMMANDS = ['/model', '/wallet', '/cost', '/help', '/clear', '/retry', '/vim', '/exit'];

/** Work when typed, but the menu lists only the canonical name. */
const COMMAND_ALIASES: Record<string, string> = {
  '/models': '/model',
  '/balance': '/wallet',
  '/usage': '/cost',
  '/ssearch': '/session-search',
  '/quit': '/exit',
};

/**
 * Description and menu group for every command, in menu order. Franklin is a
 * trading and autonomy agent, so money, autonomy and memory lead and the
 * coding and git macros come last: they still match when typed, but never
 * fill the first screen of a bare `/`.
 */
type CommandGroup = 'wallet' | 'autonomy' | 'memory' | 'session' | 'reasoning' | 'system' | 'code' | 'git';

/** Section titles, in menu and /help order. Installed skills follow `memory`. */
const GROUP_TITLES: Array<[CommandGroup, string]> = [
  ['wallet', 'Wallet & models'],
  ['autonomy', 'Autonomy & market'],
  ['memory', 'Memory'],
  ['session', 'Session'],
  ['reasoning', 'Routing & reasoning'],
  ['system', 'System'],
  ['code', 'Coding'],
  ['git', 'Git'],
];

// `args` names the argument a command cannot run without; `usage` is the
// fuller form /help shows, optional parts in brackets.
const COMMAND_INFO: Record<string, { description: string; group: CommandGroup; args?: string; usage?: string }> = {
  '/model': { description: 'Switch model, or open the picker', group: 'wallet', usage: '[name]' },
  '/wallet': { description: 'Wallet address and balance', group: 'wallet' },
  '/cost': { description: 'What this session has cost', group: 'wallet' },
  '/goal': { description: 'Start or manage a verified autonomous goal', group: 'autonomy', usage: '[objective | status | pause | resume | clear]' },
  '/loop': { description: 'Run a prompt on a schedule', group: 'autonomy', usage: '<interval> <prompt> | list | cancel <id>' },
  '/market': { description: 'Browse and hire paid marketplace skills', group: 'autonomy', usage: '[keyword | info <slug> | run <slug> <input>]' },
  '/remember': { description: 'Save a note to workspace memory', group: 'memory', usage: '<note>' },
  '/brain': { description: 'Browse the knowledge graph', group: 'memory' },
  '/learnings': { description: 'View or clear what Franklin learned about you', group: 'memory', usage: '[clear]' },
  '/flush': { description: "Save this session's durable learnings", group: 'memory' },
  '/dream': { description: 'Consolidate session logs into memory', group: 'memory' },
  '/help': { description: 'All commands and skills', group: 'session' },
  '/clear': { description: 'Clear the conversation', group: 'session' },
  '/retry': { description: 'Resend the last prompt', group: 'session' },
  '/compact': { description: 'Compress conversation history', group: 'session' },
  '/sessions': { description: 'List saved sessions', group: 'session' },
  '/resume': { description: 'Resume a saved session', group: 'session', usage: '[id]' },
  '/session-search': { description: 'Search past sessions', group: 'session', usage: '<query>' },
  '/history': { description: 'Numbered exchanges in this session', group: 'session' },
  '/delete': { description: 'Remove exchanges from this session', group: 'session', usage: '<exchange>' },
  '/transcript': { description: 'Full, untruncated transcript', group: 'session' },
  '/context': { description: 'Model, tokens and mode for this session', group: 'session' },
  '/tokens': { description: 'Context window usage', group: 'session' },
  '/tasks': { description: 'List current tasks', group: 'session' },
  '/dump': { description: 'Show the system prompt', group: 'session' },
  '/auto': { description: 'Go back to automatic model routing', group: 'reasoning' },
  '/plan': { description: 'Plan mode: read-only tools', group: 'reasoning' },
  '/ultraplan': { description: 'Write a detailed plan before acting', group: 'reasoning' },
  '/execute': { description: 'Leave plan mode', group: 'reasoning' },
  '/noplan': { description: 'Turn off plan-then-execute', group: 'reasoning' },
  '/ultrathink': { description: 'Toggle deep reasoning, or ask one question', group: 'reasoning', usage: '[question]' },
  '/moa': { description: 'Ask several models and combine the answers', group: 'reasoning', usage: '[question]' },
  '/insights': { description: 'Usage insights', group: 'system', usage: '[--days N]' },
  '/failures': { description: 'Recent tool and model failures', group: 'system' },
  '/mcp': { description: 'MCP servers and tools', group: 'system' },
  '/doctor': { description: 'Diagnose setup problems', group: 'system' },
  '/version': { description: 'Franklin version', group: 'system' },
  '/bug': { description: 'Report a bug', group: 'system' },
  '/vim': { description: 'Toggle Vim input mode', group: 'system' },
  '/exit': { description: 'Quit Franklin', group: 'system' },
  '/review': { description: 'Review the current changes', group: 'code' },
  '/test': { description: 'Run the project tests', group: 'code' },
  '/fix': { description: 'Fix the last error discussed', group: 'code' },
  '/debug': { description: 'Analyze the latest error', group: 'code' },
  '/explain': { description: 'Explain a file or code', group: 'code', args: '<file>' },
  '/search': { description: 'Search files for text', group: 'code', args: '<text>' },
  '/find': { description: 'Find files by pattern', group: 'code', args: '<pattern>' },
  '/refactor': { description: 'Refactor code', group: 'code', args: '<what to change>' },
  '/scaffold': { description: 'Generate boilerplate', group: 'code', args: '<what to build>' },
  '/doc': { description: 'Write documentation for code', group: 'code', args: '<file>' },
  '/init': { description: 'Summarize this project', group: 'code' },
  '/todo': { description: 'Find TODO and FIXME comments', group: 'code' },
  '/deps': { description: 'List dependencies', group: 'code' },
  '/optimize': { description: 'Look for performance problems', group: 'code' },
  '/security': { description: 'Security audit', group: 'code' },
  '/lint': { description: 'Code quality check', group: 'code' },
  '/migrate': { description: 'Pending migrations and breaking changes', group: 'code' },
  '/clean': { description: 'Find dead code', group: 'code' },
  '/commit': { description: 'Commit the current changes', group: 'git' },
  '/push': { description: 'Push the current branch', group: 'git' },
  '/pr': { description: 'Open a pull request', group: 'git' },
  '/undo': { description: 'Undo the last commit, keep the changes', group: 'git' },
  '/status': { description: 'Git status', group: 'git' },
  '/diff': { description: 'Git diff', group: 'git' },
  '/log': { description: 'Recent commits', group: 'git' },
  '/branch': { description: 'Show or switch branches', group: 'git', usage: '[name]' },
  '/stash': { description: 'Stash changes', group: 'git' },
  '/unstash': { description: 'Reapply stashed changes', group: 'git' },
};

/**
 * Commands that only dispatch with an argument (`/explain <file>`): an ARG
 * prefix with a trailing space and no bare form. The menu completes these into
 * the composer instead of sending them, and a bare one prints its usage.
 */
function commandsNeedingArgs(): string[] {
  return ARG_COMMANDS
    .filter(c => c.prefix.endsWith(' '))
    .map(c => c.prefix.trim())
    .filter(name => !(name in DIRECT_COMMANDS) && !ARG_COMMANDS.some(c => c.prefix === name));
}

/** Every built-in command name that dispatches, aliases included. */
export function builtInSlashCommandNames(): string[] {
  return [...new Set([
    ...Object.keys(DIRECT_COMMANDS),
    ...Object.keys(REWRITE_COMMANDS),
    ...ARG_COMMANDS.map(c => c.prefix.trim()),
    ...INLINE_COMMANDS,
    ...UI_COMMANDS,
    ...Object.keys(COMMAND_ALIASES),
  ])];
}

export interface SlashCommandEntry {
  command: string;
  description: string;
  /** Argument hint, set when the command does nothing without one. */
  args?: string;
  /** Usage shown by /help (required or optional arguments). */
  usage?: string;
  /** Coding and git macros sort after everything else. */
  code: boolean;
  skill: boolean;
}

export interface SlashCommandSection {
  title: string;
  entries: SlashCommandEntry[];
}

export interface SlashSkillInfo {
  name: string;
  description: string;
  /** Hidden skills still run when typed but are not listed. */
  hidden?: boolean;
}

/**
 * The command catalogue as titled sections, in menu and /help order: wallet
 * and models, autonomy and market, memory, then installed skills, then the
 * session, reasoning and system commands, with coding and git last. A skill
 * that shares a built-in's name is left out, because the built-in wins at
 * dispatch; hidden skills run when typed but are not listed.
 */
export function slashCommandSections(skills: readonly SlashSkillInfo[] = []): SlashCommandSection[] {
  const builtIns = new Set(builtInSlashCommandNames());
  const needsArgs = new Set(commandsNeedingArgs());
  const sections: SlashCommandSection[] = [];
  for (const [group, title] of GROUP_TITLES) {
    const entries = Object.entries(COMMAND_INFO)
      .filter(([, info]) => info.group === group)
      .map(([command, info]): SlashCommandEntry => ({
        command,
        description: info.description,
        ...(needsArgs.has(command) ? { args: info.args ?? '<argument>' } : {}),
        ...(info.usage ?? (needsArgs.has(command) ? info.args ?? '<argument>' : undefined)
          ? { usage: info.usage ?? info.args ?? '<argument>' } : {}),
        code: group === 'code' || group === 'git',
        skill: false,
      }));
    sections.push({ title, entries });
    if (group === 'memory') {
      const skillEntries = skills
        .filter(sk => !sk.hidden && !builtIns.has(`/${sk.name}`))
        // Skill descriptions can be multi-line YAML; the menu gives each one row.
        .map(sk => ({
          command: `/${sk.name}`,
          description: sk.description.replace(/\s+/g, ' ').trim(),
          code: false,
          skill: true,
        }));
      if (skillEntries.length > 0) sections.push({ title: 'Skills', entries: skillEntries });
    }
  }
  return sections;
}

/** The catalogue as one list, in menu order (see slashCommandSections). */
export function listSlashCommands(skills: readonly SlashSkillInfo[] = []): SlashCommandEntry[] {
  return slashCommandSections(skills).flatMap(section => section.entries);
}

/**
 * True when `token` (e.g. `/wallet`) already names a command or skill.
 * Built-ins ignore case (the UI lower-cases them); skills dispatch by their
 * exact name, so they are compared as typed.
 */
export function isKnownSlashCommand(token: string, skills: readonly SlashSkillInfo[] = []): boolean {
  return builtInSlashCommandNames().includes(token.toLowerCase()) || isSkillSlashCommand(token, skills);
}

/** True when `token` is exactly `/<name>` of an installed skill, hidden or not. */
export function isSkillSlashCommand(token: string, skills: readonly SlashSkillInfo[] = []): boolean {
  return skills.some(s => `/${s.name}` === token);
}

// ─── Main dispatch ────────────────────────────────────────────────────────

/**
 * Handle a slash command. Returns result indicating what happened.
 */
export async function handleSlashCommand(
  input: string,
  ctx: CommandContext
): Promise<CommandResult> {
  // Direct-handled commands
  if (input in DIRECT_COMMANDS) {
    await DIRECT_COMMANDS[input](ctx);
    return { handled: true };
  }

  // /session-search <query> — full-text search past sessions
  if (
    input === '/session-search' ||
    input.startsWith('/session-search ') ||
    input === '/ssearch' ||
    input.startsWith('/ssearch ')
  ) {
    const prefix = input.startsWith('/ssearch') ? '/ssearch' : '/session-search';
    const query = input === prefix ? '' : input.slice(prefix.length + 1).trim();
    if (!query) {
      ctx.onEvent({ kind: 'text_delta', text:
        'Usage: /session-search <query>\n' +
        'Finds past sessions whose messages match the query.\n' +
        'Use quotes for phrase search: /session-search "payment loop"\n'
      });
      emitDone(ctx);
      return { handled: true };
    }
    const { searchSessions, formatSearchResults } = await import('../session/search.js');
    const matches = searchSessions(query, { limit: 10 });
    ctx.onEvent({ kind: 'text_delta', text: formatSearchResults(matches, query) });
    emitDone(ctx);
    return { handled: true };
  }

  // /goal — cross-turn autonomous objective. `/goal <objective>` plans and
  // starts it; status / pause / resume / clear manage it.
  if (input === '/goal' || input.startsWith('/goal ')) {
    const arg = input.slice('/goal'.length).trim();
    const { getActiveGoal, setActiveGoal, updateActiveGoal, createGoal, savePlan, loadPlan } =
      await import('../goal/store.js');
    const { runPlanner, mineNextStep } = await import('../goal/engine.js');
    const { goalMaxTurns } = await import('../goal/types.js');
    const { updateSessionMeta } = await import('../session/storage.js');
    const active = getActiveGoal();

    if (!arg || arg === 'status') {
      if (!active) {
        ctx.onEvent({ kind: 'text_delta', text:
          'No active goal.\nUsage: /goal <objective> · /goal status · /goal pause · /goal resume · /goal clear\n' });
      } else {
        const nextStep = mineNextStep(loadPlan(active.id));
        ctx.onEvent({ kind: 'text_delta', text:
          `Goal ${active.id} (${active.kind}) — ${active.status}\n` +
          `  Objective: ${active.objective}\n` +
          `  Turns used: ${active.turnsUsed}/${goalMaxTurns()} · verification rounds: ${active.rounds.length}\n` +
          `  Spend: $${active.budget.spentUsd.toFixed(4)}${active.budget.maxUsd ? ` / $${active.budget.maxUsd.toFixed(2)}` : ''}\n` +
          (active.verifierGaps.length ? `  Open gaps:\n${active.verifierGaps.map(g => `    - ${g}`).join('\n')}\n` : '') +
          (active.blockedReason ? `  Blocked: ${active.blockedReason}\n` : '') +
          (nextStep ? `  Next step: ${nextStep}\n` : '')
        });
      }
      emitDone(ctx);
      return { handled: true };
    }

    if (arg === 'pause') {
      if (active && (active.status === 'active' || active.status === 'verifying')) {
        updateActiveGoal({ status: 'paused', blockedReason: 'paused by user' });
        ctx.onEvent({ kind: 'text_delta', text: `Goal ${active.id} paused. /goal resume to continue.\n` });
      } else {
        ctx.onEvent({ kind: 'text_delta', text: 'No running goal to pause.\n' });
      }
      emitDone(ctx);
      return { handled: true };
    }

    if (arg === 'resume') {
      if (active && (active.status === 'paused' || active.status === 'blocked')) {
        updateActiveGoal({ status: 'active', blockedReason: undefined });
        emitDone(ctx);
        return { handled: false, rewritten: 'Resume working the active goal from where it stopped. Address open verification gaps first.' };
      }
      ctx.onEvent({ kind: 'text_delta', text: 'No paused/blocked goal to resume.\n' });
      emitDone(ctx);
      return { handled: true };
    }

    if (arg === 'clear') {
      if (active) {
        updateActiveGoal({ status: 'abandoned' });
        setActiveGoal(null);
        updateSessionMeta(ctx.sessionId, { goalId: '' });
        ctx.onEvent({ kind: 'text_delta', text: `Goal ${active.id} abandoned.\n` });
      } else {
        ctx.onEvent({ kind: 'text_delta', text: 'No active goal.\n' });
      }
      emitDone(ctx);
      return { handled: true };
    }

    if (active && active.status !== 'completed' && active.status !== 'abandoned') {
      ctx.onEvent({ kind: 'text_delta', text:
        `A goal is already active (${active.id}: ${active.objective.slice(0, 60)}). ` +
        'Finish it or /goal clear before starting a new one.\n' });
      emitDone(ctx);
      return { handled: true };
    }

    // New objective: plan it, arm it, kick off the first working turn.
    ctx.onEvent({ kind: 'text_delta', text: '*[goal] planning…*\n' });
    try {
      const abortCtl = new AbortController();
      const engineCtx = {
        client: ctx.client,
        model: ctx.config.model,
        capabilities: ctx.config.capabilities,
        workingDir: ctx.config.workingDir ?? process.cwd(),
        signal: abortCtl.signal,
      };
      const { kind, planMd } = await runPlanner(engineCtx, arg);
      if (!planMd || planMd.length < 50) {
        ctx.onEvent({ kind: 'text_delta', text: 'Goal planning produced no usable plan — try rephrasing the objective.\n' });
        emitDone(ctx);
        return { handled: true };
      }
      const goal = createGoal({ objective: arg, kind, maxUsd: ctx.config.maxSpendUsd });
      savePlan(goal.id, planMd);
      setActiveGoal(goal);
      updateSessionMeta(ctx.sessionId, { goalId: goal.id });
      ctx.onEvent({ kind: 'text_delta', text:
        `Goal ${goal.id} armed (${kind}).\n\n${planMd}\n\n` +
        '*The agent now works this goal autonomously across turns. Esc pauses; /goal status inspects; /goal clear abandons.*\n' });
      return {
        handled: false,
        rewritten: 'Begin working the active goal now: follow the goal plan in your context, starting with the first checklist item.',
      };
    } catch (err) {
      ctx.onEvent({ kind: 'text_delta', text: `Goal planning failed: ${(err as Error).message}\n` });
      emitDone(ctx);
      return { handled: true };
    }
  }

  // /remember <note> — append a note to the workspace's curated memory.
  if (input === '/remember' || input.startsWith('/remember ')) {
    const note = input.slice('/remember'.length).trim();
    if (!note) {
      ctx.onEvent({ kind: 'text_delta', text: 'Usage: /remember <note> — saved to this workspace\'s MEMORY.md\n' });
      emitDone(ctx);
      return { handled: true };
    }
    const { appendUnderHeading, workspaceMemoryPath, memoryEnabled } = await import('../memory/store.js');
    if (!memoryEnabled()) {
      ctx.onEvent({ kind: 'text_delta', text: 'Memory is disabled (FRANKLIN_MEMORY=0).\n' });
      emitDone(ctx);
      return { handled: true };
    }
    const target = workspaceMemoryPath(ctx.config.workingDir ?? process.cwd());
    appendUnderHeading(target, 'Notes', note);
    ctx.onEvent({ kind: 'text_delta', text: `Memory saved to ${target}\n` });
    emitDone(ctx);
    return { handled: true };
  }

  // /flush — LLM capture of this session's durable learnings into a session log.
  if (input === '/flush') {
    const { flushSessionMemory } = await import('../memory/capture.js');
    ctx.onEvent({ kind: 'text_delta', text: '*[memory] capturing durable learnings…*\n' });
    try {
      const written = await flushSessionMemory({
        client: ctx.client,
        model: ctx.config.model,
        workDir: ctx.config.workingDir ?? process.cwd(),
        sessionId: ctx.sessionId,
        history: ctx.history,
      });
      ctx.onEvent({ kind: 'text_delta', text: written
        ? `Session learnings flushed to ${written}\n`
        : 'Nothing durable to capture from this session.\n' });
    } catch (err) {
      ctx.onEvent({ kind: 'text_delta', text: `Flush failed: ${(err as Error).message}\n` });
    }
    emitDone(ctx);
    return { handled: true };
  }

  // /dream — consolidate accumulated session logs into curated MEMORY.md.
  if (input === '/dream') {
    const { runDream } = await import('../memory/dream.js');
    ctx.onEvent({ kind: 'text_delta', text: '*[memory] consolidating…*\n' });
    try {
      const result = await runDream({
        client: ctx.client,
        model: ctx.config.model,
        workDir: ctx.config.workingDir ?? process.cwd(),
        force: true,
      });
      ctx.onEvent({ kind: 'text_delta', text: result.consolidated
        ? `Consolidated ${result.logsConsumed} session log(s) into curated memory.\n`
        : `Nothing consolidated: ${result.reason}\n` });
    } catch (err) {
      ctx.onEvent({ kind: 'text_delta', text: `Dream failed: ${(err as Error).message}\n` });
    }
    emitDone(ctx);
    return { handled: true };
  }

  // /loop — durable recurring prompts. `/loop 5m check BTC price`,
  // `/loop list`, `/loop cancel <id>`. Fires immediately, then repeats.
  if (input === '/loop' || input.startsWith('/loop ')) {
    const arg = input.slice('/loop'.length).trim();
    const { createScheduledTask, deleteScheduledTask, listScheduledTasks } =
      await import('../scheduler/store.js');
    const { parseInterval, formatInterval, MIN_INTERVAL_SEC } = await import('../scheduler/types.js');

    if (!arg || arg === 'list') {
      const tasks = listScheduledTasks();
      if (tasks.length === 0) {
        ctx.onEvent({ kind: 'text_delta', text:
          'No scheduled loops.\n' +
          'Usage: /loop <interval> <prompt>   (interval like 90s, 5m, 2h, 1d; min 60s)\n' +
          '       /loop list · /loop cancel <id>\n'
        });
      } else {
        const lines = tasks.map(t =>
          `  ${t.id} · every ${formatInterval(t.intervalSec)} · fired ${t.firedCount}× · next ${new Date(t.nextFireAt).toLocaleString()}\n    ${t.prompt.slice(0, 100)}`
        );
        ctx.onEvent({ kind: 'text_delta', text: `${tasks.length} scheduled loop(s):\n${lines.join('\n')}\n` });
      }
      emitDone(ctx);
      return { handled: true };
    }

    if (arg.startsWith('cancel')) {
      const id = arg.slice('cancel'.length).trim();
      const removed = id ? deleteScheduledTask(id) : false;
      ctx.onEvent({ kind: 'text_delta', text: removed
        ? `Cancelled loop ${id}.\n`
        : `Usage: /loop cancel <id> — see /loop list for ids.\n`
      });
      emitDone(ctx);
      return { handled: true };
    }

    const m = arg.match(/^(\S+)\s+([\s\S]+)$/);
    const intervalSec = m ? parseInterval(m[1]) : null;
    if (!m || intervalSec === null) {
      ctx.onEvent({ kind: 'text_delta', text:
        `Usage: /loop <interval> <prompt> — interval like 90s, 5m, 2h, 1d (min ${MIN_INTERVAL_SEC}s).\n`
      });
      emitDone(ctx);
      return { handled: true };
    }
    const created = createScheduledTask({
      prompt: m[2].trim(),
      intervalSec,
      sessionId: ctx.sessionId,
      recurring: true,
      durable: true,
      fireImmediately: true,
    });
    if ('error' in created) {
      ctx.onEvent({ kind: 'text_delta', text: `Could not schedule: ${created.error}\n` });
    } else {
      ctx.onEvent({ kind: 'text_delta', text:
        `Loop ${created.id} scheduled: every ${formatInterval(created.intervalSec)}, firing now and expiring ` +
        `${new Date(created.expiresAt).toLocaleDateString()}. Cancel with /loop cancel ${created.id}.\n`
      });
    }
    emitDone(ctx);
    return { handled: true };
  }

  // /market [keyword | info <slug> | run <slug> <input>] — browse + hire paid
  // skills from the BlockRun agent marketplace (business.blockrun.ai). Browsing
  // and search are free GETs; `run` pays ONE standard x402 from the wallet.
  if (input === '/market' || input.startsWith('/market ')) {
    const arg = input.slice('/market'.length).trim();
    const { fetchCatalog, runMarketSkill, formatCatalogList, formatSkillCard, fmtUsd } =
      await import('../market/client.js');

    // run <slug> <input> — the only paid path.
    if (/^run(\s|$)/.test(arg)) {
      const runMatch = arg.match(/^run\s+(\S+)\s+([\s\S]+)$/);
      if (!runMatch) {
        ctx.onEvent({ kind: 'text_delta', text: 'Usage: /market run <slug> <input>\n' });
        emitDone(ctx);
        return { handled: true };
      }
      const [, slug, skillInput] = runMatch;
      ctx.onEvent({ kind: 'text_delta', text: `Hiring ${slug}…\n` });
      const outcome = await runMarketSkill(slug, skillInput);
      // Record the on-chain spend so the human /market run path is visible to
      // the audit ledger, /cost, and the --max-spend accumulator (parity with
      // the agent_talent tool path).
      try { recordUsage(`market:run:${slug}`, 0, 0, outcome.paidUsd, 0); } catch { /* best-effort */ }
      if (!outcome.ok) {
        ctx.onEvent({ kind: 'text_delta', text: `Could not run ${slug}: ${outcome.error}. No charge.\n` });
      } else {
        const tx = outcome.txHash ? `  .  tx ${outcome.txHash.slice(0, 12)}…` : '';
        ctx.onEvent({ kind: 'text_delta', text: `Paid ${fmtUsd(outcome.paidUsd)}${tx}\n\n${outcome.result ?? ''}\n` });
      }
      emitDone(ctx);
      return { handled: true };
    }

    // info <slug> — detail card.
    if (/^info(\s|$)/.test(arg)) {
      const slug = arg.slice('info'.length).trim();
      if (!slug) {
        ctx.onEvent({ kind: 'text_delta', text: 'Usage: /market info <slug>\n' });
        emitDone(ctx);
        return { handled: true };
      }
      try {
        const skills = await fetchCatalog({ limit: 200 });
        const skill = skills.find((s) => s.slug === slug);
        ctx.onEvent({ kind: 'text_delta', text: skill ? formatSkillCard(skill) : `No skill "${slug}" in the marketplace.\n` });
      } catch (err) {
        ctx.onEvent({ kind: 'text_delta', text: `Could not reach the marketplace: ${(err as Error).message}\n` });
      }
      emitDone(ctx);
      return { handled: true };
    }

    // (no arg) browse the top skills, or <keyword> to search — both free.
    try {
      const TOP = 12;
      const skills = await fetchCatalog({ limit: 200, query: arg || undefined });
      const shown = arg ? skills : skills.slice(0, TOP);
      const heading = arg
        ? `Agent talents — ${shown.length} skill(s) matching "${arg}":`
        : `Agent talents — top ${shown.length}${skills.length > TOP ? ` of ${skills.length}` : ''}:`;
      ctx.onEvent({ kind: 'text_delta', text: formatCatalogList(shown, { heading }) });
    } catch (err) {
      ctx.onEvent({ kind: 'text_delta', text: `Could not reach the marketplace: ${(err as Error).message}\n` });
    }
    emitDone(ctx);
    return { handled: true };
  }

  // /insights [--days N] — rich usage insights
  if (input === '/insights' || input.startsWith('/insights ')) {
    const daysMatch = input.match(/--days\s+(\d+)/);
    const days = daysMatch ? parseInt(daysMatch[1], 10) : 30;
    const { generateInsights, formatInsights } = await import('../stats/insights.js');
    const report = generateInsights(days);
    ctx.onEvent({ kind: 'text_delta', text: formatInsights(report, days) });
    emitDone(ctx);
    return { handled: true };
  }

  // /learnings — view or clear per-user learnings
  if (input === '/learnings' || input.startsWith('/learnings ')) {
    const { loadLearnings, decayLearnings, saveLearnings } = await import('../learnings/store.js');
    const { loadExperiences, saveExperiences } = await import('../learnings/experience.js');
    const arg = input.slice('/learnings'.length).trim();
    if (arg === 'clear lessons') {
      saveExperiences([]);
      ctx.onEvent({ kind: 'text_delta', text: 'All verified lessons cleared.\n' });
    } else if (arg === 'clear') {
      saveLearnings([]);
      ctx.onEvent({ kind: 'text_delta', text: 'All learnings cleared (verified lessons kept — `/learnings clear lessons` removes those).\n' });
    } else {
      const lessons = loadExperiences();
      if (lessons.length > 0) {
        const live = lessons.filter(l => l.verdict !== 'confounded');
        const confounded = lessons.length - live.length;
        let text = `**Lessons verified by goal outcomes** (${live.length}${confounded ? `, ${confounded} confounded` : ''})\n\n`;
        for (const l of live.sort((a, b) => b.times_confirmed - a.times_confirmed)) {
          const where = l.scope.wallet ? `wallet ${l.scope.wallet}` : `workspace ${l.scope.workspace}`;
          text += `  [${l.verdict}/${l.confidence}] ${l.lesson}\n`;
          text += `      when: ${l.cue}\n`;
          text += `      evidence: goal ${l.evidence.goalId}, ${l.evidence.roundsRefuted} refuted round(s), closed: ${l.evidence.closedGaps.join('; ') || '—'} · ${where} · ×${l.times_confirmed}\n`;
        }
        ctx.onEvent({ kind: 'text_delta', text: text + '\n' });
      }
      let learnings = loadLearnings();
      if (learnings.length === 0) {
        ctx.onEvent({ kind: 'text_delta', text: 'No learnings yet. Franklin learns your preferences over time.\n' });
      } else {
        learnings = decayLearnings(learnings);
        const sorted = [...learnings].sort(
          (a, b) => (b.confidence * b.times_confirmed) - (a.confidence * a.times_confirmed)
        );
        let text = `**Personal Learnings** (${sorted.length})\n\n`;
        for (const l of sorted) {
          const conf = l.confidence >= 0.8 ? 'high' : l.confidence >= 0.5 ? 'mid' : 'low';
          text += `  [${conf}] ${l.learning} (×${l.times_confirmed})\n`;
        }
        text += '\nUse `/learnings clear` to reset.\n';
        ctx.onEvent({ kind: 'text_delta', text });
      }
    }
    emitDone(ctx);
    return { handled: true };
  }

  // /brain — view knowledge graph entities
  if (input === '/brain' || input.startsWith('/brain ')) {
    const { searchEntities, loadEntities, getEntityObservations, getEntityRelations, getBrainStats, loadObservations } = await import('../brain/store.js');
    const arg = input.slice('/brain'.length).trim();

    if (!arg) {
      const stats = getBrainStats();
      if (stats.entities === 0) {
        ctx.onEvent({ kind: 'text_delta', text: 'Brain is empty. Franklin learns entities (people, projects, companies) from your conversations over time.\n' });
      } else {
        const entities = loadEntities().sort((a, b) => b.reference_count - a.reference_count);
        let text = `**Franklin Brain** (${stats.entities} entities, ${stats.observations} facts, ${stats.relations} relations)\n\n`;
        for (const e of entities.slice(0, 20)) {
          text += `  ${e.type === 'person' ? '👤' : e.type === 'company' ? '🏢' : e.type === 'project' ? '📦' : '💡'} **${e.name}** (${e.type}, ×${e.reference_count})\n`;
        }
        if (entities.length > 20) text += `  ... and ${entities.length - 20} more\n`;
        text += '\nSearch: `/brain <name>` for details.\n';
        ctx.onEvent({ kind: 'text_delta', text });
      }
    } else {
      const results = searchEntities(arg, 5);
      if (results.length === 0) {
        ctx.onEvent({ kind: 'text_delta', text: `No entities matching "${arg}".\n` });
      } else {
        let text = '';
        for (const e of results) {
          text += `**${e.name}** (${e.type})\n`;
          if (e.aliases.length > 0) text += `  Aliases: ${e.aliases.join(', ')}\n`;
          const obs = getEntityObservations(e.id).slice(0, 5);
          for (const o of obs) {
            text += `  - ${o.content}\n`;
          }
          const rels = getEntityRelations(e.id);
          const allEntities = loadEntities();
          for (const r of rels.slice(0, 3)) {
            const other = allEntities.find(x => x.id === (r.from_id === e.id ? r.to_id : r.from_id));
            if (other) text += `  → ${r.type} ${other.name}\n`;
          }
          text += '\n';
        }
        ctx.onEvent({ kind: 'text_delta', text });
      }
    }
    emitDone(ctx);
    return { handled: true };
  }

  // /auto — hard-reset to smart routing regardless of current state.
  // Shortcut for `/model auto`. Fixes the common "I got stuck on a model
  // and want Franklin to pick again" scenario without typing the long form.
  if (input === '/auto') {
    ctx.config.model = 'blockrun/auto';
    ctx.config.baseModel = 'blockrun/auto';
    ctx.config.onModelChange?.('blockrun/auto', 'user');
    ctx.onEvent({ kind: 'text_delta', text: `Model → **Auto** (smart routing re-enabled)\n` });
    emitDone(ctx);
    return { handled: true };
  }

  // /model — show current model or switch with /model <name>
  if (input === '/model' || input.startsWith('/model ')) {
    if (input === '/model') {
      ctx.onEvent({ kind: 'text_delta', text:
        `Current model: **${ctx.config.model}**\n` +
        `Switch with: \`/model <name>\` (e.g. \`/model sonnet\`, \`/model free\`, \`/model gemini\`)\n`
      });
    } else {
      const raw = input.slice(7).trim();
      // Reject obvious garbage before resolveModel gets it — prevents wedge
      // strings with shell metacharacters or newlines ending up in config.
      if (!/^[a-zA-Z0-9/_.-]+$/.test(raw)) {
        ctx.onEvent({ kind: 'text_delta', text: `Invalid model name. Use shortcut (sonnet, free, gemini) or full id (vendor/model).\n` });
        emitDone(ctx);
        return { handled: true };
      }
      const newModel = resolveModel(raw);
      ctx.config.model = newModel;
      ctx.config.baseModel = newModel; // Update recovery target so loop doesn't reset
      ctx.config.onModelChange?.(newModel, 'user');
      // Warn when switching from free to paid so users know charges start now
      const paidWarning = !isFreeModelId(newModel)
        ? ` ⚠️  (paid — charges from your wallet per call)`
        : '';
      ctx.onEvent({ kind: 'text_delta', text: `Model → **${newModel}**${paidWarning}\n` });
    }
    emitDone(ctx);
    return { handled: true };
  }

  // /branch has both no-arg and with-arg forms
  if (input === '/branch' || input.startsWith('/branch ')) {
    const cwd = ctx.config.workingDir || process.cwd();
    if (input === '/branch') {
      const r = gitCmd(ctx, 'git branch -v --no-color');
      if (r !== null) ctx.onEvent({ kind: 'text_delta', text: r ? `\`\`\`\n${r}\n\`\`\`\n` : 'No branches yet.\n' });
    } else {
      const branchName = input.slice(8).trim();
      const r = gitCmd(ctx, `git checkout -b ${branchName}`);
      if (r !== null) ctx.onEvent({ kind: 'text_delta', text: `Created and switched to branch: **${branchName}**\n` });
    }
    emitDone(ctx);
    return { handled: true };
  }

  // /wallet — show wallet info, import, or export
  if (input === '/wallet' || input.startsWith('/wallet ')) {
    const { loadChain, CHAIN_LABELS } = await import('../config.js');
    const chain = loadChain();
    const args = input.slice(7).trim();

    // /wallet export [--show]  — key masked by default; --show prints the full key
    // Rationale: terminal scrollback, screen recordings, and shared tmux sessions
    // can leak keys. Default to masked so users can confirm which wallet they have
    // without exposing the key; they opt in to the full key with --show.
    if (args === 'export' || args === 'export --show') {
      const showKey = args === 'export --show';
      const mask = (key: string) =>
        key.length > 10 ? key.slice(0, 6) + '…' + key.slice(-4) : '••••••';
      try {
        if (chain === 'solana') {
          const { loadSolanaWallet, getOrCreateSolanaWallet } = await import('@blockrun/llm');
          const key = loadSolanaWallet();
          if (!key) { ctx.onEvent({ kind: 'text_delta', text: 'No Solana wallet found. Run `/wallet` first.\n' }); emitDone(ctx); return { handled: true }; }
          const w = await getOrCreateSolanaWallet();
          ctx.onEvent({ kind: 'text_delta', text:
            `**Wallet Export (Solana)**\n` +
            `  Address:     ${w.address}\n` +
            `  Private Key: ${showKey ? key : mask(key)}\n\n` +
            (showKey
              ? `⚠️  Anyone with this key controls your funds. Clear terminal history after copying.\n`
              : `(key masked — use \`/wallet export --show\` to reveal)\n`)
          });
        } else {
          const { loadWallet, getOrCreateWallet } = await import('@blockrun/llm');
          const key = loadWallet();
          if (!key) { ctx.onEvent({ kind: 'text_delta', text: 'No wallet found. Run `/wallet` first.\n' }); emitDone(ctx); return { handled: true }; }
          const w = getOrCreateWallet();
          ctx.onEvent({ kind: 'text_delta', text:
            `**Wallet Export (${CHAIN_LABELS[chain]})**\n` +
            `  Address:     ${w.address}\n` +
            `  Private Key: ${showKey ? key : mask(key)}\n\n` +
            (showKey
              ? `⚠️  Anyone with this key controls your funds. Clear terminal history after copying.\n`
              : `(key masked — use \`/wallet export --show\` to reveal)\n`)
          });
        }
      } catch (err) {
        ctx.onEvent({ kind: 'text_delta', text: `Export error: ${(err as Error).message}\n` });
      }
      emitDone(ctx);
      return { handled: true };
    }

    // /wallet import <private-key>
    if (args.startsWith('import')) {
      // Strip ALL whitespace (including newlines/tabs from accidental paste),
      // not just leading/trailing. Otherwise a pasted key with embedded newlines
      // sneaks through validators and corrupts the stored wallet file.
      const key = args.slice(6).replace(/\s/g, '');
      if (!key) {
        ctx.onEvent({ kind: 'text_delta', text:
          `**Usage:** \`/wallet import <private-key>\`\n\n` +
          `  Base / Arc: \`/wallet import 0x...\`  (hex, 66 chars)\n` +
          `  Solana:     \`/wallet import <bs58-key>\`  (base58 encoded)\n`
        });
        emitDone(ctx);
        return { handled: true };
      }
      // Shape-validate before touching disk. Base and Arc share the EVM key.
      if (chain !== 'solana') {
        if (!/^0x[0-9a-fA-F]{64}$/.test(key)) {
          ctx.onEvent({ kind: 'text_delta', text: `Import error: ${CHAIN_LABELS[chain]} key must be 0x + 64 hex chars (66 total).\n` });
          emitDone(ctx);
          return { handled: true };
        }
      } else {
        // Solana bs58 keys are 87-88 chars; reject anything wildly off
        if (key.length < 80 || key.length > 100 || !/^[1-9A-HJ-NP-Za-km-z]+$/.test(key)) {
          ctx.onEvent({ kind: 'text_delta', text: 'Import error: Solana key must be base58 (80-100 chars).\n' });
          emitDone(ctx);
          return { handled: true };
        }
      }
      try {
        if (chain === 'solana') {
          const { saveSolanaWallet, solanaPublicKey } = await import('@blockrun/llm');
          const address = await solanaPublicKey(key);
          saveSolanaWallet(key);
          ctx.onEvent({ kind: 'text_delta', text:
            `**Wallet Imported (Solana)**\n` +
            `  Address: ${address}\n` +
            `  Saved to: ~/.blockrun/solana-wallet.json\n\n` +
            `⚠️  IMPORTANT: This session is still using the OLD wallet.\n` +
            `    Run \`/exit\` now, then restart \`franklin\` to use the new wallet.\n`
          });
        } else {
          const { privateKeyToAccount } = await import('viem/accounts');
          const { saveWallet } = await import('@blockrun/llm');
          const account = privateKeyToAccount(key as `0x${string}`);
          saveWallet(key);
          ctx.onEvent({ kind: 'text_delta', text:
            `**Wallet Imported (${CHAIN_LABELS[chain]})**\n` +
            `  Address: ${account.address}\n` +
            `  Saved to: ~/.blockrun/wallet.json\n\n` +
            `⚠️  IMPORTANT: This session is still using the OLD wallet.\n` +
            `    Run \`/exit\` now, then restart \`franklin\` to use the new wallet.\n`
          });
        }
      } catch (err) {
        ctx.onEvent({ kind: 'text_delta', text: `Import error: ${(err as Error).message}\n` });
      }
      emitDone(ctx);
      return { handled: true };
    }

    // /wallet (no args) — show wallet info
    try {
      let address: string;
      let balance: string;
      const fetchTimeout = (ms: number) => new Promise<never>((_, rej) =>
        setTimeout(() => rej(new Error('timeout')), ms)
      );
      if (chain === 'solana') {
        const { getOrCreateSolanaWallet, setupAgentSolanaWallet } = await import('@blockrun/llm');
        const w = await getOrCreateSolanaWallet();
        address = w.address;
        try {
          const client = await setupAgentSolanaWallet({ silent: true });
          const bal = await Promise.race([client.getBalance(), fetchTimeout(5000)]) as number;
          balance = `$${bal.toFixed(2)} USDC`;
        } catch { balance = '(unavailable)'; }
      } else {
        const { getOrCreateWallet, setupAgentWallet } = await import('@blockrun/llm');
        const { readEvmBalance } = await import('../wallet/manager.js');
        const w = getOrCreateWallet();
        address = w.address;
        try {
          const client = setupAgentWallet({ silent: true });
          const bal = await Promise.race([readEvmBalance(chain, client), fetchTimeout(5000)]) as number;
          balance = `$${bal.toFixed(2)} USDC`;
        } catch { balance = '(unavailable)'; }
      }
      ctx.onEvent({ kind: 'text_delta', text:
        `**Wallet**\n` +
        `  Chain:   ${chain}\n` +
        `  Address: ${address}\n` +
        `  Balance: ${balance}\n\n` +
        `  \`/wallet import <key>\`  — import a personal wallet\n` +
        `  \`/wallet export\`        — show private key\n`
      });
    } catch (err) {
      ctx.onEvent({ kind: 'text_delta', text: `Wallet error: ${(err as Error).message}\n` });
    }
    emitDone(ctx);
    return { handled: true };
  }

  // /delete <...>
  if (input === '/delete' || input.startsWith('/delete ')) {
    const arg = input === '/delete' ? '' : input.slice('/delete '.length).trim();
    if (!arg) {
      ctx.onEvent({ kind: 'text_delta', text: 'Usage: /delete <exchange> (e.g., /delete 3, /delete 2,5, /delete 4-7)\n' });
      emitDone(ctx);
      return { handled: true };
    }

    // Parse exchange numbers (1-based) into a set of 0-based exchange indices
    const exchangeIndicesToDelete = new Set<number>();
    const parts = arg.split(',').map(p => p.trim());
    for (const part of parts) {
      if (part.includes('-')) {
        const [start, end] = part.split('-').map(n => parseInt(n, 10));
        if (!isNaN(start) && !isNaN(end) && start <= end) {
          for (let i = start; i <= end; i++) exchangeIndicesToDelete.add(i - 1);
        }
      } else {
        const n = parseInt(part, 10);
        if (!isNaN(n)) exchangeIndicesToDelete.add(n - 1);
      }
    }

    if (exchangeIndicesToDelete.size === 0) {
      ctx.onEvent({ kind: 'text_delta', text: 'No valid exchange numbers provided.\n' });
      emitDone(ctx);
      return { handled: true };
    }

    // Map exchange indices → raw history index ranges, then delete descending.
    // This preserves valid user/assistant alternation — each exchange covers the
    // full unit: user prompt + all tool calls/results + assistant replies.
    const exchanges = buildExchanges(ctx.history);
    const rawToDelete = new Set<number>();
    const deletedNums: number[] = [];

    for (const exIdx of exchangeIndicesToDelete) {
      const ex = exchanges[exIdx];
      if (!ex) continue;
      for (let i = ex.startIdx; i <= ex.endIdx; i++) rawToDelete.add(i);
      deletedNums.push(exIdx + 1);
    }

    const sorted = Array.from(rawToDelete).sort((a, b) => b - a);
    for (const idx of sorted) {
      if (idx >= 0 && idx < ctx.history.length) ctx.history.splice(idx, 1);
    }

    if (deletedNums.length > 0) {
      resetTokenAnchor();
      ctx.onEvent({ kind: 'text_delta', text: `Deleted exchange(s) ${deletedNums.sort((a, b) => a - b).join(', ')} from history.\n` });
    } else {
      ctx.onEvent({ kind: 'text_delta', text: 'No matching exchanges found to delete.\n' });
    }

    emitDone(ctx);
    return { handled: true };
  }

  // /resume or /resume <id>
  if (input === '/resume' || input.startsWith('/resume ')) {
    const targetId = input === '/resume'
      ? listSessions().find((session) => session.id !== ctx.sessionId)?.id ?? ''
      : input.slice(8).trim();

    if (!targetId) {
      ctx.onEvent({ kind: 'text_delta', text: 'No previous session available to resume.\n' });
      emitDone(ctx);
      return { handled: true };
    }

    const restored = loadSessionHistory(targetId);
    if (restored.length === 0) {
      ctx.onEvent({ kind: 'text_delta', text: `Session "${targetId}" not found or empty.\n` });
    } else {
      ctx.history.length = 0;
      ctx.history.push(...restored);
      resetTokenAnchor();
      ctx.onEvent({ kind: 'text_delta', text: `Restored ${restored.length} messages from ${targetId}. Continue where you left off.\n` });
    }
    emitDone(ctx);
    return { handled: true };
  }

  // Simple rewrite commands (exact match)
  if (input in REWRITE_COMMANDS) {
    return { handled: false, rewritten: REWRITE_COMMANDS[input] };
  }

  // A bare argument command (`/explain`) would otherwise fall through to
  // "Unknown command"; tell the user what it needs instead.
  if (commandsNeedingArgs().includes(input)) {
    ctx.onEvent({ kind: 'text_delta', text: `Usage: ${input} ${COMMAND_INFO[input]?.args ?? '<argument>'}\n` });
    emitDone(ctx);
    return { handled: true };
  }

  // Argument-based rewrite commands (prefix match)
  for (const { prefix, rewrite } of ARG_COMMANDS) {
    if (input.startsWith(prefix) && (prefix.endsWith(' ') || input === prefix)) {
      const arg = input.slice(prefix.length).trim();
      return { handled: false, rewritten: rewrite(arg) };
    }
  }

  // File-loaded skills — registered after built-ins so `/security` etc.
  // are never shadowed by a user-installed skill of the same name.
  if (ctx.skillRegistry) {
    const skillResult = matchSkill(input, ctx.skillRegistry, ctx.skillVars ?? {});
    if (skillResult) {
      return { handled: false, rewritten: skillResult.rewritten, skill: skillResult.skill };
    }
  }

  // Not a recognized command — suggest closest match
  const skillNames = ctx.skillRegistry
    ? ctx.skillRegistry.list().map((s) => `/${s.skill.name}`)
    : [];
  const allCommands = [...builtInSlashCommandNames(), ...skillNames];
  const cmd = input.split(/\s/)[0];
  const close = allCommands.filter(c => {
    // Simple distance: share >= 50% of characters
    const shorter = Math.min(cmd.length, c.length);
    let matches = 0;
    for (let i = 0; i < shorter; i++) {
      if (cmd[i] === c[i]) matches++;
    }
    return matches >= shorter * 0.5 && matches >= 3;
  });
  if (close.length > 0) {
    ctx.onEvent({ kind: 'text_delta', text: `Unknown command: ${cmd}. Did you mean: ${close.slice(0, 3).join(', ')}?\n` });
    emitDone(ctx);
    return { handled: true };
  }

  // Truly unknown — pass through as regular input
  return { handled: false };
}
