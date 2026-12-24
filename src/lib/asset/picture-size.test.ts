// @vitest-environment node
import sharp from "sharp";
import { describe, expect, it } from "vitest";
import { PICTURE_HEADER_BYTES, pictureSize } from "./picture-size";

const picture = () =>
  sharp({
    create: { width: 60, height: 40, channels: 3, background: "#884422" },
  });

describe("pictureSize", () => {
  it("reads the formats the library shows", async () => {
    for (const format of ["jpeg", "png", "webp", "gif"] as const) {
      const file = await picture().toFormat(format).toBuffer();
      expect(pictureSize(file), format).toEqual({ width: 60, height: 40 });
    }
  });

  it("gives an upright photo its upright size", async () => {
    for (const [orientation, size] of [
      [1, { width: 60, height: 40 }],
      [3, { width: 60, height: 40 }],
      [6, { width: 40, height: 60 }],
      [8, { width: 40, height: 60 }],
    ] as const) {
      const file = await picture()
        .withMetadata({ orientation })
        .jpeg()
        .toBuffer();
      expect(pictureSize(file), String(orientation)).toEqual(size);
    }
  });

  it("needs only the start of a large photo", async () => {
    const file = await sharp({
      create: {
        width: 2400,
        height: 1600,
        channels: 3,
        background: "#888",
        noise: { type: "gaussian", mean: 128, sigma: 30 },
      },
    })
      .jpeg({ quality: 95 })
      .toBuffer();
    expect(file.byteLength).toBeGreaterThan(PICTURE_HEADER_BYTES);
    expect(pictureSize(file.subarray(0, PICTURE_HEADER_BYTES))).toEqual({
      width: 2400,
      height: 1600,
    });
  });

  it("says nothing about a file that does not say its size", () => {
    for (const text of ["", "not a picture", "<svg width='5' height='5'/>"]) {
      expect(pictureSize(new TextEncoder().encode(text)), text).toBeNull();
    }
    expect(pictureSize(Uint8Array.of(0xff, 0xd8, 0xff, 0xe0))).toBeNull();
  });
});
