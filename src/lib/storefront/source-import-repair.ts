import { checkThemePublicBytes } from "./theme-public-bytes";
import { readImageDimensions } from "./theme-image-dimensions";
import {
  THEME_PUBLIC_LIMITS,
  THEME_SOURCE_IMAGE_LIMITS,
  themePublicBytesMatch,
  isThemePublicSvgPath,
} from "./theme-public-files";

export type SafeImportFix = {
  label: string;
  apply: () => Promise<Uint8Array>;
};

// Only the literal declarations from known SVG exporters, before the root.
// Never parse an external subset or render an SVG to sanitize it.
const declarations = new Set([
  "<!DOCTYPE svg>",
  '<!DOCTYPE svg PUBLIC "-//W3C//DTD SVG 1.0//EN" "http://www.w3.org/TR/2001/REC-SVG-20010904/DTD/svg10.dtd">',
  '<!DOCTYPE svg PUBLIC "-//W3C//DTD SVG 1.1//EN" "http://www.w3.org/Graphics/SVG/1.1/DTD/svg11.dtd">',
]);

function withoutDeclaration(bytes: Uint8Array) {
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
      bytes,
    );
  } catch {
    return;
  }
  const start = text.indexOf("<!DOCTYPE");
  if (start < 0 || start > 4096) return;
  const end = text.indexOf(">", start) + 1;
  if (!declarations.has(text.slice(start, end))) return;
  const prefix = text.slice(0, start);
  if (
    !/^\uFEFF?(?:<\?xml\s[^<>?]*\?>)?\s*(?:<!--(?:[^-]|-(?!-))*-->\s*)*$/.test(
      prefix,
    )
  )
    return;
  return new TextEncoder().encode(prefix + text.slice(end));
}

export function safeImportFix(
  path: string,
  bytes: Uint8Array,
): SafeImportFix | undefined {
  if (
    isThemePublicSvgPath(path) &&
    bytes.length <= THEME_PUBLIC_LIMITS.maxSvgBytes
  ) {
    const cleaned = withoutDeclaration(bytes);
    if (cleaned && checkThemePublicBytes(path, cleaned).ok)
      return {
        label: "Remove the standard SVG DOCTYPE",
        apply: async () => cleaned,
      };
  }
  if (!/\.png$/i.test(path) || !themePublicBytesMatch("image.jpg", bytes))
    return;
  const dims = readImageDimensions("jpg", bytes);
  if (!dims || !fits(dims)) return;
  return {
    label: "Convert JPEG to PNG and keep the path",
    apply: () => convert(bytes),
  };
}

function fits({ width, height }: { width: number; height: number }) {
  const { maxDimension, maxPixels } = THEME_SOURCE_IMAGE_LIMITS;
  return (
    width <= maxDimension &&
    height <= maxDimension &&
    width * height <= maxPixels
  );
}

async function convert(bytes: Uint8Array) {
  const image = await createImageBitmap(
    new Blob([new Uint8Array(bytes)], { type: "image/jpeg" }),
  );
  const canvas = document.createElement("canvas");
  try {
    if (!fits(image)) throw Error("Image too large");
    canvas.width = image.width;
    canvas.height = image.height;
    const context = canvas.getContext("2d");
    if (!context) throw Error("Canvas unavailable");
    context.drawImage(image, 0, 0);
    const png = await new Promise<Blob>((resolve, reject) =>
      canvas.toBlob(
        (value) =>
          value ? resolve(value) : reject(Error("PNG encoding failed")),
        "image/png",
      ),
    );
    if (png.size > THEME_PUBLIC_LIMITS.maxFileBytes)
      throw Error("PNG too large");
    return new Uint8Array(await png.arrayBuffer());
  } finally {
    image.close();
    canvas.width = canvas.height = 0;
  }
}
