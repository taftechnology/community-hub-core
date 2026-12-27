import { afterEach, describe, expect, it, vi } from "vitest";

import { shrinkPicture, PICTURE_TOO_LARGE, PICTURE_UNREADABLE } from "./picture-shrink";

const MB = 1024 * 1024;

const source = (type = "image/png", size = 10) => {
  const file = new File(["x"], "synthetic.png", { type });
  Object.defineProperty(file, "size", { value: size });
  return file;
};

/** A browser that decodes a picture of this size and writes a JPEG of `bytes(quality, width)`. */
function browser(
  width: number,
  height: number,
  bytes: (quality: number, width: number) => number = () => 100,
) {
  const close = vi.fn();
  const decode = vi.fn(() => Promise.resolve({ width, height, close }));
  vi.stubGlobal("createImageBitmap", decode);
  const drawn: number[][] = [];
  const context = {
    fillStyle: "",
    fillRect: vi.fn(),
    drawImage: vi.fn((_image: unknown, x: number, y: number, w: number, h: number) => {
      drawn.push([x, y, w, h]);
    }),
  };
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(context as never);
  const types: string[] = [];
  vi.spyOn(HTMLCanvasElement.prototype, "toBlob").mockImplementation(function (
    this: HTMLCanvasElement,
    done,
    type,
    quality,
  ) {
    types.push(type ?? "");
    const blob = new Blob(["x"], { type: type ?? "" });
    Object.defineProperty(blob, "size", { value: bytes(quality as number, this.width) });
    done(blob);
  });
  return { decode, drawn, types, close, context };
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("shrinkPicture", () => {
  it("redraws to a JPEG of at most 2,000 pixels on the longer side", async () => {
    const { decode, drawn, types, close, context } = browser(6000, 4000);
    const result = await shrinkPicture(source());
    expect(result).toMatchObject({ kind: "ok" });
    expect(result.kind === "ok" && [result.file.type, result.file.name]).toEqual([
      "image/jpeg",
      "picture.jpg",
    ]);
    // The photo's own turn is applied while decoding: the redraw drops the tag that records it.
    expect(decode).toHaveBeenCalledWith(expect.anything(), { imageOrientation: "from-image" });
    expect(drawn).toEqual([[0, 0, 2000, 1333]]);
    expect(context.fillStyle).toBe("#ffffff");
    expect(types).toEqual(["image/jpeg"]);
    expect(close).toHaveBeenCalled();
  });

  it("does not enlarge a small picture", async () => {
    const { drawn } = browser(300, 500);
    await shrinkPicture(source("image/webp"));
    expect(drawn).toEqual([[0, 0, 300, 500]]);
  });

  it("lowers the quality, then the size, until the file is 2 MB or less", async () => {
    const { drawn } = browser(2000, 1000, (quality, width) =>
      width < 2000 && quality < 0.8 ? 2 * MB : 2 * MB + 1,
    );
    const result = await shrinkPicture(source("image/jpeg"));
    expect(result.kind).toBe("ok");
    expect(drawn.length).toBeGreaterThan(1);
    expect(drawn.at(-1)![2]).toBeLessThan(2000);
  });

  it("refuses another type and a file over 25 MB without decoding it", async () => {
    const { decode } = browser(10, 10);
    for (const type of ["image/svg+xml", "image/gif", ""]) {
      expect(await shrinkPicture(source(type))).toEqual({
        kind: "refused",
        message: PICTURE_UNREADABLE,
      });
    }
    expect(await shrinkPicture(source("image/png", 25 * MB + 1))).toEqual({
      kind: "refused",
      message: PICTURE_TOO_LARGE,
    });
    expect(decode).not.toHaveBeenCalled();
    expect((await shrinkPicture(source("image/png", 25 * MB))).kind).toBe("ok");
  });

  it("says a picture the browser cannot decode can't be opened", async () => {
    browser(10, 10);
    vi.stubGlobal("createImageBitmap", () => Promise.reject(new Error("broken")));
    expect(await shrinkPicture(source())).toEqual({
      kind: "refused",
      message: PICTURE_UNREADABLE,
    });
  });
});
