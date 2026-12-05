# Franklin 3.49.39 — GPT Image 2 is the ImageGen default

*December 4, 2026 · 1 patch release*

GPT Image 1's provider shut it down on 2026-10-23. The BlockRun gateways
retire it too: Solana stopped serving it on 2026-11-24, and Base, Arc and the
account rail now answer a request for it with 400 `model_retired`, before any
payment. ImageGen still sent it for every text-to-image call that named no
model, so this release moves the default before those calls start failing.

## One default for both modes

| | Before | Now |
|---|---|---|
| Text-to-image, no model named | `openai/gpt-image-1` ($0.02) | `openai/gpt-image-2` ($0.06) |
| Image-to-image, no model named | `openai/gpt-image-2` | `openai/gpt-image-2` |

Prices are per square image; Base adds its flat $0.001 transaction fee.
GPT Image 2 also takes a mask, so inpainting works with the default.

Franklin draws gpt-image-2 at 1024x1024 whatever size is asked for, because
its other sizes time out at the gateway. That rule is unchanged, but it now
applies to the default: for a wide or tall image, name a model that serves
the size you want.

## Asking for GPT Image 1

A call that names `openai/gpt-image-1` (or bare `gpt-image-1`) is refused
before Franklin pays anything:

> GPT Image 1 was retired by its provider on 2026-10-23 and is no longer
> available. Use openai/gpt-image-2 instead, or choose another image model.

Franklin does not quietly send GPT Image 2 in its place: that would bill for
a model you did not ask for. The refusal runs before the edit checks, so an
edit that names GPT Image 1 hears that the model is retired, not that it
"does not support reference images".

## Where GPT Image 1 is gone from

The edit and mask lists, the size and price tables used for budget checks,
the ImageGen tool description the agent reads, the Desktop aspect-ratio
whitelist, and the README.
