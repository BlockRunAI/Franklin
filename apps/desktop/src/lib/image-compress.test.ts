import { afterEach, describe, expect, it, vi } from "vitest";
import { prepareImageForUpload } from "./image-compress";

function setupBrowserMocks(opts: {
  naturalWidth: number;
  naturalHeight: number;
  dataUrl?: string;
  jpegDataUrl?: string;
}) {
  const ops: Array<{ op: string; fillStyle?: string; args: unknown[] }> = [];
  const ctx = {
    fillStyle: "#000000",
    fillRect: vi.fn((...args: unknown[]) => {
      ops.push({ op: "fillRect", fillStyle: ctx.fillStyle, args });
    }),
    drawImage: vi.fn((...args: unknown[]) => {
      ops.push({ op: "drawImage", args });
    }),
  };

  const toDataURL = vi.fn(() => opts.jpegDataUrl ?? "data:image/jpeg;base64,/9j/4AAQ");
  const getContext = vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(ctx as unknown as CanvasRenderingContext2D);
  const toDataURLSpy = vi.spyOn(HTMLCanvasElement.prototype, "toDataURL").mockImplementation(toDataURL);

  class MockFileReader {
    result: string | null = null;
    onload: (() => void) | null = null;
    onerror: (() => void) | null = null;
    readAsDataURL() {
      this.result = opts.dataUrl ?? "data:image/png;base64,iVBORw0KGgo=";
      queueMicrotask(() => this.onload?.());
    }
  }

  class MockImage {
    naturalWidth = opts.naturalWidth;
    naturalHeight = opts.naturalHeight;
    onload: (() => void) | null = null;
    onerror: (() => void) | null = null;
    set src(_value: string) {
      queueMicrotask(() => this.onload?.());
    }
  }

  vi.stubGlobal("FileReader", MockFileReader);
  vi.stubGlobal("Image", MockImage);

  return { ops, ctx, getContext, toDataURLSpy };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("prepareImageForUpload", () => {
  it("fills canvas with white before drawing when resizing a transparent PNG to JPEG", async () => {
    const { ops, toDataURLSpy } = setupBrowserMocks({
      naturalWidth: 2000,
      naturalHeight: 1000,
    });

    const file = new File([new Uint8Array(100)], "diagram.png", { type: "image/png" });
    const out = await prepareImageForUpload(file);

    expect(out).toBe("data:image/jpeg;base64,/9j/4AAQ");
    expect(toDataURLSpy).toHaveBeenCalledWith("image/jpeg", 0.85);
    expect(ops).toHaveLength(2);
    expect(ops[0]).toEqual({
      op: "fillRect",
      fillStyle: "#ffffff",
      args: [0, 0, 1536, 768],
    });
    expect(ops[1]?.op).toBe("drawImage");
    expect(ops[1]?.args.slice(1)).toEqual([0, 0, 1536, 768]);
  });

  it("fills canvas with white before drawing when recompressing an image over 1 MB", async () => {
    const { ops } = setupBrowserMocks({
      naturalWidth: 800,
      naturalHeight: 600,
    });

    const file = new File([new Uint8Array(1_100_000)], "logo.png", { type: "image/png" });
    await prepareImageForUpload(file);

    expect(ops).toHaveLength(2);
    expect(ops[0]).toEqual({
      op: "fillRect",
      fillStyle: "#ffffff",
      args: [0, 0, 800, 600],
    });
    expect(ops[1]?.op).toBe("drawImage");
    expect(ops[1]?.args.slice(1)).toEqual([0, 0, 800, 600]);
  });

  it("returns small images unchanged without canvas re-encoding", async () => {
    const { ops, getContext } = setupBrowserMocks({
      naturalWidth: 400,
      naturalHeight: 300,
      dataUrl: "data:image/png;base64,SMALL",
    });

    const file = new File([new Uint8Array(1024)], "icon.png", { type: "image/png" });
    const out = await prepareImageForUpload(file);

    expect(out).toBe("data:image/png;base64,SMALL");
    expect(getContext).not.toHaveBeenCalled();
    expect(ops).toHaveLength(0);
  });
});
