/**
 * Music Generation capability — generate MP3 tracks via the BlockRun
 * `/v1/audio/generations` endpoint. Uses x402 payment (Base or Solana)
 * and shares the same pattern as VideoGen.
 *
 * Models, each a flat price per track (Base adds its $0.001 fee):
 * - `minimax/music-2.5+` (default): $0.20, a ~3-minute track whatever the
 *   duration hint; generation takes 1-3 minutes.
 * - `google/lyria-3.5`: $0.08, songs up to a few minutes whose length
 *   follows `duration_seconds` approximately; ~15-60 seconds.
 * - `google/lyria-3-clip`: $0.04, always a 30-second clip; ~15 seconds.
 * A fast track comes back on the POST; a slow one answers 202 + poll_url.
 *
 * The generated URL is time-limited (~24h) from the upstream CDN, so
 * the tool downloads the MP3 to disk immediately and stores the local
 * path. Optional contentId integration records the track as a budget-
 * tracked asset on a Content piece.
 */

import fs from 'node:fs';
import path from 'node:path';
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
import type { CapabilityHandler, CapabilityResult, ExecutionScope } from '../agent/types.js';
import { loadChain, VERSION, type Chain } from '../config.js';
import { gatewayBase, gatewayHeaders, walletMayPay } from '../payments/auth-mode.js';
import { logger } from '../logger.js';
import type { ContentLibrary } from '../content/library.js';
import { isWalletKeyPath } from './sensitive-paths.js';
import { findModel, estimateCostUsd, type GatewayModel } from '../gateway-models.js';
import { recordUsage } from '../stats/tracker.js';
import { noChargeNote } from '../payments/billing-copy.js';
import { pollImageJob } from './imagegen.js';

interface MusicGenInput {
  prompt: string;
  output_path?: string;
  model?: string;
  instrumental?: boolean;
  lyrics?: string;
  duration_seconds?: number;
  contentId?: string;
}

export interface MusicGenDeps {
  library?: ContentLibrary;
  onContentChange?: () => void | Promise<void>;
}

const DEFAULT_MODEL = 'minimax/music-2.5+';
// Flat per-track charge on Base (price + the $0.001 fee) for each known model,
// used when the catalog is unavailable. MiniMax's $0.20 is the gateways' fixed
// final price; Lyria is Google's list price (2026-12-03). An unknown model
// falls back to the dearest row, so it can never be undercounted.
const PRICE_USD: Record<string, number> = {
  'minimax/music-2.5+': 0.2,
  'google/lyria-3.5': 0.081,
  'google/lyria-3-clip': 0.041,
};
const MAX_PRICE_USD = Math.max(...Object.values(PRICE_USD));

/** The flat fallback for `modelId` (the dearest known track when unknown). */
function fallbackMusicPrice(modelId: string): number {
  return Object.hasOwn(PRICE_USD, modelId) ? PRICE_USD[modelId] : MAX_PRICE_USD;
}

/**
 * Resolve the per-track USD cost for the budget check + asset record. The `model`
 * param is caller-selectable, so a pricier non-default music model would be
 * charged its real price by the gateway but counted at the flat default
 * otherwise — the same undercount class the ImageGen/VideoGen fixes close. Take
 * the higher of the live catalog price (already fee-inclusive via
 * estimateCostUsd) and that model's own flat fallback — not the default's, which
 * would book a $0.04 Lyria clip at MiniMax's $0.20. Exported for tests.
 */
export function resolveMusicUnitCost(catalogModel: GatewayModel | null, modelId: string = catalogModel?.id ?? DEFAULT_MODEL): number {
  const catalogUsd = catalogModel ? estimateCostUsd(catalogModel, {}) : 0;
  return Math.max(catalogUsd, fallbackMusicPrice(modelId));
}

/** What to report when the gateway gives no duration. */
function fallbackDurationSeconds(modelId: string): number | undefined {
  if (modelId === 'google/lyria-3-clip') return 30;
  if (modelId === 'google/lyria-3.5') return undefined;
  return 180;
}
/** duration_seconds range on /v1/audio/generations. */
const MIN_DURATION_SECONDS = 5;
const MAX_DURATION_SECONDS = 240;
// MiniMax generation is 1-3 minutes + small buffer for payment + download.
const GEN_TIMEOUT_MS = 240_000;
const DOWNLOAD_TIMEOUT_MS = 60_000;

function buildExecute(deps: MusicGenDeps) {
  return async function execute(
    input: Record<string, unknown>,
    ctx: ExecutionScope,
  ): Promise<CapabilityResult> {
    const { prompt, output_path, model, instrumental, lyrics, duration_seconds, contentId } =
      input as unknown as MusicGenInput;

    if (!prompt) return { output: 'Error: prompt is required', isError: true };
    if (instrumental === true && lyrics) {
      return {
        output: 'Error: cannot set both `instrumental: true` and `lyrics` — pick one',
        isError: true,
      };
    }

    // The gateway's own range (z.number().int().min(5).max(240)); it answers
    // anything else with a 400 before payment, so refuse it here first.
    if (
      duration_seconds != null &&
      (!Number.isInteger(duration_seconds) || duration_seconds < MIN_DURATION_SECONDS || duration_seconds > MAX_DURATION_SECONDS)
    ) {
      return {
        output: `Error: duration_seconds must be a whole number from ${MIN_DURATION_SECONDS} to ${MAX_DURATION_SECONDS}; got ${JSON.stringify(duration_seconds)}. ${noChargeNote()}`,
        isError: true,
      };
    }

    const musicModel = model || DEFAULT_MODEL;

    // Resolve the per-track cost ONCE (catalog price if available, else the flat
    // default) — reused by the budget check and the asset record so a pricier
    // non-default model can't undercount the content budget. Best-effort lookup.
    let musicCatalogModel: GatewayModel | null = null;
    try {
      musicCatalogModel = await findModel(musicModel);
    } catch { /* catalog unreachable — resolveMusicUnitCost falls back to PRICE_USD */ }
    const trackCostUsd = resolveMusicUnitCost(musicCatalogModel, musicModel);

    if (contentId && deps.library) {
      const content = deps.library.get(contentId);
      if (!content) {
        return { output: `Content ${contentId} not found. ${noChargeNote()}` };
      }
      if (content.spentUsd + trackCostUsd > content.budgetUsd + 1e-9) {
        return {
          output:
            `## Music generation skipped\n` +
            `- Would exceed budget: spent $${content.spentUsd.toFixed(2)} + fixed ` +
            `$${trackCostUsd.toFixed(2)} > cap $${content.budgetUsd.toFixed(2)}\n\n` +
            noChargeNote(),
        };
      }
    }

    const chain = loadChain();
    const apiUrl = gatewayBase();
    const endpoint = `${apiUrl}/v1/audio/generations`;

    const outPath = output_path
      ? (path.isAbsolute(output_path) ? output_path : path.resolve(ctx.workingDir, output_path))
      : path.resolve(ctx.workingDir, `generated-${Date.now()}.mp3`);
    // Don't let a caller-controlled output_path overwrite the wallet key store.
    if (isWalletKeyPath(outPath)) {
      return { output: `Error: refusing to write to the wallet key store: ${outPath}`, isError: true };
    }

    const body = JSON.stringify({
      model: musicModel,
      prompt,
      ...(instrumental !== undefined ? { instrumental } : {}),
      ...(lyrics ? { lyrics } : {}),
      ...(duration_seconds != null ? { duration_seconds } : {}),
    });

    const headers: Record<string, string> = {
      ...gatewayHeaders(),
      'Content-Type': 'application/json',
      'User-Agent': `franklin/${VERSION}`,
    };

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), GEN_TIMEOUT_MS);
    const onAbort = () => controller.abort();
    ctx.abortSignal.addEventListener('abort', onAbort, { once: true });

    const callStartedAt = Date.now();
    try {
      let response = await fetch(endpoint, {
        method: 'POST',
        signal: controller.signal,
        headers,
        body,
      });

      let paymentHeaders: Record<string, string> | null = null;
      if (response.status === 402 && walletMayPay(headers)) {
        paymentHeaders = await signPayment(response, chain, endpoint);
        if (!paymentHeaders) {
          return { output: 'Payment failed. Check wallet balance with: franklin balance', isError: true };
        }
        response = await fetch(endpoint, {
          method: 'POST',
          signal: controller.signal,
          headers: { ...headers, ...paymentHeaders },
          body,
        });
      }

      if (!response.ok) {
        const errText = await response.text().catch(() => '');
        return {
          output: `Music generation failed (${response.status}): ${errText.slice(0, 300)}`,
          isError: true,
        };
      }

      let result = (await response.json()) as {
        data?: { url?: string; duration_seconds?: number; lyrics?: string }[];
        status?: string;
        poll_url?: string;
      };

      // Slow tracks outrun the gateway's inline window: it answers 202 +
      // poll_url and settles on the first completed poll, so nothing is charged
      // until then. Same contract (and same signed header on each poll) as the
      // ImageGen async path.
      if (response.status === 202 && result.poll_url) {
        const pollEndpoint = result.poll_url.startsWith('http')
          ? result.poll_url
          : `${new URL(apiUrl).origin}${result.poll_url}`;
        clearTimeout(timeout);
        let outcome = await pollImageJob(
          pollEndpoint,
          paymentHeaders ? { ...headers, ...paymentHeaders } : headers,
          controller.signal,
        );
        // The poll may refuse the POST's authorization: the gateway builds the
        // poll's requirements with a longer timeout than the music POST's, and a
        // strict facilitator (Circle, on Arc) rejects the mismatch as
        // invalid_payment_requirements. The poll publishes its own 402 challenge
        // and accepts a fresh signature from the same wallet, so sign that one.
        // The job settles once, on the first completed poll: no double charge.
        if (outcome.kind === 'poll_http_error' && outcome.status === 402 && paymentHeaders && walletMayPay(headers)) {
          const challenge = await fetch(pollEndpoint, { method: 'GET', headers, signal: controller.signal });
          const fresh = challenge.status === 402 ? await signPayment(challenge, chain, pollEndpoint) : null;
          if (fresh) {
            outcome = await pollImageJob(pollEndpoint, { ...headers, ...fresh }, controller.signal);
          }
        }
        if (outcome.kind === 'failed') {
          return {
            output: `Music generation failed upstream: ${JSON.stringify(outcome.error ?? '').slice(0, 240)}. ${noChargeNote()}`,
            isError: true,
          };
        }
        if (outcome.kind === 'poll_http_error') {
          return { output: `Music poll failed (${outcome.status}): ${outcome.bodyPreview}`, isError: true };
        }
        if (outcome.kind === 'timed_out') {
          return {
            output:
              'Music generation was queued but did not complete within 5 minutes. ' +
              'The gateway only charges when a poll sees the finished track.',
            isError: true,
          };
        }
        result = outcome.body as typeof result;
      }

      const track = result.data?.[0];
      if (!track?.url) {
        return { output: 'No track URL returned from API', isError: true };
      }

      // Record the settled x402 spend so MusicGen lands in franklin stats /
      // insights AND counts against the --max-spend ceiling — image/video gen
      // already do this; music was the lone media tool that bypassed recordUsage.
      try { recordUsage(musicModel, 0, 0, trackCostUsd, Date.now() - callStartedAt); } catch { /* best-effort */ }

      // CDN URLs expire in ~24h — download NOW.
      const dlCtrl = new AbortController();
      const dlTimeout = setTimeout(() => dlCtrl.abort(), DOWNLOAD_TIMEOUT_MS);
      const mp3Resp = await fetch(track.url, { signal: dlCtrl.signal });
      clearTimeout(dlTimeout);
      if (!mp3Resp.ok) {
        return {
          output: `Music URL fetched but MP3 download failed (${mp3Resp.status}): ${track.url}`,
          isError: true,
        };
      }
      const buffer = Buffer.from(await mp3Resp.arrayBuffer());
      fs.mkdirSync(path.dirname(outPath), { recursive: true });
      fs.writeFileSync(outPath, buffer);

      const fileSize = fs.statSync(outPath).size;
      const sizeMB = (fileSize / 1_048_576).toFixed(1);
      const dur = track.duration_seconds ?? fallbackDurationSeconds(musicModel);
      const lyricsPreview = track.lyrics
        ? `\n\n**Generated lyrics:**\n\n${track.lyrics.slice(0, 600)}${track.lyrics.length > 600 ? '\n...' : ''}`
        : '';

      let contentSummary = '';
      if (contentId && deps.library) {
        const rec = deps.library.addAsset(contentId, {
          kind: 'audio',
          source: musicModel,
          costUsd: trackCostUsd,
          data: outPath,
        });
        if (rec.ok) {
          if (deps.onContentChange) await deps.onContentChange();
          const c = deps.library.get(contentId);
          contentSummary =
            `\n\n## Content updated\n` +
            `- Attached to \`${contentId}\` at est. $${trackCostUsd.toFixed(2)}\n` +
            (c
              ? `- Spent: $${c.spentUsd.toFixed(2)} / $${c.budgetUsd.toFixed(2)} cap ` +
                `(remaining $${(c.budgetUsd - c.spentUsd).toFixed(2)})`
              : '');
        } else {
          contentSummary =
            `\n\n## Content NOT updated\n- ${rec.reason}\n- Track saved locally; ` +
            `cost NOT recorded against the content budget.`;
        }
      }

      return {
        output:
          `Track saved to ${outPath} (${sizeMB}MB, ${dur !== undefined ? `${dur}s` : 'length not reported'}, ${musicModel})\n` +
          `Prompt sent: ${prompt}\n\n` +
          `Open with: open ${outPath}${lyricsPreview}${contentSummary}`,
      };
    } catch (err) {
      const msg = (err as Error).message || '';
      if (msg.includes('abort')) {
        return {
          output: `Music generation timed out or was aborted (limit ${Math.round(GEN_TIMEOUT_MS / 1000)}s).`,
          isError: true,
        };
      }
      return { output: `Error: ${msg}`, isError: true };
    } finally {
      clearTimeout(timeout);
      ctx.abortSignal.removeEventListener('abort', onAbort);
    }
  };
}

// ─── Payment ───────────────────────────────────────────────────────

async function signPayment(
  response: Response,
  chain: Chain,
  endpoint: string,
): Promise<Record<string, string> | null> {
  try {
    const paymentHeader = await extractPaymentReq(response);
    if (!paymentHeader) return null;

    if (chain === 'solana') {
      const wallet = await getOrCreateSolanaWallet();
      const paymentRequired = parsePaymentRequired(paymentHeader);
      const details = extractPaymentDetails(paymentRequired, SOLANA_NETWORK);
      const secretBytes = await solanaKeyToBytes(wallet.privateKey);
      const feePayer = details.extra?.feePayer || details.recipient;
      const payload = await createSolanaPaymentPayload(
        secretBytes,
        wallet.address,
        details.recipient,
        details.amount,
        feePayer as string,
        {
          resourceUrl: details.resource?.url || endpoint,
          resourceDescription: details.resource?.description || 'Franklin music generation',
          maxTimeoutSeconds: details.maxTimeoutSeconds || 300,
          extra: details.extra as Record<string, unknown> | undefined,
        },
      );
      return { 'PAYMENT-SIGNATURE': payload };
    }
    const wallet = getOrCreateWallet();
    const paymentRequired = parsePaymentRequired(paymentHeader);
    const details = extractPaymentDetails(paymentRequired);
    const payload = await createPaymentPayload(
      wallet.privateKey as `0x${string}`,
      wallet.address,
      details.recipient,
      details.amount,
      details.network || 'eip155:8453',
      {
        resourceUrl: details.resource?.url || endpoint,
        resourceDescription: details.resource?.description || 'Franklin music generation',
        maxTimeoutSeconds: details.maxTimeoutSeconds || 300,
        extra: details.extra as Record<string, unknown> | undefined,
      },
    );
    return { 'PAYMENT-SIGNATURE': payload };
  } catch (err) {
    logger.warn(`[franklin] Music payment error: ${(err as Error).message}`);
    return null;
  }
}

async function extractPaymentReq(response: Response): Promise<string | null> {
  let header = response.headers.get('payment-required');
  if (!header) {
    try {
      const body = (await response.json()) as Record<string, unknown>;
      if (body.x402 || body.accepts) header = btoa(JSON.stringify(body));
    } catch { /* ignore */ }
  }
  return header;
}

// ─── Export ────────────────────────────────────────────────────────

export function createMusicGenCapability(deps: MusicGenDeps = {}): CapabilityHandler {
  return {
    spec: {
      name: 'MusicGen',
      description:
        "Generate an MP3 track from a text prompt (plus optional lyrics or " +
        "instrumental flag). Calls BlockRun's /v1/audio/generations. Flat " +
        "price per track (Base adds $0.001): minimax/music-2.5+ (default) " +
        "$0.20, always ~3 min, takes 1–3 minutes; google/lyria-3.5 $0.08, " +
        "length follows duration_seconds roughly, takes ~15–60s, returns " +
        "timestamped lyrics; google/lyria-3-clip $0.04, always 30s, takes " +
        "~15s. A prompt refused by the model's content policy gets a 400 " +
        "and is not charged. ALWAYS confirm with the user before calling. " +
        "Pass contentId to attach to a Content piece (budget is checked " +
        "before paying).",
      input_schema: {
        type: 'object',
        properties: {
          prompt: { type: 'string', description: 'Self-contained music style / mood / description. ' +
            'The music model sees ONLY this text, never the conversation: when the user refers to earlier messages, ' +
            'write those details into the prompt.' },
          output_path: { type: 'string', description: 'Where to save the MP3. Default: generated-<timestamp>.mp3' },
          model: { type: 'string', description: 'Music model: minimax/music-2.5+ (default), google/lyria-3.5 or google/lyria-3-clip.' },
          instrumental: { type: 'boolean', description: 'No vocals. Cannot combine with `lyrics`.' },
          lyrics: { type: 'string', description: 'Custom lyrics. Cannot combine with `instrumental: true`.' },
          duration_seconds: { type: 'integer', minimum: MIN_DURATION_SECONDS, maximum: MAX_DURATION_SECONDS, description: 'Target length in seconds (5-240). Only google/lyria-3.5 follows it, roughly; MiniMax is always ~3 min and the Lyria clip always 30s.' },
          contentId: { type: 'string', description: 'Optional Content id to attach and budget against.' },
        },
        required: ['prompt'],
      },
    },
    execute: buildExecute(deps),
    concurrent: false,
  };
}

export const musicGenCapability: CapabilityHandler = createMusicGenCapability();
