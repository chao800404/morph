// @vitest-environment node
import { describe, expect, it, vi } from "vitest";
import { MORPH_IMAGE_WIDTHS } from "../../../../packages/morph-sdk/src/image";
import {
  IMAGE_VARIANT_WIDTHS,
  readImageVariant,
  requestedImageWidth,
  type ImageVariantSource,
  type ImagesBindingLike,
} from "./storefront-image-variant";

const bytes = (...parts: (string | number[])[]) =>
  Uint8Array.from(
    parts.flatMap((part) =>
      typeof part === "string"
        ? [...part].map((char) => char.charCodeAt(0))
        : part,
    ),
  );
const JPEG = bytes([0xff, 0xd8, 0xff, 0xe0], "original jpeg");
const PNG_HEAD = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const PNG = bytes(
  PNG_HEAD,
  [0, 0, 0, 0],
  "IHDR",
  [0, 0, 0, 0],
  [0, 0, 0, 0],
  "IDAT",
);
const APNG = bytes(
  PNG_HEAD,
  [0, 0, 0, 0],
  "IHDR",
  [0, 0, 0, 0],
  [0, 0, 0, 0],
  "acTL",
  [0, 0, 0, 0],
  [0, 0, 0, 0],
  "IDAT",
);
const WEBP = bytes("RIFF", [0, 0, 0, 0], "WEBPVP8 ");
const ANIMATED_WEBP = bytes(
  "RIFF",
  [0, 0, 0, 0],
  "WEBPVP8X",
  [10, 0, 0, 0],
  [0x02],
);

function source(
  body: Uint8Array,
  contentType: string,
  size = body.byteLength,
): ImageVariantSource {
  return {
    size,
    contentType,
    body: new ReadableStream({
      start(controller) {
        // One byte at a time: a header is not promised in the first chunk.
        for (const byte of body) controller.enqueue(Uint8Array.of(byte));
        controller.close();
      },
    }),
  };
}

function images(outcome: "ok" | Error = "ok") {
  const seen: { transform?: unknown; output?: unknown; input?: Uint8Array } =
    {};
  const binding: ImagesBindingLike = {
    input(stream) {
      const handle = {
        transform(options: unknown) {
          seen.transform = options;
          return handle;
        },
        async output(options: { format: string }) {
          seen.output = options;
          seen.input = new Uint8Array(await new Response(stream).arrayBuffer());
          if (outcome !== "ok") throw outcome;
          return {
            response: () =>
              new Response("small", {
                headers: { "content-type": options.format },
              }),
          };
        },
      };
      return handle as never;
    },
  };
  return { binding, seen };
}

function memoryCache() {
  const stored = new Map<string, Response>();
  return {
    stored,
    cache: {
      match: vi.fn(async (key: string) => stored.get(key)?.clone()),
      put: vi.fn(async (key: string, value: Response) => {
        stored.set(key, value);
      }),
    },
  };
}

const ask = (
  options: Partial<Parameters<typeof readImageVariant>[0]> & {
    load: () => Promise<ImageVariantSource | null>;
  },
) =>
  readImageVariant({
    origin: "https://shop.example",
    accept: "image/avif,image/webp,*/*",
    storageKey: "assets/photo one.jpg",
    width: 960,
    images: images().binding,
    ...options,
  });

const text = (body: BodyInit | null) => new Response(body).text();

describe("requestedImageWidth", () => {
  const read = (query: string) =>
    requestedImageWidth(new URLSearchParams(query));

  it("takes the six widths and nothing else", () => {
    expect(read("version=x")).toBeNull();
    for (const width of IMAGE_VARIANT_WIDTHS)
      expect(read(`w=${width}`)).toBe(width);
    for (const query of [
      "w=",
      "w=961",
      "w=0",
      "w=960.0",
      "w=0960",
      "w=960px",
      "w=-320",
      "w=1e3",
      "w=320&w=640",
    ]) {
      expect(read(query), query).toBe("invalid");
    }
  });

  it("offers a Theme exactly the widths it takes", () => {
    expect([...MORPH_IMAGE_WIDTHS]).toEqual([...IMAGE_VARIANT_WIDTHS]);
  });
});

describe("readImageVariant", () => {
  it("resizes to the width without enlarging, as WebP where the browser takes it", async () => {
    const { binding, seen } = images();
    const result = await ask({
      images: binding,
      load: async () => source(JPEG, "image/jpeg"),
    });
    expect(result).toMatchObject({
      status: "variant",
      contentType: "image/webp",
      format: "webp",
    });
    if (result.status !== "variant") throw new Error("not a variant");
    expect(await text(result.body)).toBe("small");
    expect(seen.transform).toEqual({ width: 960, fit: "scale-down" });
    expect(seen.output).toMatchObject({ format: "image/webp" });
    // What was read to look at the header is still part of the picture.
    expect(seen.input).toEqual(JPEG);
  });

  it("keeps the picture's own format for a browser that does not take WebP", async () => {
    for (const [body, type] of [
      [JPEG, "image/jpeg"],
      [PNG, "image/png"],
      [WEBP, "image/webp"],
    ] as const) {
      const { binding, seen } = images();
      const result = await ask({
        accept: "image/*,*/*",
        images: binding,
        load: async () => source(body, type),
      });
      expect(result, type).toMatchObject({
        status: "variant",
        contentType: type,
        format: "source",
      });
      expect(seen.output, type).toMatchObject({ format: type });
    }
    const refused = await ask({
      accept: "image/webp;q=0, */*",
      load: async () => source(JPEG, "image/jpeg"),
    });
    expect(refused).toMatchObject({ format: "source" });
  });

  it("sends the original of what it does not resize", async () => {
    const cases: [string, ImageVariantSource][] = [
      ["svg", source(bytes("<svg/>"), "image/svg+xml")],
      ["gif", source(bytes("GIF89a"), "image/gif")],
      ["avif", source(bytes("avif"), "image/avif")],
      ["video", source(bytes("mp4"), "video/mp4")],
      ["no type", source(bytes("?"), "")],
      ["over 20 MB", source(JPEG, "image/jpeg", 20_000_001)],
      ["animated png", source(APNG, "image/png")],
      ["animated webp", source(ANIMATED_WEBP, "image/webp")],
    ];
    for (const [name, picture] of cases) {
      const { binding, seen } = images();
      const { cache } = memoryCache();
      const result = await ask({
        images: binding,
        cache,
        load: async () => picture,
      });
      expect(result, name).toMatchObject({
        status: "original",
        reason: "not-resized",
      });
      expect(seen.input, name).toBeUndefined();
      expect(cache.put, name).not.toHaveBeenCalled();
    }
  });

  it("sends the whole original after looking at its header", async () => {
    const result = await ask({ load: async () => source(APNG, "image/png") });
    if (result.status !== "original") throw new Error("resized");
    expect(
      new Uint8Array(await new Response(result.source.body).arrayBuffer()),
    ).toEqual(APNG);
  });

  it("sends the original where the Worker has no Images binding", async () => {
    expect(
      await ask({
        images: undefined,
        load: async () => source(JPEG, "image/jpeg"),
      }),
    ).toMatchObject({ status: "original", reason: "not-resized" });
  });

  it("reads the original again when the resize fails, and stores nothing", async () => {
    const { cache } = memoryCache();
    const load = vi.fn(async () => source(JPEG, "image/jpeg"));
    const result = await ask({
      images: images(new Error("9422")).binding,
      cache,
      load,
    });
    if (result.status !== "original") throw new Error("not the original");
    expect(result.reason).toBe("failed");
    expect(
      new Uint8Array(await new Response(result.source.body).arrayBuffer()),
    ).toEqual(JPEG);
    expect(load).toHaveBeenCalledTimes(2);
    expect(cache.put).not.toHaveBeenCalled();
  });

  it("answers a second request from the cache, by version, width and format", async () => {
    const { cache, stored } = memoryCache();
    const load = vi.fn(async () => source(JPEG, "image/jpeg"));
    await ask({ cache, load });
    const again = await ask({ cache, load });
    expect(load).toHaveBeenCalledTimes(1);
    expect(again).toMatchObject({
      status: "variant",
      contentType: "image/webp",
      format: "webp",
    });

    await ask({ cache, load, width: 320 });
    await ask({ cache, load, accept: "*/*" });
    await ask({ cache, load, storageKey: "assets/photo two.jpg" });
    expect(load).toHaveBeenCalledTimes(4);
    expect(stored.size).toBe(4);
  });

  it("still answers when the cache does not work", async () => {
    const cache = {
      match: async () => Promise.reject(new Error("no cache")),
      put: async () => Promise.reject(new Error("no cache")),
    };
    expect(
      await ask({ cache, load: async () => source(JPEG, "image/jpeg") }),
    ).toMatchObject({ status: "variant" });
  });

  it("says a picture that is not there is missing", async () => {
    expect(await ask({ load: async () => null })).toEqual({
      status: "missing",
    });
  });
});
