import { describe, expect, it } from "vitest";
import { MUSIC_MODELS, musicModelsFor } from "./use-franklin-chat";

const ids = (w: Parameters<typeof musicModelsFor>[0]) => musicModelsFor(w).map((m) => m.id);
const ALL = ["minimax/music-2.5+", "google/lyria-3.5", "google/lyria-3-clip", "elevenlabs/music-v2.5"];

describe("musicModelsFor", () => {
  it("offers MiniMax, both Lyria models and ElevenLabs on Base and Solana", () => {
    expect(MUSIC_MODELS.map((m) => m.id)).toEqual(ALL);
    expect(ids({ chain: "base", payMode: "wallet" })).toEqual(ALL);
    expect(ids({ chain: "solana" })).toEqual(ALL);
  });

  it("hides Lyria and ElevenLabs on an Arc wallet, which answers 400 'Unknown audio model'", () => {
    expect(ids({ chain: "arc", payMode: "wallet" })).toEqual(["minimax/music-2.5+"]);
    expect(ids({ chain: "arc" })).toEqual(["minimax/music-2.5+"]);
  });

  it("offers ElevenLabs only on Base, Solana and the account rail", () => {
    const has = (w: Parameters<typeof musicModelsFor>[0]) => ids(w).includes("elevenlabs/music-v2.5");
    expect(has({ chain: "base", payMode: "wallet" })).toBe(true);
    expect(has({ chain: "solana", payMode: "wallet" })).toBe(true);
    expect(has({ chain: "arc", payMode: "api-key" })).toBe(true);
    expect(has({ chain: "arc", payMode: "wallet" })).toBe(false);
    // A chain this build does not know (a newer CLI) is not assumed to serve it.
    expect(has({ chain: "nano" as never, payMode: "wallet" })).toBe(false);
    expect(ids({ chain: "nano" as never, payMode: "wallet" })).toEqual(["minimax/music-2.5+", "google/lyria-3.5", "google/lyria-3-clip"]);
  });

  it("keeps Lyria on the account rail whatever the chain: api.blockrun.ai serves it", () => {
    expect(ids({ chain: "arc", payMode: "api-key" })).toEqual(ALL);
  });

  it("offers everything before the wallet has loaded", () => {
    expect(ids(null)).toEqual(ALL);
  });
});
