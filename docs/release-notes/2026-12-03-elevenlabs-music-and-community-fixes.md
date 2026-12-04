# Franklin 3.49.38 — ElevenLabs Music v2.5, exact-fit wallet holds, four community fixes

*December 3, 2026 · 1 patch release*

This release adds a fourth music model, priced by the second, and ships four
fixes from outside contributors. Thank you, [@dhyabi2](https://github.com/dhyabi2)
and [@pcbeingused33](https://github.com/pcbeingused33).

## ElevenLabs Music v2.5

`elevenlabs/music-v2.5` is live on blockrun.ai (Base), sol.blockrun.ai and
api.blockrun.ai. Arc does not serve it.

| Model | Price | Length | Generation |
|---|---|---|---|
| `minimax/music-2.5+` (default) | $0.20 per track | ~3 minutes, whatever you ask | 1-3 minutes |
| `google/lyria-3.5` | $0.08 per track | follows `duration_seconds`, roughly | ~15-60 seconds |
| `google/lyria-3-clip` | $0.04 per track | always 30 seconds | ~15 seconds |
| `elevenlabs/music-v2.5` | $0.0025 per second | exactly `duration_seconds` (5-240, default 30) | ~3-7 seconds |

Base adds its flat $0.001 transaction fee to each. ElevenLabs takes no
`lyrics`: describe the song in the prompt. The Desktop music picker offers it
on Base, Solana and the account rail only.

### Booking what is billed

The gateway bills ElevenLabs on the length you ask for. MusicGen now always
sends the length it booked, 30 seconds when none is given, so stats and
content budgets record exactly what was charged. A model this build has no
price for is booked at its live catalog price, and at the dearest track any
known model can cost when there is no catalog row. The retired
`minimax/music-2.5` is booked as 2.5+, which the gateway serves in its place.

## Wallet holds that exactly fit the balance (#271)

Before a paid call, Franklin reserves its price against the wallet balance so
that parallel calls cannot overspend. The headroom check added float dollars,
and float drift refused holds that fit exactly: with $0.30 and three $0.10
holds, the third saw $0.09999999999999998 free and reported "Insufficient".
Headroom is now compared in whole micro-dollars, USDC's own unit. By
[@dhyabi2](https://github.com/dhyabi2).

## Three terminal fixes

By [@pcbeingused33](https://github.com/pcbeingused33):

- **AskUser options stay in the scrollable dialog (#270).** In an 80×24
  terminal, eight wrapped options used to push the heading and the question
  off the top of the screen, where paging could not reach them. The question
  and every option now scroll together above the answer field.
- **`franklin usage` says when the ledger was cut off (#268).** The command
  reads at most 40 pages. When it stops with rows left, it now says the
  totals are partial and suggests a shorter `--days` window; `--json` carries
  `truncated: true`.
- **`franklin logs --follow` works with only the rotated log (#267).** It
  used to print the archive and then exit with ENOENT. It now waits for the
  new log and prints its first line.

## README

The README was checked claim by claim against the code (#276). The Smart
Router section describes how Auto actually picks, the media section names the
current image, video and music models, slash commands and model shortcuts
match the picker, and a new Run it anywhere section covers Desktop, VS Code,
Telegram, Slack and Proxy mode. At the bottom, a contributors section shows
everyone who shipped code or a report that changed it (#275).
