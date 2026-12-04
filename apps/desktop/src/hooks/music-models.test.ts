import { describe, expect, it } from "vitest";
import { MUSIC_MODELS, musicModelsFor } from "./use-franklin-chat";

const ids = (w: Parameters<typeof musicModelsFor>[0]) => musicModelsFor(w).map((m) => m.id);
const ALL = ["minimax/music-2.5+", "google/lyria-3.5", "google/lyria-3-clip"];

describe("musicModelsFor", () => {
  it("offers MiniMax and both Lyria models on Base and Solana", () => {
    expect(MUSIC_MODELS.map((m) => m.id)).toEqual(ALL);
    expect(ids({ chain: "base", payMode: "wallet" })).toEqual(ALL);
    expect(ids({ chain: "solana" })).toEqual(ALL);
  });

  it("hides Lyria on an Arc wallet, which answers 400 'Unknown audio model'", () => {
    expect(ids({ chain: "arc", payMode: "wallet" })).toEqual(["minimax/music-2.5+"]);
    expect(ids({ chain: "arc" })).toEqual(["minimax/music-2.5+"]);
  });

  it("keeps Lyria on the account rail whatever the chain: api.blockrun.ai serves it", () => {
    expect(ids({ chain: "arc", payMode: "api-key" })).toEqual(ALL);
  });

  it("offers everything before the wallet has loaded", () => {
    expect(ids(null)).toEqual(ALL);
  });
});
