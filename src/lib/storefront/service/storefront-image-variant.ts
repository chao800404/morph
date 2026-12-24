/**
 * A published picture at one of a few widths.
 *
 * The two routes that serve pictures to visitors (`/_storefront-media/…` and
 * `/api/store/assets/…`) first decide whether the visitor may have the
 * picture, as they did before, and only then ask here for the size. So this
 * module never answers "may I", and nothing in its cache is reachable without
 * that decision.
 *
 * Every failure ends in the original: a picture that cannot be made smaller
 * is a slow picture, not a broken one.
 */

/**
 * The only widths served, 2560 for a full-width picture on a dense laptop
 * screen. A closed list, because every new (picture, width) pair is a billed
 * transformation and the address is anyone's to write.
 *
 * The same list as the SDK's `MORPH_IMAGE_WIDTHS`; a test holds them together.
 */
export const IMAGE_VARIANT_WIDTHS = [320, 640, 960, 1280, 1920, 2560] as const;

/** The largest picture the Images binding takes. */
const MAX_SOURCE_BYTES = 20_000_000;

/**
 * What is resized. A GIF is taken to be animated; SVG has no size; AVIF input
 * needs an Enterprise plan.
 */
const RESIZED_TYPES = ["image/jpeg", "image/png", "image/webp"] as const;
type ResizedType = (typeof RESIZED_TYPES)[number];

/** Enough of a file to reach the marks that say it is animated. */
const HEADER_BYTES = 64 * 1024;

/** How long a made size is kept: its key names bytes that never change. */
const VARIANT_CACHE_SECONDS = 30 * 24 * 60 * 60;

/** The width a request asks for, null when it asks for none. */
export function requestedImageWidth(
  params: URLSearchParams,
): number | null | "invalid" {
  const values = params.getAll("w");
  if (values.length === 0) return null;
  if (values.length > 1) return "invalid";
  return (
    IMAGE_VARIANT_WIDTHS.find((width) => String(width) === values[0]) ??
    "invalid"
  );
}

export type ImageVariantSource = Readonly<{
  size: number;
  contentType: string;
  body: ReadableStream<Uint8Array>;
}>;

/** The part of Cloudflare's Images binding used here. */
export type ImagesBindingLike = Readonly<{
  input(stream: ReadableStream<Uint8Array>): ImageTransformerLike;
}>;
type ImageTransformerLike = Readonly<{
  transform(options: {
    width: number;
    fit: "scale-down";
  }): ImageTransformerLike;
  output(options: {
    format: ResizedType;
    quality?: number;
  }): Promise<{ response(): Response }>;
}>;

export type ImageVariantCache = Readonly<{
  match(key: string): Promise<Response | undefined>;
  put(key: string, value: Response): Promise<void>;
}>;

export type ImageVariant =
  | {
      status: "variant";
      body: ArrayBuffer;
      contentType: string;
      format: "webp" | "source";
    }
  | {
      status: "original";
      /** `failed` may work next time, so it is not to be kept for long. */
      reason: "not-resized" | "failed";
      source: ImageVariantSource;
    }
  | { status: "missing" };

/** Whether an `Accept` header takes WebP by name; a wildcard does not say so. */
function acceptsWebp(accept: string | null): boolean {
  return (accept ?? "").split(",").some((item) => {
    const [type, ...params] = item.toLowerCase().split(";");
    return (
      type?.trim() === "image/webp" &&
      !params.some((param) => /^\s*q\s*=\s*0(?:\.0*)?\s*$/.test(param))
    );
  });
}

const variantFormat = (accept: string | null): "webp" | "source" =>
  acceptsWebp(accept) ? "webp" : "source";

/** Reads up to `limit` bytes and gives back the stream as it was. */
async function peek(
  stream: ReadableStream<Uint8Array>,
  limit: number,
): Promise<{ head: Uint8Array; stream: ReadableStream<Uint8Array> }> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  while (length < limit) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    length += value.byteLength;
  }
  const head = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    head.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return {
    head,
    stream: new ReadableStream<Uint8Array>({
      start(controller) {
        if (length > 0) controller.enqueue(head);
      },
      async pull(controller) {
        const { done, value } = await reader.read();
        if (done) controller.close();
        else controller.enqueue(value);
      },
      cancel: (reason) => reader.cancel(reason),
    }),
  };
}

const ascii = (bytes: Uint8Array, start: number, length: number) =>
  String.fromCharCode(...bytes.subarray(start, start + length));

/** Whether the file moves: resizing one frame of it would lose the rest. */
function isAnimated(head: Uint8Array): boolean {
  // WebP: the extended header's animation bit.
  if (ascii(head, 0, 4) === "RIFF" && ascii(head, 8, 4) === "WEBP") {
    return ascii(head, 12, 4) === "VP8X" && ((head[20] ?? 0) & 0x02) !== 0;
  }
  // PNG: an `acTL` chunk, which comes before the first `IDAT`.
  if (ascii(head, 1, 3) === "PNG") {
    const view = new DataView(head.buffer, head.byteOffset, head.byteLength);
    for (let at = 8; at + 8 <= head.byteLength;) {
      const type = ascii(head, at + 4, 4);
      if (type === "acTL") return true;
      if (type === "IDAT") return false;
      at += 12 + view.getUint32(at);
    }
  }
  return false;
}

export async function readImageVariant(input: {
  /** The origin the picture is asked on; a cache key must be a URL. */
  origin: string;
  accept: string | null;
  /** The stored object, which is never written again under the same key. */
  storageKey: string;
  width: number;
  images: ImagesBindingLike | null | undefined;
  cache?: ImageVariantCache | null;
  /** Lets the cache write outlive the answer. */
  waitUntil?: (work: Promise<unknown>) => void;
  /** Called again when the resize fails: its first body is spent by then. */
  load: () => Promise<ImageVariantSource | null>;
}): Promise<ImageVariant> {
  const format = variantFormat(input.accept);
  const cacheKey = `${input.origin}/_storefront-media-variant/${encodeURIComponent(input.storageKey)}?w=${input.width}&format=${format}`;

  const cached = await input.cache?.match(cacheKey).catch(() => undefined);
  if (cached) {
    return {
      status: "variant",
      body: await cached.arrayBuffer(),
      contentType: cached.headers.get("content-type") ?? "image/webp",
      format,
    };
  }

  const source = await input.load();
  if (!source) return { status: "missing" };

  const type = source.contentType.split(";")[0]!.trim().toLowerCase();
  const resizable = RESIZED_TYPES.find((candidate) => candidate === type);
  if (!input.images || !resizable || source.size > MAX_SOURCE_BYTES) {
    return { status: "original", reason: "not-resized", source };
  }

  const { head, stream } = await peek(source.body, HEADER_BYTES);
  if (isAnimated(head)) {
    return {
      status: "original",
      reason: "not-resized",
      source: { ...source, body: stream },
    };
  }

  try {
    const contentType = format === "webp" ? "image/webp" : resizable;
    const result = await input.images
      .input(stream)
      .transform({ width: input.width, fit: "scale-down" })
      .output({ format: contentType, quality: 82 });
    const response = result.response();
    if (!response.ok) throw new Error(`Images answered ${response.status}`);
    // Whole before anything is answered: a resize that breaks half way must
    // still be able to end in the original.
    const body = await response.arrayBuffer();
    if (input.cache) {
      const stored = input.cache
        .put(
          cacheKey,
          new Response(body, {
            headers: {
              "Content-Type": contentType,
              "Cache-Control": `public, max-age=${VARIANT_CACHE_SECONDS}`,
            },
          }),
        )
        .catch(() => undefined);
      if (input.waitUntil) input.waitUntil(stored);
      else await stored;
    }
    return { status: "variant", body, contentType, format };
  } catch (error) {
    // Fixed fields and the platform's own message; never the picture's owner.
    console.warn("[storefront-image] resize failed", {
      width: input.width,
      message: error instanceof Error ? error.message : String(error),
    });
    const original = await input.load();
    return original
      ? { status: "original", reason: "failed", source: original }
      : { status: "missing" };
  }
}

/** The parts of an R2 object a picture is served from. */
export type StoredPicture = Readonly<{
  size?: number;
  httpMetadata?: { contentType?: string };
  body: ReadableStream<Uint8Array>;
}>;

/** What a resize needs from the Worker it runs in. */
export type ImageVariantRuntime = Readonly<{
  images?: ImagesBindingLike | null;
  cache?: ImageVariantCache | null;
  waitUntil?: (work: Promise<unknown>) => void;
}>;

/**
 * The running Worker's own: its Images binding, where the deployment has one,
 * and Cloudflare's cache, which a local process may not have.
 */
export function imageVariantRuntime(
  env: unknown,
  waitUntil: (work: Promise<unknown>) => void,
): ImageVariantRuntime {
  const { IMAGES } = (env ?? {}) as { IMAGES?: ImagesBindingLike };
  const { caches } = globalThis as {
    caches?: { default?: ImageVariantCache };
  };
  return { images: IMAGES, cache: caches?.default, waitUntil };
}

/** A failed resize is asked again soon, instead of leaving the large file. */
const FAILED_CACHE_CONTROL = "public, max-age=60";

/**
 * Answers a picture request that names a width.
 *
 * The caller has already decided that the visitor may have `storageKey`. It
 * also says how the original is answered (`original`), so that a picture sent
 * whole carries the same headers it has without a width.
 */
export async function serveImageWidth<Picture extends StoredPicture>(
  input: ImageVariantRuntime & {
    request: Request;
    width: number;
    storageKey: string;
    /** Names the bytes; the width and format are added to it. */
    entity: string;
    cacheControl: string;
    load: () => Promise<Picture | null>;
    original: (picture: Picture, body: ReadableStream<Uint8Array>) => Response;
    missing: () => Response;
  },
): Promise<Response> {
  const { request, width } = input;
  const entityTag = (format: string) => `"${input.entity}:w${width}:${format}"`;
  const held = request.headers.get("if-none-match");
  let picture: Picture | null = null;

  const accept = request.headers.get("accept");
  // The tag names the version, the width and the format, so a copy that
  // carries it needs nothing read to be called current.
  const expected = entityTag(variantFormat(accept));
  const variantHeaders = (contentType: string | null, etag: string) => {
    const headers = new Headers({
      "Cache-Control": input.cacheControl,
      ETag: etag,
      Vary: "Accept",
      "X-Content-Type-Options": "nosniff",
    });
    if (contentType) headers.set("Content-Type", contentType);
    return headers;
  };
  if (held === expected) {
    return new Response(null, {
      status: 304,
      headers: variantHeaders(null, expected),
    });
  }

  const result = await readImageVariant({
    origin: new URL(request.url).origin,
    accept,
    storageKey: input.storageKey,
    width,
    images: input.images,
    cache: input.cache,
    waitUntil: input.waitUntil,
    load: async () => {
      picture = await input.load();
      return (
        picture && {
          // A size not known is not known to be small enough.
          size: picture.size ?? Infinity,
          contentType: picture.httpMetadata?.contentType ?? "",
          body: picture.body,
        }
      );
    },
  });
  if (result.status === "missing" || (result.status === "original" && !picture))
    return input.missing();
  if (result.status === "variant") {
    const headers = variantHeaders(result.contentType, expected);
    headers.set("Content-Length", String(result.body.byteLength));
    return new Response(request.method === "HEAD" ? null : result.body, {
      headers,
    });
  }
  const response = input.original(picture!, result.source.body);
  const headers = new Headers(response.headers);
  headers.append("Vary", "Accept");
  if (result.reason === "failed") {
    headers.set("Cache-Control", FAILED_CACHE_CONTROL);
    headers.delete("ETag");
  }
  return new Response(response.body, { status: response.status, headers });
}
