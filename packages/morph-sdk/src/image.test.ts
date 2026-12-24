// @vitest-environment node
import { describe, expect, it } from "vitest";
import { morphImage } from "./image";

const MEDIA =
  "/_storefront-media/11111111-1111-1111-1111-111111111111?version=assets%2Fone.jpg";
const ASSET = "/api/store/assets/22222222-2222-2222-2222-222222222222";

const candidates = (srcSet: string | undefined) =>
  (srcSet ?? "").split(", ").map((item) => item.split(" "));

describe("morphImage", () => {
  it("offers every width of a published picture, and keeps its version", () => {
    const image = morphImage(MEDIA, {
      sizes: "(min-width: 60rem) 50vw, 100vw",
    });
    expect(candidates(image.srcSet).map(([, width]) => width)).toEqual([
      "320w",
      "640w",
      "960w",
      "1280w",
      "1920w",
      "2560w",
    ]);
    for (const [address, width] of candidates(image.srcSet)) {
      const url = new URL(address!, "https://shop.example");
      expect(url.searchParams.get("version")).toBe("assets/one.jpg");
      expect(`${url.searchParams.get("w")}w`).toBe(width);
    }
    expect(
      new URL(image.src, "https://shop.example").searchParams.get("w"),
    ).toBe("1280");
    expect(image).toMatchObject({
      sizes: "(min-width: 60rem) 50vw, 100vw",
      loading: "lazy",
      decoding: "async",
    });
    expect(image).not.toHaveProperty("fetchPriority");
  });

  it("says how large the picture is, and stops at the width that is all of it", () => {
    const image = morphImage(`${MEDIA}&size=1000x500`);
    expect(image).toMatchObject({ width: 1000, height: 500, sizes: "100vw" });
    const all = candidates(image.srcSet);
    expect(all.map(([, width]) => width)).toEqual([
      "320w",
      "640w",
      "960w",
      "1000w",
    ]);
    expect(all.at(-1)![0]).toContain("w=1280");
    expect(image.srcSet).not.toContain("size=");
    expect(image.src).not.toContain("size=");

    expect(candidates(morphImage(`${MEDIA}&size=200x100`).srcSet)).toHaveLength(
      1,
    );
    expect(morphImage(`${MEDIA}&size=0x5`)).not.toHaveProperty("width");
  });

  it("takes an image field, a product picture and an absolute address", () => {
    expect(morphImage({ src: MEDIA }).srcSet).toBe(morphImage(MEDIA).srcSet);
    const product = morphImage({ url: ASSET, width: 700, height: 900 });
    expect(product).toMatchObject({ width: 700, height: 900 });
    expect(candidates(product.srcSet).map(([, width]) => width)).toEqual([
      "320w",
      "640w",
      "700w",
    ]);
    expect(morphImage(`https://content.example${ASSET}`).src).toBe(
      `https://content.example${ASSET}?w=1280`,
    );
  });

  it("uses the size the author gives for the space, not for the file", () => {
    const image = morphImage(MEDIA, { width: 400, height: 300 });
    expect(image).toMatchObject({ width: 400, height: 300 });
    expect(candidates(image.srcSet)).toHaveLength(6);
  });

  it("loads the first large picture at once", () => {
    const image = morphImage(MEDIA, { priority: true });
    expect(image).toMatchObject({ loading: "eager", fetchPriority: "high" });
    expect(image).not.toHaveProperty("decoding");
  });

  it("leaves every other picture's address alone", () => {
    for (const address of [
      "https://cdn.example/x.png?w=1",
      "/images/local.png",
      "data:image/png;base64,AAAA",
      "https://admin.example/_morph/preview-media/abc?sig=1",
      "https://cdn.example/x?from=/_storefront-media/a",
    ]) {
      expect(morphImage(address), address).toEqual({
        src: address,
        loading: "lazy",
        decoding: "async",
      });
    }
    for (const nothing of [null, undefined, "", {}, { src: null }]) {
      expect(morphImage(nothing)).toMatchObject({ src: "" });
    }
  });
});
