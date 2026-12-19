import http from 'node:http';
import {
  getOrCreateWallet,
  getOrCreateSolanaWallet,
  createPaymentPayload,
  createSolanaPaymentPayload,
  parsePaymentRequired,
  extractPaymentDetails,
  solanaKeyToBytes,
  SOLANA_NETWORK,
} from '@blockrun/llm';
import type { Chain } from '../config.js';
import { applyGatewayAuth } from '../payments/auth-mode.js';
import { recordUsage } from '../stats/tracker.js';
// Single source of truth for shortcuts — shared with the /model picker so the
// proxy can never drift from the interactive UI (it did before: grok→grok-3).
import { MODEL_SHORTCUTS } from '../ui/model-picker.js';
import { appendSettlementRow } from '../stats/cost-log.js';
import { appendAudit } from '../stats/audit.js';
import {
  buildFallbackChain,
  DEFAULT_FALLBACK_CONFIG,
  ROUTING_PROFILES,
  type FallbackConfig,
} from './fallback.js';
import {
  routeRequest,
  parseRoutingProfile,
  isVisionModel,
  messagesNeedVision,
  pickVisionSibling,
  markModelUnavailable,
  type RoutingProfile,
} from '../router/index.js';
import { classifyAgentError } from '../agent/error-classifier.js';
import { estimateCost } from '../pricing.js';
import { freeVisionModel, isFreeModelId } from '../free-models.js';
import { getMaxOutputTokens } from '../agent/optimize.js';
import { VERSION } from '../config.js';
import { getOrCreateProxyToken, hasProxyToken } from './token.js';

// User-Agent for backend requests
const USER_AGENT = `franklin/${VERSION}`;
const X_FRANKLIN_VERSION = VERSION;

export interface ProxyOptions {
  port: number;
  apiUrl: string;
  chain?: Chain;
  modelOverride?: string;
  debug?: boolean;
  fallbackEnabled?: boolean;
  // Override the per-request timeout. Tests pass this directly instead of
  // mutating process.env.FRANKLIN_PROXY_REQUEST_TIMEOUT_MS — an interrupted
  // test run was leaving the env var set to '40' in the parent shell, which
  // then poisoned subsequent franklin invocations with a 40ms timeout
  // (verified in franklin-debug.log: real models like deepseek/deepseek-chat
  // were timing out at 40ms long after the test process exited).
  requestTimeoutMs?: number;
  streamTimeoutMs?: number;
  // Access token clients must send (see proxy/token.ts). Defaults to the
  // persistent ~/.blockrun/proxy-token; tests pass their own.
  authToken?: string;
}

// Logging here goes through the unified logger introduced in 3.15.11
// (timestamp + [LEVEL] tag, self-rotating at 10 MB, optional stderr
// mirror in debug mode). The previous per-module debug()/log() helpers
// duplicated the file path, ANSI strip regex (with a slightly different
// pattern!), and timestamp format — bug fixes never propagated. They
// were the last holdouts after the agent loop was migrated.
import { logger, setDebugMode } from '../logger.js';
import { isTestFixtureModel } from '../stats/test-fixture.js';

const DEFAULT_MAX_TOKENS = 4096;

export interface ParsedUsage {
  inputTokens: number;
  outputTokens: number;
  cacheCreationInputTokens?: number;
  cacheReadInputTokens?: number;
}

interface RawUsage {
  input_tokens?: number;
  output_tokens?: number;
  cache_creation_input_tokens?: number;
  cache_read_input_tokens?: number;
}

interface UsageAccumulator {
  inputTokens: number;
  outputTokens: number;
  cacheCreationInputTokens: number;
  cacheReadInputTokens: number;
}

function accumulateUsage(acc: UsageAccumulator, u: RawUsage | undefined): void {
  if (!u || typeof u !== 'object') return;
  if (u.output_tokens) acc.outputTokens = u.output_tokens;
  if (u.input_tokens) acc.inputTokens = u.input_tokens;
  if (u.cache_creation_input_tokens) acc.cacheCreationInputTokens = u.cache_creation_input_tokens;
  if (u.cache_read_input_tokens) acc.cacheReadInputTokens = u.cache_read_input_tokens;
}

function finalizeUsage(acc: UsageAccumulator): ParsedUsage {
  const result: ParsedUsage = {
    inputTokens: acc.inputTokens,
    outputTokens: acc.outputTokens,
  };
  if (acc.cacheCreationInputTokens > 0) {
    result.cacheCreationInputTokens = acc.cacheCreationInputTokens;
  }
  if (acc.cacheReadInputTokens > 0) {
    result.cacheReadInputTokens = acc.cacheReadInputTokens;
  }
  return result;
}

/**
 * Pull token usage out of an accumulated SSE stream. Anthropic reports
 * input_tokens (plus cache_creation_input_tokens / cache_read_input_tokens)
 * in `message_start` (under `message.usage`) and the final output_tokens in
 * `message_delta` (top-level `usage`). Keep the last non-zero value for each
 * field; `inputTokens` stays the uncached portion to match `AuditEntry`.
 */
export function parseStreamUsage(sse: string): ParsedUsage {
  const acc: UsageAccumulator = {
    inputTokens: 0,
    outputTokens: 0,
    cacheCreationInputTokens: 0,
    cacheReadInputTokens: 0,
  };
  for (const line of sse.split('\n')) {
    if (!line.startsWith('data: ')) continue;
    const json = line.slice(6).trim();
    if (json === '[DONE]') continue;
    try {
      const parsed = JSON.parse(json);
      accumulateUsage(acc, parsed.usage);
      accumulateUsage(acc, parsed.message?.usage);
    } catch { /* skip malformed */ }
  }
  return finalizeUsage(acc);
}

/** Token usage from a complete (non-streaming) JSON response body. */
export function parseJsonUsage(text: string): ParsedUsage {
  const acc: UsageAccumulator = {
    inputTokens: 0,
    outputTokens: 0,
    cacheCreationInputTokens: 0,
    cacheReadInputTokens: 0,
  };
  try {
    const parsed = JSON.parse(text);
    accumulateUsage(acc, parsed?.usage);
    accumulateUsage(acc, parsed?.message?.usage);
  } catch { /* not JSON */ }
  return finalizeUsage(acc);
}

/**
 * Decide the `max_tokens` the proxy forwards upstream.
 *
 * An explicit ask is honored; only a missing one gets the adaptive default.
 * This overwrote unconditionally until 3.35.6 — whatever the caller sent was
 * replaced by min(adaptive, modelCap), where `adaptive` grows to twice the
 * previous reply. A client asking for 500 tokens after a long turn got several
 * thousand instead, and because the gateway quotes on the ceiling it is
 * requested, that inflated the hold on a request the caller had deliberately
 * kept small.
 *
 * Clamping an explicit ask to `modelCap` stays: asking past the model's own
 * ceiling is a request the provider rejects outright, and failing it here is
 * worse than quietly making it legal.
 *
 * @param asked      what the caller sent, if anything
 * @param lastOutput tokens the previous reply on this model produced (0 = none)
 * @param modelCap   the model's own output ceiling
 */
export function resolveProxyMaxTokens(
  asked: unknown,
  lastOutput: number,
  modelCap: number,
): number {
  const adaptive =
    lastOutput > 0 ? Math.max(lastOutput * 2, DEFAULT_MAX_TOKENS) : DEFAULT_MAX_TOKENS;
  const explicit =
    typeof asked === 'number' && Number.isFinite(asked) && asked > 0 ? asked : null;
  return Math.min(explicit ?? adaptive, modelCap);
}
// 180s budget for *time-to-headers* — reasoning-class models (zai/glm-*,
// nemotron *-reasoning, deepseek-r*, gpt-5-codex, anthropic extended-thinking)
// routinely take 60–120s to first token on cache-cold prompts or busy
// gateways. The old 45s default cut those off and the proxy returned a
// failed response that downstream agents (Cline, Claude Desktop, etc.) had
// to retry blindly.
const DEFAULT_PROXY_REQUEST_TIMEOUT_MS = 180_000;
const DEFAULT_PROXY_STREAM_TIMEOUT_MS = 5 * 60 * 1000;

function parseTimeoutEnv(name: string, fallback: number): number {
  const raw = process.env[name];
  if (!raw) return fallback;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
}

function getProxyRequestTimeoutMs(): number {
  return parseTimeoutEnv('FRANKLIN_PROXY_REQUEST_TIMEOUT_MS', DEFAULT_PROXY_REQUEST_TIMEOUT_MS);
}

function getProxyStreamTimeoutMs(): number {
  return parseTimeoutEnv('FRANKLIN_PROXY_STREAM_TIMEOUT_MS', DEFAULT_PROXY_STREAM_TIMEOUT_MS);
}

function createProxyTimeoutError(label: string, timeoutMs: number): Error {
  return new Error(`${label} timed out after ${timeoutMs}ms`);
}

async function fetchWithTimeout(
  url: string,
  init: RequestInit,
  timeoutMs: number,
  label: string
): Promise<Response> {
  if (timeoutMs <= 0) return fetch(url, init);

  const controller = new AbortController();
  const timeoutError = createProxyTimeoutError(label, timeoutMs);
  const timeout = setTimeout(() => {
    try { controller.abort(timeoutError); } catch { /* ignore */ }
  }, timeoutMs);

  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } catch (err) {
    if (controller.signal.aborted) throw timeoutError;
    throw err;
  } finally {
    clearTimeout(timeout);
  }
}

function replaceModelInBody(body: string, model: string): string {
  try {
    const parsed = JSON.parse(body);
    parsed.model = model;
    return JSON.stringify(parsed);
  } catch {
    return body;
  }
}

// Per-model last output tokens for adaptive max_tokens (avoids cross-request pollution)
const MAX_TRACKED_MODELS = 50;
const lastOutputByModel = new Map<string, number>();
function trackOutputTokens(model: string, tokens: number) {
  if (lastOutputByModel.size >= MAX_TRACKED_MODELS) {
    const firstKey = lastOutputByModel.keys().next().value;
    if (firstKey) lastOutputByModel.delete(firstKey);
  }
  lastOutputByModel.set(model, tokens);
}

// Model shortcuts for quick switching — imported from ui/model-picker.ts (the
// single source of truth) so the proxy and the interactive /model picker can
// never drift apart. Model pricing likewise comes from src/pricing.ts.

function detectModelSwitch(parsed: {
  messages?: Array<{ role: string; content: string | unknown[] | unknown }>;
}): string | null {
  if (!parsed.messages || parsed.messages.length === 0) return null;
  const last = parsed.messages[parsed.messages.length - 1];
  if (last.role !== 'user') return null;

  let content = '';
  if (typeof last.content === 'string') {
    content = last.content;
  } else if (Array.isArray(last.content)) {
    const textBlock = (
      last.content as Array<{ type: string; text?: string }>
    ).find((b) => b.type === 'text' && b.text);
    if (textBlock && textBlock.text) content = textBlock.text;
  }
  if (!content) return null;

  content = content.trim().toLowerCase();
  const match = content.match(/^use\s+(.+)$/);
  if (!match) return null;

  const modelInput = match[1].trim();
  // Check shortcuts first
  if (MODEL_SHORTCUTS[modelInput]) return MODEL_SHORTCUTS[modelInput];
  // If it contains a slash, treat as full model ID
  if (modelInput.includes('/')) return modelInput;
  return null;
}

// Default model - smart routing built-in
const DEFAULT_MODEL = 'blockrun/auto';

// Origin allowlist: requests must either have no Origin (native HTTP CLI clients)
// or come from localhost. This prevents drive-by wallet draining by browser extensions
// or other cross-origin local processes.
function isAllowedOrigin(origin: string | undefined): boolean {
  if (!origin) return true; // Native HTTP clients (curl, CLI) have no Origin header
  return /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/.test(origin);
}

// Sliding-window rate limiter to prevent runaway loops draining the wallet.
// Default 120 req/min; override via FRANKLIN_PROXY_RATE_LIMIT=<n> (0 disables).
const RATE_LIMIT_PER_MIN = (() => {
  const raw = process.env.FRANKLIN_PROXY_RATE_LIMIT;
  const parsed = raw ? parseInt(raw, 10) : NaN;
  return Number.isFinite(parsed) ? parsed : 120;
})();
const rateWindow: number[] = []; // timestamps (ms) of recent paid requests
function withinRateLimit(): boolean {
  if (RATE_LIMIT_PER_MIN <= 0) return true;
  const now = Date.now();
  // Drop timestamps older than 60s
  while (rateWindow.length && now - rateWindow[0] > 60_000) rateWindow.shift();
  if (rateWindow.length >= RATE_LIMIT_PER_MIN) return false;
  rateWindow.push(now);
  return true;
}

/**
 * Does this raw request body carry image content?
 *
 * The pre-request vision guard computes this from the already-parsed body, but
 * that binding is out of scope by the time the FALLBACK chain is built — and
 * the fallback walk is exactly where an unguarded retry drops an image onto a
 * text-only model the gateway will still charge for. Re-derived from the raw
 * body so the retry path cannot silently lose the requirement.
 */
function bodyNeedsVision(body: string | undefined): boolean {
  if (!body) return false;
  try {
    const parsed = JSON.parse(body) as { messages?: unknown };
    return messagesNeedVision(
      (parsed.messages ?? []) as Array<{ role?: string; content?: unknown }>,
    );
  } catch {
    // Unparseable body: assume no images rather than filtering the chain down
    // on a guess. The pre-request guard already ran on the parsed copy.
    return false;
  }
}

export function createProxy(options: ProxyOptions): http.Server {
  // Wire stderr-mirroring of unified logger output to the proxy's debug
  // flag — same pattern as interactiveSession in agent/loop. File writes
  // happen regardless; only the live stderr mirror is gated.
  setDebugMode(!!options.debug);

  const chain = options.chain || 'base';
  let currentModel: string | null = options.modelOverride || DEFAULT_MODEL;
  const fallbackEnabled = options.fallbackEnabled !== false; // Default true
  // Resolve timeouts once at construction. The option wins over the env var
  // so callers (esp. tests) can configure a single proxy without polluting
  // process.env for the rest of the process — and for any sibling proxy.
  const effectiveRequestTimeoutMs = options.requestTimeoutMs ?? getProxyRequestTimeoutMs();
  const effectiveStreamTimeoutMs = options.streamTimeoutMs ?? getProxyStreamTimeoutMs();
  const authToken = options.authToken ?? getOrCreateProxyToken();

  let baseWallet: { privateKey: string; address: string } | null = null;
  let solanaWallet: { privateKey: string; address: string } | null = null;

  // Base and Arc both pay from the EVM wallet; the 402 names the network.
  if (chain !== 'solana') {
    const w = getOrCreateWallet();
    baseWallet = { privateKey: w.privateKey, address: w.address };
  }

  let solanaInitPromise: Promise<void> | null = null;
  const initSolana = () => {
    if (chain !== 'solana' || solanaWallet) return Promise.resolve();
    if (!solanaInitPromise) {
      solanaInitPromise = getOrCreateSolanaWallet().then((w) => {
        solanaWallet = { privateKey: w.privateKey, address: w.address };
      }).catch((err) => {
        solanaInitPromise = null; // Allow retry on failure
        throw err;
      });
    }
    return solanaInitPromise;
  };

  const server = http.createServer(async (req, res) => {
    // Origin check: block browser extensions / cross-origin local processes
    const origin = req.headers.origin;
    if (!isAllowedOrigin(origin)) {
      res.writeHead(403, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: `Origin ${origin} not allowed` }));
      return;
    }

    if (req.method === 'OPTIONS') {
      res.writeHead(200);
      res.end();
      return;
    }

    // Every request that can reach the gateway, and so spend from the
    // wallet, must carry the proxy token. Loopback alone is not enough:
    // other accounts and local web pages can reach 127.0.0.1 too.
    const pathOnly = (req.url || '').replace(/^\/api/, '').split('?')[0];
    if (pathOnly !== '/health' && !hasProxyToken(req.headers, authToken)) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        type: 'error',
        error: {
          type: 'authentication_error',
          message: 'Franklin proxy: missing or wrong token. Run `franklin init` to configure Claude Code, ' +
            'or set ANTHROPIC_AUTH_TOKEN to the contents of ~/.blockrun/proxy-token.',
        },
      }));
      return;
    }

    // Rate limit paid endpoints (anything but /health and /v1/models)
    const rawPath = req.url?.replace(/^\/api/, '') || '';
    const isReadOnly = rawPath.startsWith('/health') || rawPath.startsWith('/v1/models');
    if (!isReadOnly && !withinRateLimit()) {
      res.writeHead(429, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        error: `Rate limit: ${RATE_LIMIT_PER_MIN} requests/minute. Override with FRANKLIN_PROXY_RATE_LIMIT=<n> (0 disables).`,
      }));
      return;
    }

    await initSolana();

    const requestPath = rawPath;
    const targetUrl = `${options.apiUrl}${requestPath}`;
    let body = '';
    const requestStartTime = Date.now();

    // Decode incrementally: a multi-byte UTF-8 character can be split across
    // 'data' chunks, and `body += chunk` would decode each Buffer on its own.
    req.setEncoding('utf8');
    req.on('data', (chunk: string) => {
      body += chunk;
    });

    req.on('end', async () => {
      let requestModel = currentModel || options.modelOverride || 'unknown';
      let usedFallback = false;
      let routerCandidates: string[] = [];

      try {
        if (options.debug) logger.debug(`[franklin] request: ${req.method} ${req.url} currentModel=${currentModel || 'none'}`);
        if (body) {
          try {
            const parsed = JSON.parse(body);

            // Intercept "use <model>" commands for in-session model switching
            if (parsed.messages) {
              const last = parsed.messages[parsed.messages.length - 1];
              if (options.debug) logger.debug(`[franklin] last msg role=${last?.role} content-type=${typeof last?.content} content=${JSON.stringify(last?.content).slice(0, 200)}`);
            }
            const switchCmd = detectModelSwitch(parsed);
            if (switchCmd) {
              currentModel = switchCmd;
              if (options.debug) logger.debug(`[franklin] model switched to: ${currentModel}`);
              const fakeResponse = {
                id: `msg_franklin_${Date.now()}`,
                type: 'message',
                role: 'assistant',
                model: currentModel,
                content: [
                  {
                    type: 'text',
                    text: `Switched to **${currentModel}**. All subsequent requests will use this model.`,
                  },
                ],
                stop_reason: 'end_turn',
                stop_sequence: null,
                usage: { input_tokens: 0, output_tokens: 10 },
              };
              res.writeHead(200, { 'Content-Type': 'application/json' });
              res.end(JSON.stringify(fakeResponse));
              return;
            }

            // Model override logic:
            // - Native Anthropic-format IDs (e.g. "claude-sonnet-4-6-20250514")
            //   don't contain "/" — these MUST be replaced with currentModel.
            // - BlockRun model IDs always contain "/" (e.g. "blockrun/auto", "nvidia/mistral-nemotron")
            //   — these should be passed through as-is.
            // - If --model CLI flag is set, always override regardless.
            if (options.modelOverride) {
              parsed.model = currentModel;
            } else if (!parsed.model || !parsed.model.includes('/')) {
              parsed.model = currentModel || DEFAULT_MODEL;
            }
            requestModel = parsed.model || DEFAULT_MODEL;

            // Vision-need detection: does this request carry an image? We
            // check messages[] for explicit image / image_url parts AND for
            // image paths embedded in text — Anthropic-format proxies stream
            // both shapes. Used both by the Auto router (pick a vision-capable
            // tier model) and by the manual-mode guard (swap when the user
            // explicitly picked a text-only model).
            const proxyNeedsVision = messagesNeedVision(parsed.messages || []);

            // Smart routing: if model is a routing profile, classify and route
            const routingProfile = parseRoutingProfile(requestModel);
            if (routingProfile) {
              // Extract user prompt for classification
              const userMessages = parsed.messages?.filter(
                (m: { role: string }) => m.role === 'user'
              ) || [];
              const lastUserMsg = userMessages[userMessages.length - 1];
              let promptText = '';
              if (lastUserMsg) {
                if (typeof lastUserMsg.content === 'string') {
                  promptText = lastUserMsg.content;
                } else if (Array.isArray(lastUserMsg.content)) {
                  promptText = lastUserMsg.content
                    .filter((b: { type: string }) => b.type === 'text')
                    .map((b: { text: string }) => b.text)
                    .join('\n');
                }
              }

              const toolNames = (Array.isArray(parsed.tools) ? parsed.tools : [])
                .map((tool: { name?: string; function?: { name?: string } }) => tool.name ?? tool.function?.name)
                .filter((name: unknown): name is string => typeof name === 'string');
              const toolChoice = parsed.tool_choice;
              const toolChoiceType = typeof toolChoice === 'object' && toolChoice !== null
                ? String(toolChoice.type)
                : undefined;
              const forbidsTools = toolChoice === 'none' || toolChoiceType === 'none';
              const requiresTools = !forbidsTools && (toolChoice === 'required'
                || (toolChoiceType !== undefined
                  && ['any', 'tool', 'function'].includes(toolChoiceType)));
              const explicitToolRequirement = forbidsTools
                ? false
                : requiresTools
                  ? true
                  : undefined;
              const responseFormat = parsed.response_format;
              const requiresStructuredOutput = !!responseFormat
                && responseFormat.type !== undefined
                && responseFormat.type !== 'text';
              const systemPrompt = typeof parsed.system === 'string'
                ? parsed.system
                : Array.isArray(parsed.system)
                  ? parsed.system
                    .filter((part: { type?: string }) => part.type === 'text')
                    .map((part: { text?: string }) => part.text ?? '')
                    .join('\n')
                  : undefined;

              // Same local Router core as ClawRouter. The proxy supplies
              // concrete request capabilities; no classifier call is added.
              const routing = routeRequest(promptText, routingProfile, {
                needsVision: proxyNeedsVision,
                maxOutputTokens: typeof parsed.max_tokens === 'number'
                  ? parsed.max_tokens
                  : DEFAULT_MAX_TOKENS,
                hasTools: toolNames.length > 0,
                toolNames,
                ...(explicitToolRequirement !== undefined
                  ? { requiresTools: explicitToolRequirement }
                  : {}),
                requiresStructuredOutput,
                systemPrompt,
              });
              parsed.model = routing.model;
              requestModel = routing.model;
              routerCandidates = routing.candidates ?? [routing.model];

              logger.info(
                `[franklin] 🧠 Smart routing: ${routingProfile} → ${routing.tier} → ${routing.model} ` +
                `(${(routing.savings * 100).toFixed(0)}% savings) [${routing.signals.join(', ')}]`
              );
            } else if (proxyNeedsVision && !isVisionModel(requestModel)) {
              // Manual-mode guard: user (or an upstream client) passed a
              // concrete text-only model alongside an image. Swap to the
              // family-closest vision sibling and log loudly — silently
              // sending the image would tokenize as base64 text and produce
              // a hallucinated answer. Same swap policy as the agent loop's
              // interactive path so behavior is consistent across surfaces.
              //
              // Exception: a FREE model is never swapped for a paid one. There
              // is no free vision model (router/vision.ts), so the sibling
              // lookup returns the paid default — swapping would start
              // charging a user who explicitly chose the free tier.
              const original = requestModel;
              const visionSwap = isFreeModelId(original)
                ? (freeVisionModel() ?? original)
                : pickVisionSibling(original);
              parsed.model = visionSwap;
              requestModel = visionSwap;
              logger.warn(
                visionSwap === original
                  // Free tier with no free vision model: nothing to swap to, and
                  // we must not reach for a paid one. Say that, rather than
                  // logging a swap that did not happen.
                  ? `[franklin] 👁️  ${original} can't see images and no free vision model is available — answering from text only`
                  : `[franklin] 👁️  Vision swap: ${original} can't see images → ${visionSwap}`
              );
            }

            {
              const original = parsed.max_tokens;
              // Was a hardcoded substring ladder (deepseek|haiku|gpt-oss → 8192,
              // everything else → 16384) that ignored MODEL_MAX_OUTPUT entirely,
              // so proxy users got a 16K ceiling on models the CLI already knew
              // could emit 65K+ (Kimi K3, GPT-5.6 Sol). Same table both paths now.
              const modelCap = getMaxOutputTokens(parsed.model || '');

              const lastOut = lastOutputByModel.get(requestModel) ?? 0;
              parsed.max_tokens = resolveProxyMaxTokens(original, lastOut, modelCap);

              if (original !== parsed.max_tokens && options.debug) {
                logger.debug(`[franklin] max_tokens: ${original || 'unset'} → ${parsed.max_tokens} (last output: ${lastOut || 'none'})`);
              }
            }
            body = JSON.stringify(parsed);
          } catch {
            /* not JSON, pass through */
          }
        }

        const headers: Record<string, string> = {
          'Content-Type': 'application/json',
          'User-Agent': USER_AGENT,
          'X-Franklin-Version': X_FRANKLIN_VERSION,
        };
        for (const [key, value] of Object.entries(req.headers)) {
          const lower = key.toLowerCase();
          if (
            lower !== 'host' &&
            lower !== 'content-length' &&
            lower !== 'user-agent' && // Don't forward client's user-agent
            // The client's credential is the local proxy token: never send
            // it upstream. applyGatewayAuth adds the real gateway auth.
            lower !== 'authorization' &&
            lower !== 'x-api-key' &&
            value
          ) {
            headers[key] = Array.isArray(value) ? value[0] : value;
          }
        }

        // Applied AFTER the forwarding loop so our credential wins over
        // whatever the proxied client sent. Anthropic-compatible clients
        // routinely set their own `authorization` / `x-api-key`; in API-key
        // mode those must not reach the gateway in place of Franklin's key.
        // In wallet mode this contributes no auth at all and payment still
        // rides on the PAYMENT-SIGNATURE header added on the 402 retry.
        // applyGatewayAuth also strips the client's own Authorization header
        // in every case variant — without that, fetch sends two of them and
        // the gateway reads the wrong one (verified: 401 through the proxy).
        applyGatewayAuth(headers);

        // Safety net: if requestModel is still a routing profile (blockrun/auto etc.)
        // after all resolution attempts, force-route it to a concrete model.
        // This prevents 404s from the backend which doesn't recognize virtual model names.
        if (ROUTING_PROFILES.has(requestModel) && body) {
          const virtualName = requestModel;
          const profile = parseRoutingProfile(requestModel);
          if (profile) {
            const fallbackRouting = routeRequest('', profile);
            requestModel = fallbackRouting.model;
            try {
              const parsed = JSON.parse(body);
              parsed.model = requestModel;
              body = JSON.stringify(parsed);
            } catch { /* body not JSON, skip */ }
            logger.warn(`[franklin] ⚠️  Safety net: resolved unrouted ${virtualName} → ${requestModel}`);
          }
        }

        // Build request init
        const requestInit: RequestInit = {
          method: req.method || 'POST',
          headers,
          body: body || undefined,
        };

        let response: Response;
        let finalModel = requestModel;
        // Real x402 charge for the call that ultimately succeeded. 0 when
        // no payment was needed (free model / cached). Fed into recordUsage
        // and appendAudit below so franklin-stats.json reflects what the
        // wallet actually paid, not a token-catalog estimate.
        let paidUsd = 0;
        const requestTimeoutMs = effectiveRequestTimeoutMs;

        // Use fallback chain if enabled
        if (fallbackEnabled && body && requestPath.includes('messages')) {
          const fallbackConfig: FallbackConfig = {
            ...DEFAULT_FALLBACK_CONFIG,
            chain: [
              ...new Set([
                ...routerCandidates,
                // Recomputed here rather than reused from the pre-request
                // guard above: that const is out of scope by this point, and
                // without it the RETRY path drops images onto a text-only
                // model that the gateway will happily charge for.
                ...buildFallbackChain(requestModel, DEFAULT_FALLBACK_CONFIG, bodyNeedsVision(body)),
              ]),
            ],
          };

          const result = await fetchWithPaymentFallback(
            targetUrl,
            requestInit,
            body,
            fallbackConfig,
            {
              method: req.method || 'POST',
              headers,
              chain,
              baseWallet,
              solanaWallet,
              timeoutMs: requestTimeoutMs,
            },
            (failedModel, status, nextModel) => {
              // Skip test-fixture model names (slow/, mock/, test/, local/test*)
              // — these come from in-process proxy tests with mock servers and
              // would otherwise pollute the user's real franklin-debug.log.
              if (isTestFixtureModel(failedModel) || isTestFixtureModel(nextModel)) return;
              logger.warn(
                `[franklin] ⚠️  ${failedModel} returned ${status}, falling back to ${nextModel}`
              );
            }
          );

          response = result.response;
          finalModel = result.modelUsed;
          // Use the body with the correct fallback model for payment
          body = result.bodyUsed;
          usedFallback = result.fallbackUsed;
          paidUsd = result.paidUsd;

          // Skip the success log when the request originated from a test
          // fixture, even if the fallback ended on a real model. Verified
          // on a real machine: 5 spurious "↺ Fallback successful: using
          // deepseek/deepseek-chat" entries appeared in
          // franklin-debug.log because the proxy timeout test uses
          // `slow/model` (filtered) as the source but ends up on
          // `deepseek/deepseek-chat` (not filtered). Check the
          // failedModels array — any fixture in there means the call
          // chain started in a test.
          const fallbackTouchedFixture =
            result.failedModels.some(isTestFixtureModel) ||
            isTestFixtureModel(finalModel);
          if (usedFallback && !fallbackTouchedFixture) {
            logger.info(`[franklin] ↺ Fallback successful: using ${finalModel}`);
          }
        } else {
          const attempt = await fetchModelAttempt(targetUrl, requestInit, body, requestModel, {
            method: req.method || 'POST',
            headers,
            chain,
            baseWallet,
            solanaWallet,
            timeoutMs: requestTimeoutMs,
          });
          response = attempt.response;
          paidUsd = attempt.paidUsd;
        }

        const responseHeaders: Record<string, string> = {};
        response.headers.forEach((v, k) => {
          responseHeaders[k] = v;
        });

        // Intercept error responses and ensure Anthropic-format errors
        // so upstream CLI clients don't fall back to showing a login page
        if (response.status >= 400 && !responseHeaders['content-type']?.includes('text/event-stream')) {
          let errorBody: string;
          try {
            const rawText = await response.text();
            const parsed = JSON.parse(rawText);
            // Already has Anthropic error shape? Pass through
            if (parsed.type === 'error' && parsed.error) {
              errorBody = rawText;
            } else {
              // Wrap in Anthropic error format
              const errorMsg = parsed.error?.message || parsed.message || rawText.slice(0, 500);
              // The proxy's fallback chain only retries 429/5xx, so a routed
              // id the gateway rejects outright (400 "Unknown model", 404,
              // 410) reaches here untouched. Feed the router's dead-rung
              // kill-switch so the next routed request skips it; a client
              // that pinned the id by name is left alone.
              if (routerCandidates.length > 0 && classifyAgentError(String(errorMsg)).modelUnavailable) {
                if (markModelUnavailable(finalModel)) {
                  logger.warn(`[franklin] ${finalModel} rejected by the gateway as unavailable — removed from routing for this process`);
                }
              }
              errorBody = JSON.stringify({
                type: 'error',
                error: {
                  type: response.status === 401 ? 'authentication_error'
                    : response.status === 402 ? 'invalid_request_error'
                    : response.status === 429 ? 'rate_limit_error'
                    : response.status === 400 ? 'invalid_request_error'
                    : 'api_error',
                  message: `[${finalModel}] ${errorMsg}`,
                },
              });
            }
          } catch {
            errorBody = JSON.stringify({
              type: 'error',
              error: { type: 'api_error', message: `Backend returned ${response.status}` },
            });
          }
          res.writeHead(response.status, { 'Content-Type': 'application/json' });
          res.end(errorBody);
          logger.warn(`[franklin] ⚠️  ${response.status} from backend for ${finalModel}`);
          return;
        }

        res.writeHead(response.status, responseHeaders);

        const isStreaming =
          responseHeaders['content-type']?.includes('text/event-stream');

        const isJson = responseHeaders['content-type']?.includes('application/json');

        if (response.body) {
          const reader = response.body.getReader();
          const decoder = new TextDecoder();
          let fullResponse = '';
          const STREAM_CAP = 5_000_000; // 5MB cap on accumulated stream

          const STREAM_TIMEOUT_MS = effectiveStreamTimeoutMs;
          // A timer rather than a check between reads, so the deadline also
          // holds when the upstream goes silent and read() never resolves.
          // Cancelling resolves the pending read as done, which ends the
          // client response below.
          const deadlineTimer = setTimeout(() => {
            // Same rule as the fallback logs above: no test-fixture noise in
            // the user's real franklin-debug.log.
            if (!isTestFixtureModel(finalModel)) {
              logger.warn(`[franklin] ⚠️  Stream timeout after ${Math.round(STREAM_TIMEOUT_MS / 1000)}s`);
            }
            reader.cancel().catch(() => { /* already errored or closed */ });
          }, Math.min(STREAM_TIMEOUT_MS, 2_147_483_647)); // setTimeout's ceiling; past it, it fires at once

          const pump = async () => {
            while (true) {
              const { done, value } = await reader.read();
              if (done) {
                // Record stats once the whole body has been forwarded
                if (fullResponse) {
                  const {
                    inputTokens,
                    outputTokens,
                    cacheCreationInputTokens,
                    cacheReadInputTokens,
                  } = isStreaming
                    ? parseStreamUsage(fullResponse)
                    : parseJsonUsage(fullResponse);
                  if (outputTokens > 0) {
                    trackOutputTokens(finalModel, outputTokens);
                    const latencyMs = Date.now() - requestStartTime;
                    // Real x402 charge wins over the token-catalog estimate.
                    // estimateCost only fills in for the no-payment path
                    // (free models / cached) so stats stay non-null there.
                    const cost = paidUsd > 0
                      ? paidUsd
                      : estimateCost(finalModel, inputTokens, outputTokens, 1, {
                        cacheCreationInputTokens,
                        cacheReadInputTokens,
                      });
                    const costSource = paidUsd > 0 ? 'charged' : 'estimated';

                    recordUsage(
                      finalModel,
                      inputTokens,
                      outputTokens,
                      cost,
                      latencyMs,
                      usedFallback
                    );
                    appendAudit({
                      ts: Date.now(),
                      model: finalModel,
                      inputTokens,
                      outputTokens,
                      cacheCreationInputTokens,
                      cacheReadInputTokens,
                      costUsd: cost,
                      latencyMs,
                      fallback: usedFallback,
                      source: 'proxy',
                    });
                    if (options.debug) logger.debug(`[franklin] recorded: model=${finalModel} in=${inputTokens} out=${outputTokens} cost=$${cost.toFixed(4)} (${costSource}) fallback=${usedFallback}`);
                  }
                }
                res.end();
                break;
              }
              if ((isStreaming || isJson) && fullResponse.length < STREAM_CAP) {
                const chunk = decoder.decode(value, { stream: true });
                fullResponse += chunk;
              }
              res.write(value);
            }
          };
          pump().catch((err) => {
            logger.error(`[franklin] ❌ Stream error: ${err instanceof Error ? err.message : String(err)}`);
            res.end();
          }).finally(() => clearTimeout(deadlineTimer));
        } else {
          res.end();
        }
      } catch (error) {
        const msg = error instanceof Error ? error.message : 'Proxy error';
        logger.error(`[franklin] ❌ Error: ${msg}`);
        res.writeHead(502, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            type: 'error',
            error: { type: 'api_error', message: msg },
          })
        );
      }
    });
  });

  return server;
}

interface ProxyPaymentContext {
  method: string;
  headers: Record<string, string>;
  chain: Chain;
  baseWallet: { privateKey: string; address: string } | null;
  solanaWallet: { privateKey: string; address: string } | null;
  timeoutMs: number;
}

interface ProxyFallbackResult {
  response: Response;
  modelUsed: string;
  bodyUsed: string;
  fallbackUsed: boolean;
  attemptsCount: number;
  failedModels: string[];
  /**
   * Actual USDC charged for this call (parsed from the x402 payment header
   * the gateway demanded). 0 when no payment was needed — free model,
   * cached response, or non-402 path. This is the source of truth for
   * stats; estimateCost() is only kept as a fallback.
   */
  paidUsd: number;
}

interface ProxyAttemptResult {
  response: Response;
  paidUsd: number;
}

async function fetchModelAttempt(
  url: string,
  init: RequestInit,
  body: string,
  model: string,
  payment: ProxyPaymentContext
): Promise<ProxyAttemptResult> {
  const response = await fetchWithTimeout(
    url,
    { ...init, body: body || undefined },
    payment.timeoutMs,
    `Proxy request for ${model}`
  );

  // Non-402 path: free model or cached response — no payment, paidUsd = 0.
  if (response.status !== 402) return { response, paidUsd: 0 };

  if (payment.chain === 'solana' && payment.solanaWallet) {
    return handleSolanaPayment(
      response,
      url,
      payment.method,
      payment.headers,
      body,
      payment.solanaWallet.privateKey,
      payment.solanaWallet.address,
      payment.timeoutMs,
      model
    );
  }

  if (payment.baseWallet) {
    return handleBasePayment(
      response,
      url,
      payment.method,
      payment.headers,
      body,
      payment.baseWallet.privateKey as `0x${string}`,
      payment.baseWallet.address,
      payment.timeoutMs,
      model
    );
  }

  return { response, paidUsd: 0 };
}

/**
 * Try each fallback model as a full x402 attempt:
 * unpaid 402 probe, payment signing, then the paid provider call. The older
 * flow only applied fallback to the probe, which meant a slow paid call could
 * hang Franklin until the outer client gave up.
 */
async function fetchWithPaymentFallback(
  url: string,
  init: RequestInit,
  originalBody: string,
  config: FallbackConfig,
  payment: ProxyPaymentContext,
  onFallback?: (model: string, statusCode: number, nextModel: string) => void
): Promise<ProxyFallbackResult> {
  const failedModels: string[] = [];
  let attempts = 0;

  for (let i = 0; i < config.chain.length && attempts < config.maxRetries; i++) {
    const model = config.chain[i];
    const body = replaceModelInBody(originalBody, model);

    try {
      attempts++;
      const { response, paidUsd } = await fetchModelAttempt(url, init, body, model, payment);

      if (!config.retryOn.includes(response.status)) {
        return {
          response,
          modelUsed: model,
          bodyUsed: body,
          fallbackUsed: i > 0,
          attemptsCount: attempts,
          failedModels,
          paidUsd,
        };
      }

      try { await response.body?.cancel(); } catch { /* ignore */ }
      failedModels.push(model);

      const nextModel = config.chain[i + 1];
      if (nextModel && onFallback) {
        onFallback(model, response.status, nextModel);
      }

      if (i < config.chain.length - 1) {
        await sleep(config.retryDelayMs);
      }
    } catch (err) {
      failedModels.push(model);
      const nextModel = config.chain[i + 1];

      if (nextModel && onFallback) {
        onFallback(model, 0, nextModel);
      }
      if (!isTestFixtureModel(model)) {
        logger.warn(
          `[franklin] [fallback] ${model} request error: ${
            err instanceof Error ? err.message : String(err)
          }`
        );
      }

      if (i < config.chain.length - 1) {
        await sleep(config.retryDelayMs);
      }
    }
  }

  throw new Error(
    `All models in fallback chain failed: ${failedModels.join(', ')}`
  );
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// ======================================================================
// Base (EIP-712) payment handler
// ======================================================================

async function handleBasePayment(
  response: Response,
  url: string,
  method: string,
  headers: Record<string, string>,
  body: string,
  privateKey: `0x${string}`,
  fromAddress: string,
  timeoutMs = getProxyRequestTimeoutMs(),
  model = 'unknown'
): Promise<ProxyAttemptResult> {
  const paymentHeader = await extractPaymentHeader(response);
  if (!paymentHeader) {
    throw new Error('402 Payment Required — wallet may need funding. Run: franklin panel --open wallet to deposit USDC (or: franklin balance)');
  }

  const paymentRequired = parsePaymentRequired(paymentHeader);
  const details = extractPaymentDetails(paymentRequired);
  const paidUsd = paymentAmountToUsd(details.amount);
  const endpoint = extractEndpointPath(url);
  const settlementMeta = {
    model,
    wallet: fromAddress,
    network: details.network || 'base-mainnet',
    client_kind: 'ProxyClient',
  };

  const paymentPayload = await createPaymentPayload(
    privateKey,
    fromAddress,
    details.recipient,
    details.amount,
    details.network || 'eip155:8453',
    {
      resourceUrl: details.resource?.url || url,
      resourceDescription:
        details.resource?.description || 'BlockRun AI API call',
      maxTimeoutSeconds: details.maxTimeoutSeconds || 300,
      extra: details.extra,
    }
  );

  const paid = await fetchWithTimeout(url, {
    method,
    headers: {
      ...headers,
      'PAYMENT-SIGNATURE': paymentPayload,
    },
    body: body || undefined,
  }, timeoutMs, `Paid proxy request for ${model}`);

  if (paid.status === 402) return { response: paid, paidUsd: 0 };
  appendSettlementRow(endpoint, paidUsd, settlementMeta);
  return { response: paid, paidUsd };
}

// ======================================================================
// Solana payment handler
// ======================================================================

async function handleSolanaPayment(
  response: Response,
  url: string,
  method: string,
  headers: Record<string, string>,
  body: string,
  privateKey: string,
  fromAddress: string,
  timeoutMs = getProxyRequestTimeoutMs(),
  model = 'unknown'
): Promise<ProxyAttemptResult> {
  const paymentHeader = await extractPaymentHeader(response);
  if (!paymentHeader) {
    throw new Error('402 Payment Required — wallet may need funding. Run: franklin panel --open wallet to deposit USDC (or: franklin balance)');
  }

  const paymentRequired = parsePaymentRequired(paymentHeader);
  const details = extractPaymentDetails(paymentRequired, SOLANA_NETWORK);
  const paidUsd = paymentAmountToUsd(details.amount);
  const endpoint = extractEndpointPath(url);
  const settlementMeta = {
    model,
    wallet: fromAddress,
    network: details.network || 'solana-mainnet',
    client_kind: 'ProxyClient',
  };

  const secretKey = await solanaKeyToBytes(privateKey);

  const feePayer = details.extra?.feePayer || details.recipient;

  const paymentPayload = await createSolanaPaymentPayload(
    secretKey,
    fromAddress,
    details.recipient,
    details.amount,
    feePayer,
    {
      resourceUrl: details.resource?.url || url,
      resourceDescription:
        details.resource?.description || 'BlockRun AI API call',
      maxTimeoutSeconds: details.maxTimeoutSeconds || 300,
      extra: details.extra as Record<string, unknown> | undefined,
    }
  );

  const paid = await fetchWithTimeout(url, {
    method,
    headers: {
      ...headers,
      'PAYMENT-SIGNATURE': paymentPayload,
    },
    body: body || undefined,
  }, timeoutMs, `Paid proxy request for ${model}`);

  if (paid.status === 402) return { response: paid, paidUsd: 0 };
  appendSettlementRow(endpoint, paidUsd, settlementMeta);
  return { response: paid, paidUsd };
}

/**
 * Extract just the path portion of a URL — `https://api.blockrun.ai/v1/messages`
 * → `/v1/messages`. Used as the `endpoint` field in `cost_log.jsonl` so
 * proxy entries match the SDK's path-only convention. Falls back to the
 * raw input if URL parsing throws (defensive — better to log a weird
 * string than skip the row).
 */
function extractEndpointPath(url: string): string {
  try { return new URL(url).pathname || url; } catch { return url; }
}

/**
 * Convert an x402 `details.amount` field (USDC in micro-units, 6 decimals)
 * to a USD float. Mirrors the SDK's `appendCostLog` math so the proxy and
 * `cost_log.jsonl` agree to the cent.
 */
function paymentAmountToUsd(amount: string | number | undefined): number {
  if (amount === undefined || amount === null) return 0;
  const n = typeof amount === 'string' ? parseFloat(amount) : amount;
  if (!Number.isFinite(n)) return 0;
  return n / 1e6;
}

// ======================================================================
// Request classification (smart routing infrastructure)
// ======================================================================

type RequestCategory = 'simple' | 'code' | 'default';

interface ClassifiedRequest {
  category: RequestCategory;
  suggestedModel?: string;
}

export function classifyRequest(body: string): ClassifiedRequest {
  try {
    const parsed = JSON.parse(body);
    const messages = parsed.messages;
    if (!Array.isArray(messages) || messages.length === 0) {
      return { category: 'default' };
    }

    const lastMessage = messages[messages.length - 1];
    let content = '';
    if (typeof lastMessage.content === 'string') {
      content = lastMessage.content;
    } else if (Array.isArray(lastMessage.content)) {
      content = lastMessage.content
        .filter(
          (b: { type: string; text?: string }) => b.type === 'text' && b.text
        )
        .map((b: { text: string }) => b.text)
        .join('\n');
    }

    if (
      content.includes('```') ||
      content.includes('function ') ||
      content.includes('class ') ||
      content.includes('import ') ||
      content.includes('def ') ||
      content.includes('const ')
    ) {
      return { category: 'code' };
    }

    if (content.length < 100) {
      return { category: 'simple' };
    }

    return { category: 'default' };
  } catch {
    return { category: 'default' };
  }
}

// ======================================================================
// Shared helpers
// ======================================================================

async function extractPaymentHeader(
  response: Response
): Promise<string | null> {
  let paymentHeader = response.headers.get('payment-required');

  if (!paymentHeader) {
    try {
      const respBody = (await response.json()) as Record<string, unknown>;
      if (respBody.x402 || respBody.accepts) {
        paymentHeader = btoa(JSON.stringify(respBody));
      }
    } catch {
      // ignore parse errors
    }
  }

  return paymentHeader;
}
