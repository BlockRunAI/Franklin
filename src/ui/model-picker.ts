/**
 * Interactive model picker for Franklin.
 * Shows categorized model list, supports shortcuts and arrow-key selection.
 */

import readline from 'node:readline';
import chalk from 'chalk';
import { sortModelsNewestFirst } from '@blockrun/model-catalog';
import { getGatewayModels, type GatewayModel } from '../gateway-models.js';
import { FREE_DEFAULT_MODEL } from '../free-models.js';
import { getModelCatalog, onModelCatalogChange } from '../model-catalog.js';

// ─── Model Shortcuts (same as proxy) ───────────────────────────────────────

const LEGACY_SHORTCUTS: Record<string, string> = {
  // Routing profiles — Auto is the only profile surfaced in the picker.
  // `eco` / `premium` were retired 2026-05-03 (V4 Pro launch made Auto cheap
  // enough that separate profiles for "cheap" and "best" were redundant).
  // The shortcuts still resolve through parseRoutingProfile() for back-compat
  // with old configs/sessions, which silently promotes them to Auto.
  auto: 'blockrun/auto',
  smart: 'blockrun/auto',
  eco: 'blockrun/auto',
  premium: 'blockrun/auto',
  // Anthropic — `claude` follows Opus; `fable` is the Mythos-class tier above it.
  // The generic `opus` / `claude` / `sonnet` aliases follow the newest model
  // in each line — Opus 5.5 ($4/$20) and Sonnet 5.5 ($2/$10) since
  // 2026-11-27, matching ClawRouter and the shared model-catalog policy.
  // `fable` stays on Fable 5 (Fable 5.2 is Base-only). Explicit pins below
  // (`opus-5`, `sonnet-5`, `opus-4.8`, ...) keep naming the model you type.
  fable: 'anthropic/claude-fable-5',
  'fable-5': 'anthropic/claude-fable-5',
  sonnet: 'anthropic/claude-sonnet-5.5',
  claude: 'anthropic/claude-opus-5.5',
  'sonnet-5': 'anthropic/claude-sonnet-5',
  'sonnet-4.6': 'anthropic/claude-sonnet-4.6',
  'sonnet-4.5': 'anthropic/claude-sonnet-4.5',
  opus: 'anthropic/claude-opus-5.5',
  'opus-5': 'anthropic/claude-opus-5',
  // 2026-10 additions — explicit version pins.
  'opus-5.5': 'anthropic/claude-opus-5.5',
  'sonnet-5.5': 'anthropic/claude-sonnet-5.5',
  'fable-5.1': 'anthropic/claude-fable-5.1',
  'opus-4.8': 'anthropic/claude-opus-4.8',
  'opus-4.7': 'anthropic/claude-opus-4.7',
  // Hidden from /v1/models since 2026-08, still served (probed 2026-08-29).
  'opus-4.6': 'anthropic/claude-opus-4.6',
  'opus-4.5': 'anthropic/claude-opus-4.5',
  haiku: 'anthropic/claude-haiku-4.5',
  'haiku-4.5': 'anthropic/claude-haiku-4.5',
  // OpenAI
  // `gpt` / `gpt5` / `gpt-5` / `gpt-5.6` follow the everyday flagship —
  // GPT-6.2 Sol since 2026-11-27 ($2/$10, was GPT-5.6 Sol at $4/$20), the
  // generation refresh's successor to GPT-5.5 and 5.4. The shared catalog maps
  // `gpt` to GPT-6.2 Astra ($8/$40); Franklin's override keeps it on Sol so
  // the bare alias does not quadruple in price. `gpt-5.6-sol` still pins 5.6.
  gpt: 'openai/gpt-6.2-sol',
  gpt5: 'openai/gpt-6.2-sol',
  'gpt-5': 'openai/gpt-6.2-sol',
  'gpt-5.6': 'openai/gpt-6.2-sol',
  // GPT-6 family + GPT-5.1 (2026-10) — explicit pins.
  'gpt-6-astra': 'openai/gpt-6-astra',
  'gpt-6-sol': 'openai/gpt-6-sol',
  'gpt-6-luna': 'openai/gpt-6-luna',
  // GPT-6.1 Sol (live /api/v1/models 2026-10-20, Base + Solana): same $2/$10
  // as GPT-6 Sol with a newer knowledge cutoff. Explicit pin only.
  'gpt-6.1-sol': 'openai/gpt-6.1-sol',
  // GPT-6.2 Sol (live 2026-11-27, $2/$10, vision + tools) — explicit pin.
  'gpt-6.2-sol': 'openai/gpt-6.2-sol',
  // GPT-6.3 Astra (live 2026-12-11, $8/$40, vision + reasoning, 1.05M ctx):
  // OpenAI's Astra flagship. `astra` follows the newest Astra; `gpt-6.2-astra`
  // (shared catalog) and `gpt-6-astra` keep pinning the older builds. `gpt`
  // stays on Sol for the price reason above.
  astra: 'openai/gpt-6.3-astra',
  'gpt-6.3-astra': 'openai/gpt-6.3-astra',
  'gpt-5.1': 'openai/gpt-5.1',
  'gpt-5.6-sol': 'openai/gpt-5.6-sol',
  'gpt-5.6-terra': 'openai/gpt-5.6-terra',
  'gpt-5.6-luna': 'openai/gpt-5.6-luna',
  // GPT-5.6 pro reasoning tier (gateway, 2026-08). Same base models with pro
  // reasoning mode on, each at its base tier's price (Sol Pro $4/$20, Terra
  // Pro $2/$12, Luna Pro $0.2/$1.2 — live 2026-10-02) — so the pro ids are the
  // better pick for anything reasoning-shaped. `gpt` stays pinned
  // to Sol: bare aliases track the gateway's flagship, not the cheapest
  // sibling.
  'gpt-5.6-sol-pro': 'openai/gpt-5.6-sol-pro',
  'sol-pro': 'openai/gpt-5.6-sol-pro',
  'gpt-5.6-terra-pro': 'openai/gpt-5.6-terra-pro',
  'terra-pro': 'openai/gpt-5.6-terra-pro',
  'gpt-5.6-luna-pro': 'openai/gpt-5.6-luna-pro',
  'luna-pro': 'openai/gpt-5.6-luna-pro',
  'gpt-5.5': 'openai/gpt-5.5',
  'gpt-5.5-pro': 'openai/gpt-5.5-pro',
  // The rolling `chat-latest` alias — whatever ChatGPT currently serves as its
  // default (GPT-5.5 Instant today), tuned for speed and concision. Priced
  // like GPT-5.5 but capped at 128K context.
  'chat-latest': 'openai/chat-latest',
  chatgpt: 'openai/chat-latest',
  instant: 'openai/chat-latest',
  'gpt-5.4': 'openai/gpt-5.4',
  'gpt-5.4-pro': 'openai/gpt-5.4-pro',
  'gpt-5.4-mini': 'openai/gpt-5.4-mini',
  'gpt-5.4-nano': 'openai/gpt-5.4-nano',
  'gpt-5.3': 'openai/gpt-5.3',
  'gpt-5.2': 'openai/gpt-5.2',
  'gpt-5.2-pro': 'openai/gpt-5.2-pro',
  'gpt-4.1': 'openai/gpt-4.1',
  'gpt-4.1-mini': 'openai/gpt-4.1-mini',
  'gpt-4.1-nano': 'openai/gpt-4.1-nano',
  '4o': 'openai/gpt-4o',
  'gpt-4o': 'openai/gpt-4o',
  'gpt-4o-mini': 'openai/gpt-4o-mini',
  codex: 'openai/gpt-5.3-codex',
  // Hidden from /v1/models, still served (probed 2026-08-29). gpt-5-nano is
  // NOT redirected — the gateway keeps serving it at its own price.
  nano: 'openai/gpt-5-nano',
  // gpt-5-mini retires 2026-12-11 and the gateway serves gpt-5.6-luna under
  // its name from then on ($0.25/$2 -> $0.20/$1.20), so `mini` names it now.
  mini: 'openai/gpt-5.6-luna',
  // The o-series is retired: o1 / o3-mini / o4-mini since 2026-10-23, o3 on
  // 2026-12-11. The gateway redirects every one to gpt-5.4-mini, so these
  // pins name the model that actually answers.
  o3: 'openai/gpt-5.4-mini',
  'o3-mini': 'openai/gpt-5.4-mini',
  o4: 'openai/gpt-5.4-mini',
  'o4-mini': 'openai/gpt-5.4-mini',
  o1: 'openai/gpt-5.4-mini',
  // Google
  // `gemini` follows the flagship Pro build (3.1 since 2026-08), matching the
  // bare-alias-tracks-flagship rule `gpt`, `grok` and `glm` already use.
  // Google retires Gemini 2.5 on 2026-12-01 and the gateway serves 3.8 Flash
  // under the 2.5 Pro name, so the 2.5 aliases name that model.
  gemini: 'google/gemini-3.1-pro',
  'gemini-2.5': 'google/gemini-3.8-flash',
  'gemini-2.5-pro': 'google/gemini-3.8-flash',
  // `flash` follows the newest Flash generation — 3.8 since 2026-10-20, at
  // the same $0.75/$3.75 as 3.6 and live on both chains. 3.6 stays reachable
  // as `gemini-3.6`. 3.5 Flash was retired 2026-11-24 (Google serves 3.6 under
  // its name), and 2.5 Flash retires 2026-12-01 (3.5 Flash-Lite, same price),
  // so those two aliases name their successors.
  flash: 'google/gemini-3.8-flash',
  'gemini-flash': 'google/gemini-3.8-flash',
  'gemini-3.6': 'google/gemini-3.6-flash',
  'gemini-3.6-flash': 'google/gemini-3.6-flash',
  'gemini-3.5-flash': 'google/gemini-3.6-flash',
  'gemini-2.5-flash': 'google/gemini-3.5-flash-lite',
  'gemini-3-flash-preview': 'google/gemini-3-flash-preview',
  // Gemini 3.8 Flash (live 2026-10-20, both chains) — same $0.75/$3.75 as 3.6.
  'gemini-3.8': 'google/gemini-3.8-flash',
  'gemini-3.8-flash': 'google/gemini-3.8-flash',
  // Flash Lite — thinking-mode Gemini for high-throughput work. `flash-lite`
  // follows the newest (3.5); 3.1 is cheaper still and stays explicit.
  'flash-lite': 'google/gemini-3.5-flash-lite',
  'gemini-3.5-flash-lite': 'google/gemini-3.5-flash-lite',
  'gemini-3.1-flash-lite': 'google/gemini-3.1-flash-lite',
  'gemini-2.5-flash-lite': 'google/gemini-2.5-flash-lite',
  // Gemini 4 Argon (live 2026-10-20, both chains) — explicit pins only. Bare
  // `gemini` stays on 3.1 Pro until Argon has production history; moving it
  // would change which model (and price) existing users get.
  argon: 'google/gemini-4-argon',
  'gemini-4': 'google/gemini-4-argon',
  'gemini-4-argon': 'google/gemini-4-argon',
  'gemini-3': 'google/gemini-3.1-pro',
  'gemini-3.1': 'google/gemini-3.1-pro',
  // xAI — `grok` follows the public flagship per the bare-alias-tracks-
  // flagship convention: grok-4.5 from 2026-07-14, grok-4.7 from 2026-11-27
  // (same $2/$6, same 500K window). 4.3 stays pinned: it's cheaper
  // ($1.25/$2.50) and carries 1M context, so it's the better pick for
  // long-context work. (grok-3 and the fast families are hidden on the
  // gateway; explicit IDs still resolve.)
  grok: 'xai/grok-4.7',
  'grok-4.5': 'xai/grok-4.5',
  // Grok 4.7 / 4.6 (2026-10) — explicit pins.
  'grok-4.7': 'xai/grok-4.7',
  'grok-4.6': 'xai/grok-4.6',
  'grok-4.3': 'xai/grok-4.3',
  'grok-build': 'xai/grok-build-0.1',
  // grok-3 / grok-4-0709 / the grok-4-1-fast pair are retired at xAI. The
  // gateway pins every one of them to grok-4.3 and bills grok-4.3's rate
  // (blockrun model-maps.ts, "Retired -> grok-4.3"), so these pins name what
  // actually answers. `grok-4` is the generation alias and follows `grok`.
  'grok-3': 'xai/grok-4.3',
  'grok-4': 'xai/grok-4.7',
  'grok-fast': 'xai/grok-4.3',
  'grok-4.1': 'xai/grok-4.3',
  // DeepSeek — paid SKUs route through deepseek/* (gateway aliases serve V4
  // Flash modes upstream); free tier routes through nvidia/*.
  deepseek: 'deepseek/deepseek-v4.1-flash', // V4.1 Flash (paid, $0.14/$0.28)
  r1: 'deepseek/deepseek-reasoner',       // V4 Flash Reasoner (paid)
  // V4 Pro: paid flagship, 1.6T MoE / 49B active, 1M ctx, $1.32/$3.96 (live 2026-10-02).
  'deepseek-v4-pro': 'deepseek/deepseek-v4-pro',
  'dsv4-pro': 'deepseek/deepseek-v4-pro',
  'v4-pro': 'deepseek/deepseek-v4-pro',
  // V4.1 Flash (live on Base and Solana 2026-10-20, $0.14/$0.28): the
  // gateway's own name for the model deepseek-chat also serves — same
  // upstream, same price, same non-thinking default. `deepseek` points here
  // now that both chains list it (the `glm` rule). NOTE `deepseek-v4-flash` /
  // `dsv4` are FREE aliases (below) and must not move to this paid id.
  'deepseek-v4.1-flash': 'deepseek/deepseek-v4.1-flash',
  'deepseek-v4.1': 'deepseek/deepseek-v4.1-flash',
  'v4.1-flash': 'deepseek/deepseek-v4.1-flash',
  // V4 Flash Vision (experimental, live 2026-10-20): the paid DeepSeek SKU
  // that takes images, $0.30/$1.20. Names match the shared catalog policy.
  'deepseek-v4-flash-vision-exp': 'deepseek/deepseek-v4-flash-vision-exp',
  'deepseek-vision': 'deepseek/deepseek-v4-flash-vision-exp',
  'v4-flash-vision': 'deepseek/deepseek-v4-flash-vision-exp',
  // The free nvidia/deepseek-v4-flash SKU was EOL'd by the gateway (410).
  // Point the deepseek-free aliases at the current free default so muscle
  // memory keeps working without handing back a dead id.
  'deepseek-v4': FREE_DEFAULT_MODEL,
  'deepseek-v4-flash': FREE_DEFAULT_MODEL,
  dsv4: FREE_DEFAULT_MODEL,
  'deepseek-v3.2': FREE_DEFAULT_MODEL,
  'deepseek-v3': FREE_DEFAULT_MODEL,
  // Free tier. On 2026-08-30 the gateway rotated the ENTIRE free pool: every
  // id these aliases used to name (nemotron-nano-9b-v2, mistral-nemotron,
  // nemotron-nano-12b-v2-vl, step-3.7-flash) left the catalog and is now
  // answered by a substitute. They all resolve to the current free default
  // instead — the retired-free-id pattern this list has followed since the
  // qwen3-next EOL. Evidence and ordering: src/free-models.ts.
  //
  // NOTE: every free alias resolves to a $0 model. The free tier NEVER falls
  // back to a paid model.
  free: FREE_DEFAULT_MODEL,
  qwen: FREE_DEFAULT_MODEL,
  qwen3: FREE_DEFAULT_MODEL,
  'qwen3-next': FREE_DEFAULT_MODEL,
  'qwen3.5': FREE_DEFAULT_MODEL,
  glm4: FREE_DEFAULT_MODEL,
  'deepseek-free': FREE_DEFAULT_MODEL,
  'qwen-coder': FREE_DEFAULT_MODEL,
  'qwen-think': FREE_DEFAULT_MODEL,
  'gpt-oss': FREE_DEFAULT_MODEL,
  'gpt-oss-small': FREE_DEFAULT_MODEL,
  'mistral-small': FREE_DEFAULT_MODEL,
  'mistral-nemotron': FREE_DEFAULT_MODEL,
  'nano-9b': FREE_DEFAULT_MODEL,
  // Free vision aliases kept as muscle memory, but they no longer promise
  // vision: the gateway serves both free vision ids from a text-only model
  // (see router/vision.ts). They resolve to the free default like every other
  // retired free id.
  'nano-vl': FREE_DEFAULT_MODEL,
  'free-vision': FREE_DEFAULT_MODEL,
  // omni IS the free default now (the only free id on both chains), so these
  // are the same target rather than a redirect.
  omni: FREE_DEFAULT_MODEL,
  'free-omni': FREE_DEFAULT_MODEL,
  'nano-omni': FREE_DEFAULT_MODEL,
  // nemotron-3-nano-30b was delisted by the gateway on 2026-09-08 (NVIDIA
  // deprovisioned it), so `nano-30b` joins the retired-free-id pattern.
  'nano-30b': FREE_DEFAULT_MODEL,
  // Explicit pins to other live free ids (Base + Solana, 2026-10-20) — they
  // resolve to the id the user typed, never to the default.
  laguna: 'poolside/laguna-xs-2.1',
  'ultra-550b': 'nvidia/nemotron-3-ultra-550b',
  // Meta's Muse Glimmer 30B, free on NVIDIA (gateway 2026-10-02). A reasoning
  // model: give it a real max_tokens budget or it answers blank.
  'muse-glimmer': 'nvidia/muse-glimmer-30b',
  'muse-glimmer-30b': 'nvidia/muse-glimmer-30b',
  // Maverick left the gateway catalog on/before 2026-07-14 and the free pool
  // silently substitutes for it, so pointing users at it would promise a model
  // they don't get. Resolve to the current free default instead.
  llama: FREE_DEFAULT_MODEL,
  'llama-4': FREE_DEFAULT_MODEL,
  'llama-4-maverick': FREE_DEFAULT_MODEL,
  maverick: FREE_DEFAULT_MODEL,
  nemotron: FREE_DEFAULT_MODEL,
  devstral: FREE_DEFAULT_MODEL,
  // Others
  minimax: 'minimax/minimax-m3',
  'm3': 'minimax/minimax-m3',
  'm2.7': 'minimax/minimax-m2.7',
  // Qwen (paid). NOTE: bare `qwen` stays pinned to the FREE nvidia default
  // above — never repoint a free alias at a paid model.
  'qwen-max': 'qwen/qwen3.7-max',
  'qwen3.7-max': 'qwen/qwen3.7-max',
  'qwen-3.7-max': 'qwen/qwen3.7-max',
  // Qwen 3.8 (live 2026-10-20, both chains). Max is $2/$6, Flash $0.15/$0.47
  // and takes images. Explicit pins — `qwen-max` / `qwen-flash` stay on 3.7.
  'qwen3.8-max': 'qwen/qwen3.8-max',
  'qwen-3.8-max': 'qwen/qwen3.8-max',
  'qwen3.8-flash': 'qwen/qwen3.8-flash',
  'qwen-3.8-flash': 'qwen/qwen3.8-flash',
  'qwen-vision': 'qwen/qwen3.8-flash',
  // Plus and Flash round out the paid Qwen line — both 1M context with
  // reasoning. Flash at $0.03/$0.13 is the cheapest paid model on the gateway.
  'qwen-plus': 'qwen/qwen3.7-plus',
  'qwen3.7-plus': 'qwen/qwen3.7-plus',
  'qwen-flash': 'qwen/qwen3.7-flash',
  'qwen3.7-flash': 'qwen/qwen3.7-flash',
  // GLM-5.3 (2026-08) is Z.AI's flagship — same $1.4/$4.4 as 5.2 with 1M
  // context and always-on reasoning. It shipped Base-only, so `glm` held at 5.2
  // (a bare alias has to resolve on BOTH chains, or every Solana user gets an
  // HTTP 400 on `/model glm`) with a note to promote it the day 5.3 reached
  // Solana. It has: sol.blockrun.ai lists zai/glm-5.3 at $1.4/$4.4 (verified
  // 2026-10-20), so `glm` / `glm5` now follow the flagship like `gpt`, `grok`
  // and `gemini`. 5.2 stays reachable as `glm-5.2`.
  glm: 'zai/glm-5.3',
  'glm-5': 'zai/glm-5',
  'glm-5.3': 'zai/glm-5.3',
  // GLM-5.3 Flash (2026-08-29 catalog sync): 1M ctx, vision, $0.15/$0.5.
  'glm-5.3-flash': 'zai/glm-5.3-flash',
  'glm-flash': 'zai/glm-5.3-flash',
  'glm-5.2': 'zai/glm-5.2',
  // GLM-5.1 demoted to a back-compat pin 2026-06 (flagship is 5.2) — still
  // routes for anyone who wants the 200K-context build explicitly.
  'glm-5.1': 'zai/glm-5.1',
  'glm-turbo': 'zai/glm-5-turbo',
  'glm5': 'zai/glm-5.3',
  // Tencent + Xiaomi joined the gateway in 2026-08 — cheap reasoning at long
  // context, below the frontier tier. tencent/hy3 was retired 2026-09-24 (the
  // gateway now redirects it to qwen3.7-flash); Hy4 Preview is Tencent's live
  // model, so `hy3` / `tencent` follow it the way the K2.x pins follow K3.
  hy3: 'tencent/hy4-preview',
  tencent: 'tencent/hy4-preview',
  hy4: 'tencent/hy4-preview',
  'hy4-preview': 'tencent/hy4-preview',
  // No provider serves MiMo V2.5 or V2.5 Pro since 2026-12-11. The gateway
  // redirects both to deepseek-v4.1-flash (blockrun CAT-025b), so these pins
  // name the model that actually answers, like the o-series above.
  mimo: 'deepseek/deepseek-v4.1-flash',
  'mimo-v2.5-pro': 'deepseek/deepseek-v4.1-flash',
  'mimo-v2.5': 'deepseek/deepseek-v4.1-flash',
  'mimo-vision': 'deepseek/deepseek-v4.1-flash',
  xiaomi: 'deepseek/deepseek-v4.1-flash',
  // `kimi` follows the Kimi flagship: K3.1 Pro since 2026-11-27 ($2/$10, was
  // K3 at $3/$15), matching router-core's Kimi slot and the shared catalog.
  // `k3` keeps naming K3.
  kimi: 'moonshot/kimi-k3.1-pro',
  k3: 'moonshot/kimi-k3',
  // The K2.x line was retired by the gateway (2026-07, replaced by K3). These
  // shortcuts stay so muscle memory keeps working. They followed K3 until K3
  // itself was superseded; since 2026-11-28 they follow the flagship like
  // `kimi`, which is also cheaper ($2/$10 vs $3/$15). Only `k3` names K3.
  'k2.7': 'moonshot/kimi-k3.1-pro',
  'k2.6': 'moonshot/kimi-k3.1-pro',
  'kimi-k2.5': 'moonshot/kimi-k3.1-pro',
  'k2.5': 'moonshot/kimi-k3.1-pro',
  // Mistral Large 4 (live 2026-10-20, both chains): $1.36/$4.18, reasoning +
  // vision. Bare `mistral` is safe to take — `mistral-small` / `mistral-nemotron`
  // are the free aliases and stay free.
  mistral: 'mistral/mistral-large-4',
  'mistral-large': 'mistral/mistral-large-4',
  'mistral-large-4': 'mistral/mistral-large-4',
  // Poolside Laguna S 2.1 — the PAID sibling of the free laguna-xs ($0.09/$0.18).
  // `laguna` stays on the free XS model: a free alias never moves to a paid one.
  'laguna-s': 'poolside/laguna-s-2.1',
  'laguna-s-2.1': 'poolside/laguna-s-2.1',
};

/**
 * Resolve a model name — supports shortcuts. Returns the canonical model id.
 *
 * If the input matches a shortcut, the shortcut's target is returned. If the
 * input is already a fully-qualified `provider/model` id (contains a `/`), it
 * is returned verbatim so the gateway can validate it. Bare, unknown aliases
 * (e.g. `llama3`, `foo`) resolve to themselves too, but the gateway will
 * reject them — callers that care about a clean error should branch on
 * {@link resolveModelStrict} instead.
 */
export function resolveModel(input: string): string {
  const trimmed = input.trim();
  if (!trimmed) return trimmed;
  const lower = trimmed.toLowerCase();
  return MODEL_SHORTCUTS[lower] || trimmed;
}

/**
 * Strict variant of {@link resolveModel} — used by the `/model` handler so
 * an unknown bare alias surfaces a clean error in the UI instead of
 * forwarding `llama` to the gateway and getting back `HTTP 400: Unknown
 * model: llama` two turns later.
 *
 * Recognised:
 *   - Any entry in {@link MODEL_SHORTCUTS} (case-insensitive).
 *   - Any id of the form `provider/model` (e.g. `anthropic/claude-sonnet-5.5`).
 */
export function resolveModelStrict(
  input: string,
): { ok: true; id: string; viaShortcut: boolean } | { ok: false; suggestion: string } {
  const trimmed = input.trim();
  if (!trimmed) {
    return { ok: false, suggestion: 'Empty model name. Try /model sonnet or /model free.' };
  }
  const lower = trimmed.toLowerCase();
  if (Object.prototype.hasOwnProperty.call(MODEL_SHORTCUTS, lower)) {
    return { ok: true, id: MODEL_SHORTCUTS[lower]!, viaShortcut: MODEL_SHORTCUTS[lower] !== trimmed };
  }
  if (trimmed.includes('/')) {
    return { ok: true, id: trimmed, viaShortcut: false };
  }
  const known = Object.keys(MODEL_SHORTCUTS).sort();
  const head = known.slice(0, 6).join(', ');
  return {
    ok: false,
    suggestion:
      `Unknown model alias: "${trimmed}". Use a shortcut like ${head}, ` +
      `or a full id like anthropic/claude-sonnet-5.5.`,
  };
}

// ─── Curated Model List for Picker ─────────────────────────────────────────

export interface ModelEntry {
  id: string;
  shortcut: string;
  label: string;
  price: string;       // display string
  highlight?: boolean; // gold-tinted promo row
}

export interface ModelCategory {
  category: string;
  models: ModelEntry[];
}

const PROVIDER_ORDER = [
  'anthropic',
  'openai',
  'google',
  'xai',
  'zai',
  'moonshot',
  'minimax',
  'qwen',
  'deepseek',
  'tencent',
  'xiaomi',
  'mistral',
  'poolside',
  'cohere',
  'nvidia',
];

const PROVIDER_LABELS: Record<string, string> = {
  anthropic: 'Anthropic / Claude',
  openai: 'OpenAI / GPT',
  google: 'Google / Gemini',
  xai: 'xAI / Grok',
  zai: 'Z.AI / GLM',
  moonshot: 'Moonshot / Kimi',
  minimax: 'MiniMax',
  qwen: 'Qwen / Alibaba',
  deepseek: 'DeepSeek',
  tencent: 'Tencent / Hunyuan',
  xiaomi: 'Xiaomi / MiMo',
  mistral: 'Mistral',
  poolside: 'Poolside / Laguna',
  cohere: 'Cohere',
  nvidia: 'Free / NVIDIA',
};

/**
 * Single source of truth for the /model picker.
 * ~30 models across 6 categories. Every ID here is present in src/pricing.ts
 * and every shortcut is in MODEL_SHORTCUTS above.
 *
 * Both the Ink UI picker (src/ui/app.tsx) and the readline picker
 * (pickModel() below) import from this array. To add or remove models,
 * edit this one place.
 */
export const MODEL_SHORTCUTS: Record<string, string> = {};
export const PICKER_CATEGORIES: ModelCategory[] = [];
export const PICKER_MODELS_FLAT: ModelEntry[] = [];

function updateCatalogView(state: ReturnType<typeof getModelCatalog>): void {
  for (const key of Object.keys(MODEL_SHORTCUTS)) delete MODEL_SHORTCUTS[key];
  // Franklin's own aliases win over the shared policy: a remote catalog edit may
  // add new shortcuts, but never retarget one a user already relies on (that
  // would change which model runs, and what it costs, without a release). The
  // same rule keeps every existing free shortcut free.
  Object.assign(MODEL_SHORTCUTS, state.shortcuts, LEGACY_SHORTCUTS);
  const categories: ModelCategory[] = [{
    category: '🧠 Smart routing (auto-pick)',
    models: [{ id: 'blockrun/auto', shortcut: 'auto', label: 'Auto', price: 'routed' }],
  }, ...state.groups.filter(group => group.id !== 'other').map(group => ({
    category: group.title,
    models: group.models.map(model => ({
      id: model.id, label: model.name,
      // Shortest alias reads best in the picker column (`opus`, not `opus-5`).
      shortcut: Object.entries(MODEL_SHORTCUTS)
        .filter(([key, target]) => target === model.id && !key.includes('/'))
        .map(([key]) => key)
        .reduce<string | undefined>((best, key) => !best || key.length < best.length ? key : best, undefined) ?? model.id,
      price: formatPrice(model as GatewayModel),
    })),
  }))];
  PICKER_CATEGORIES.splice(0, PICKER_CATEGORIES.length, ...categories);
  PICKER_MODELS_FLAT.splice(0, PICKER_MODELS_FLAT.length, ...categories.flatMap(c => c.models));
}
updateCatalogView(getModelCatalog());
onModelCatalogChange(updateCatalogView);


// ─── Live hydration against the gateway catalog ────────────────────────────

/**
 * Synthetic ids that are Franklin concepts, not gateway models (`blockrun/auto`
 * is a routing profile resolved client-side). They never appear in the catalog,
 * so they're exempt from the drop-if-absent rule below.
 */
function isSyntheticId(id: string): boolean {
  return id.startsWith('blockrun/');
}

function providerOf(id: string): string {
  return id.split('/', 1)[0] || 'other';
}

function providerRank(provider: string): number {
  const index = PROVIDER_ORDER.indexOf(provider);
  return index >= 0 ? index : PROVIDER_ORDER.length;
}

function providerHeading(provider: string): string {
  return PROVIDER_LABELS[provider] || provider;
}

function modelSuffix(id: string): string {
  return id.includes('/') ? id.slice(id.indexOf('/') + 1) : id;
}

function cleanGatewayLabel(model: GatewayModel): string {
  return (model.name || modelSuffix(model.id))
    .replace(/\s*\((?:free|paid)\)\s*$/i, '')
    .trim();
}

function buildShortcutById(): Map<string, string> {
  const preferred = new Map<string, string>();
  for (const row of PICKER_CATEGORIES.flatMap(category => category.models)) {
    preferred.set(row.id, row.shortcut);
  }
  for (const [shortcut, id] of Object.entries(MODEL_SHORTCUTS)) {
    const existing = preferred.get(id);
    if (!existing || shortcut.length < existing.length) preferred.set(id, shortcut);
  }
  return preferred;
}

/** Render a gateway price object into the picker's display format. */
function formatPrice(m: GatewayModel): string {
  const p = m.pricing as unknown as Record<string, number | undefined>;
  switch (m.billing_mode) {
    case 'free':
      return 'FREE';
    case 'paid':
      return `$${p.input ?? 0}/$${p.output ?? 0}`;
    case 'flat':
      return `$${p.flat ?? 0} flat`;
    default:
      // Non-chat billing modes (per_image/per_second/…) shouldn't reach the
      // picker, but don't invent a number if one does.
      return '—';
  }
}

export interface HydratedPicker {
  categories: ModelCategory[];
  /** Chat models live on the gateway that aren't curated into the picker. */
  moreCount: number;
  /** False when the gateway was unreachable and this is the static fallback. */
  live: boolean;
}

/**
 * The picker list, reconciled against the live gateway catalog.
 *
 * {@link PICKER_CATEGORIES} stays the editorial layer — which models are worth
 * featuring, in what order, under which heading, with which shortcut. The
 * gateway is the source of truth for everything factual: whether a model still
 * exists and its price. Ctrl+A uses {@link getExpandedPickerCategories} when the
 * user explicitly wants the full gateway chat catalog.
 *
 * Reconciliation rules:
 *   - Curated row present in the catalog → keep its label/shortcut/highlight and
 *     refresh its price from the gateway.
 *   - Curated row absent → drop it. This is the self-healing half: an id the
 *     gateway retired (the `claude-haiku-4.5-20251001` case) stops being
 *     offered without waiting on a Franklin release. Its MODEL_SHORTCUTS alias
 *     survives, matching the long-standing "hide the row, keep the shortcut"
 *     pattern.
 *   - Gateway unreachable → serve the static list verbatim (`live: false`).
 *     An offline picker showing a slightly stale list beats an empty one.
 *
 * Note the catalog hides some models that still resolve (grok-3 and the xAI
 * fast family, for instance). Hidden-but-working ids are therefore dropped from
 * the *visible* list while remaining reachable by typing the shortcut — which
 * is the intended behavior, not a bug.
 */
export async function getPickerCategories(): Promise<HydratedPicker> {
  try {
    return reconcilePicker(await getGatewayModels());
  } catch {
    return { categories: PICKER_CATEGORIES, moreCount: 0, live: false };
  }
}

/**
 * Pure reconciliation step behind {@link getPickerCategories} — exported so the
 * rules can be tested against a synthetic catalog without touching the network.
 */
export function reconcilePicker(catalog: GatewayModel[]): HydratedPicker {
  const byId = new Map(catalog.map(m => [m.id, m]));
  const categories: ModelCategory[] = [];
  const curated = new Set<string>();

  for (const cat of PICKER_CATEGORIES) {
    const models: ModelEntry[] = [];
    for (const row of cat.models) {
      curated.add(row.id);
      if (isSyntheticId(row.id)) {
        models.push(row);
        continue;
      }
      const live = byId.get(row.id);
      if (!live) continue; // retired upstream — drop the row, keep the alias
      // Price comes from the gateway (it's factual, it drifts, and it's the
      // user's money). The label stays curated: gateway names are longer than
      // the picker's tuned columns and often carry redundant suffixes.
      models.push({ ...row, price: formatPrice(live) });
    }
    if (models.length > 0) categories.push({ ...cat, models });
  }

  const moreCount = catalog.filter(
    m => m.categories?.includes('chat') && !curated.has(m.id),
  ).length;

  return { categories, moreCount, live: true };
}

export async function getExpandedPickerCategories(): Promise<HydratedPicker> {
  try {
    return reconcileExpandedPicker(await getGatewayModels());
  } catch {
    return { categories: PICKER_CATEGORIES, moreCount: 0, live: false };
  }
}

export function reconcileExpandedPicker(catalog: GatewayModel[]): HydratedPicker {
  const categories: ModelCategory[] = [{ ...PICKER_CATEGORIES[0], models: [...PICKER_CATEGORIES[0].models] }];
  const curatedRows = new Map<string, ModelEntry>();

  for (const cat of PICKER_CATEGORIES) {
    for (const row of cat.models) {
      if (!isSyntheticId(row.id)) curatedRows.set(row.id, row);
    }
  }

  const shortcutById = buildShortcutById();
  const byProviderModels = new Map<string, GatewayModel[]>();
  for (const model of catalog) {
    if (model.available === false || !model.categories?.includes('chat')) continue;
    const provider = providerOf(model.id);
    const rows = byProviderModels.get(provider) ?? [];
    rows.push(model);
    byProviderModels.set(provider, rows);
  }
  const chatModels = [...byProviderModels.values()].flatMap(rows => sortModelsNewestFirst(rows));

  const byProvider = new Map<string, ModelEntry[]>();
  for (const model of chatModels) {
    const provider = providerOf(model.id);
    const curatedRow = curatedRows.get(model.id);
    const row: ModelEntry = curatedRow
      ? { ...curatedRow, price: formatPrice(model) }
      : {
          id: model.id,
          shortcut: shortcutById.get(model.id) || model.id,
          label: cleanGatewayLabel(model),
          price: formatPrice(model),
        };
    const rows = byProvider.get(provider) ?? [];
    rows.push(row);
    byProvider.set(provider, rows);
  }

  for (const [provider, models] of [...byProvider.entries()].sort((a, b) => {
    const rankDelta = providerRank(a[0]) - providerRank(b[0]);
    return rankDelta !== 0 ? rankDelta : a[0].localeCompare(b[0]);
  })) {
    categories.push({ category: providerHeading(provider), models });
  }

  return { categories, moreCount: 0, live: true };
}

/**
 * Show interactive model picker. Returns the selected model ID.
 * Falls back to text input if terminal doesn't support raw mode.
 */
export async function pickModel(currentModel?: string): Promise<string | null> {
  // Same gateway reconciliation the Ink picker gets — falls back to the static
  // curation when the catalog is unreachable.
  const { categories: PICKER_MODELS, moreCount } = await getPickerCategories();

  // Flatten for numbering
  const allModels: ModelEntry[] = [];
  for (const cat of PICKER_MODELS) {
    allModels.push(...cat.models);
  }

  // Display
  console.error('');
  console.error(chalk.bold('  Select a model:\n'));

  let idx = 1;
  for (const cat of PICKER_MODELS) {
    console.error(chalk.dim(`  ── ${cat.category} ──`));
    for (const m of cat.models) {
      const current = m.id === currentModel ? chalk.green(' ←') : '';
      const priceStr = m.price === 'FREE' ? chalk.green(m.price) : chalk.dim(m.price);
      console.error(
        `  ${chalk.cyan(String(idx).padStart(2))}. ${m.label.padEnd(24)} ${chalk.dim(m.shortcut.padEnd(12))} ${priceStr}${current}`
      );
      idx++;
    }
    console.error('');
  }

  if (moreCount > 0) {
    console.error(
      chalk.dim(`  + ${moreCount} more on gateway — run \`franklin models\` to list them.\n`)
    );
  }

  console.error(chalk.dim('  Enter number, shortcut, or full model ID:'));

  // Read input
  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stderr,
    terminal: process.stdin.isTTY ?? false,
  });

  return new Promise<string | null>((resolve) => {
    let answered = false;
    rl.question(chalk.bold('  model> '), (answer) => {
      answered = true;
      rl.close();
      const trimmed = answer.trim();

      if (!trimmed) {
        resolve(null); // Keep current
        return;
      }

      // Try number
      const num = parseInt(trimmed, 10);
      if (!isNaN(num) && num >= 1 && num <= allModels.length) {
        resolve(allModels[num - 1].id);
        return;
      }

      // Try shortcut or full ID
      resolve(resolveModel(trimmed));
    });

    rl.on('close', () => {
      if (!answered) resolve(null);
    });
  });
}
