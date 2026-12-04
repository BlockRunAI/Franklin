# Franklin 3.49.37 — Google Lyria music models

*December 3, 2026 · 1 patch release*

The BlockRun gateways started serving two Google Lyria music models on
2026-12-03, next to MiniMax Music 2.5+. Franklin now offers them in both
places where it makes music: the Desktop music picker and the agent's
MusicGen tool. The endpoint (`/v1/audio/generations`) and the request shape
did not change.

## Three models, three prices

| Model | Per track | Length | Generation |
|---|---|---|---|
| `minimax/music-2.5+` (default) | $0.20 | ~3 minutes, whatever you ask | 1-3 minutes |
| `google/lyria-3.5` | $0.08 | follows `duration_seconds`, roughly | ~15-60 seconds |
| `google/lyria-3-clip` | $0.04 | always 30 seconds | ~15 seconds |

Base adds its flat $0.001 transaction fee to each. A prompt that the model's
content policy refuses comes back as a 400 and is not charged.

## Booking the right price

MusicGen's cold-catalog fallback was a single number, MiniMax's retired
$0.1575, applied to whatever model the agent named. A $0.081 Lyria song
would have been booked at $0.1575 in stats and content budgets, and a
MiniMax track was booked short of its current $0.20. The fallback is now
per model, and an id Franklin does not know falls back to the dearest row,
so spending is never undercounted.

## `duration_seconds`

Only Lyria 3.5 uses it. It is now declared as an integer from 5 to 240, the
gateway's own range, and Franklin refuses anything else before paying. It
used to be dropped whenever it was falsy.

## Arc

arc.blockrun.ai does not serve Lyria yet and answers 400. The Desktop picker
reads the wallet's chain and hides both Lyria entries on Arc; a Lyria pick
made on another chain falls back to MiniMax there. Paying with an account
API key keeps them, because api.blockrun.ai serves Lyria on every chain.
