/**
 * Attributes for an `<img>` that lets the browser pick a size.
 *
 * Morph serves a published picture at a few widths (`&w=960`). This writes the
 * `srcset` for them, so a phone is not sent the picture a desktop needs:
 *
 *     <img {...morphImage(hero.image, { sizes: "100vw" })} alt={hero.alt} />
 *
 * A picture Morph does not serve (another site's address, a file of the Theme,
 * the editor's preview) keeps its own address and gets no `srcset`: only the
 * two paths below answer a width.
 *
 * The names are written as React writes them. HTML does not tell `srcSet` from
 * `srcset`, so the same object spreads onto an `<img>` in an Astro file.
 */

/** The widths Morph serves. Any other is refused. */
export const MORPH_IMAGE_WIDTHS = [320, 640, 960, 1280, 1920, 2560] as const;

const RESIZED_PATHS = ["/_storefront-media/", "/api/store/assets/"];

/** The one size a browser that cannot read `srcset` is sent. */
const FALLBACK_WIDTH = 1280;

/**
 * A picture as Morph's reads hand it over: its address, an image field's
 * `{ src, alt }`, or a product's `{ url }`.
 */
export type MorphImageSource =
  | string
  | Readonly<{
      src?: string | null;
      url?: string | null;
      width?: number | null;
      height?: number | null;
    }>
  | null
  | undefined;

export type MorphImageOptions = Readonly<{
  /**
   * How wide the picture is shown, as the `sizes` attribute says it. The whole
   * window when left out, which is safe but larger than a small picture needs.
   */
  sizes?: string;
  /** The first large picture of a page: loaded at once and before others. */
  priority?: boolean;
  /** The picture's own size, where the author knows it and Morph does not. */
  width?: number;
  height?: number;
}>;

export type MorphImageAttributes = Readonly<{
  src: string;
  srcSet?: string;
  sizes?: string;
  width?: number;
  height?: number;
  loading: "lazy" | "eager";
  decoding?: "async";
  fetchPriority?: "high";
}>;

const isSize = (value: unknown): value is number =>
  typeof value === "number" && Number.isInteger(value) && value > 0;

/** The picture's own size, which Morph writes into an address as `size=WxH`. */
function sizeOf(params: URLSearchParams): [number, number] | null {
  const match = /^([1-9]\d{0,5})x([1-9]\d{0,5})$/.exec(
    params.get("size") ?? "",
  );
  return match ? [Number(match[1]), Number(match[2])] : null;
}

export function morphImage(
  image: MorphImageSource,
  options: MorphImageOptions = {},
): MorphImageAttributes {
  const given = typeof image === "string" ? { src: image } : (image ?? {});
  const address = (
    ("src" in given && given.src) ||
    ("url" in given && given.url) ||
    ""
  ).trim();
  const loading: Pick<
    MorphImageAttributes,
    "loading" | "decoding" | "fetchPriority"
  > = options.priority
    ? { loading: "eager", fetchPriority: "high" }
    : { loading: "lazy", decoding: "async" };

  const [path = "", query = ""] = address.split("#")[0]!.split("?");
  const params = new URLSearchParams(query);
  const pathname = path.replace(/^https?:\/\/[^/]+/i, "");
  const resized = RESIZED_PATHS.some((prefix) => pathname.startsWith(prefix));

  const own = resized ? sizeOf(params) : null;
  const fromImage = "width" in given ? given : {};
  const [width, height] =
    [
      [options.width, options.height],
      [fromImage.width, fromImage.height],
      own ?? [],
    ].find(([w, h]) => isSize(w) && isSize(h)) ?? [];
  const size = isSize(width) && isSize(height) ? { width, height } : undefined;

  if (!resized) return { src: address, ...size, ...loading };

  // The width of the file itself. `options` may say how large it is shown
  // instead, so only what Morph recorded counts here.
  const fileWidth =
    own?.[0] ?? (isSize(fromImage.width) ? fromImage.width : null);
  params.delete("size");
  params.delete("w");
  const at = (requested: number) => {
    const next = new URLSearchParams(params);
    next.set("w", String(requested));
    return `${path}?${next}`;
  };
  // Up to the first width that already gives the whole file. A larger one
  // would be the same picture under a width it does not have.
  const enough = MORPH_IMAGE_WIDTHS.findIndex(
    (candidate) => fileWidth !== null && candidate >= fileWidth,
  );
  const widths = MORPH_IMAGE_WIDTHS.slice(
    0,
    enough === -1 ? undefined : enough + 1,
  );
  const fallback =
    widths.find((candidate) => candidate >= FALLBACK_WIDTH) ?? widths.at(-1)!;
  return {
    src: at(fallback),
    srcSet: widths
      .map(
        (candidate) =>
          `${at(candidate)} ${Math.min(candidate, fileWidth ?? candidate)}w`,
      )
      .join(", "),
    sizes: options.sizes ?? "100vw",
    ...size,
    ...loading,
  };
}
