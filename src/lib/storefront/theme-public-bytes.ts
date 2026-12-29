import { describeSvgRefusal, validateSvg } from "@/lib/security/svg-validation";
import { SaxesParser } from "saxes";

import {
  isThemePublicSvgPath,
  isThemeSourceAssetPath,
  PDF_SIGNATURE,
  THEME_PUBLIC_LIMITS,
  THEME_SOURCE_IMAGE_LIMITS,
  themePublicBytesMatch,
  themePublicDocumentMimeType,
  themePublicTextMimeType,
} from "./theme-public-files";
import {
  completeRasterContainer,
  isMeasurableImageExtension,
  readImageDimensions,
} from "./theme-image-dimensions";

/**
 * Whether bytes may be stored at a `public/` path: the one check every write
 * of new bytes goes through — an upload, a copy from the media library, and a
 * project import — and that publish repeats on the frozen revision.
 *
 * An SVG is parsed by `validateSvg` and refused with its reason; it is never
 * rewritten, so what passes is stored byte for byte. Only bounded, verified raster-to-raster mismatches may override MIME. Otherwise require
 * the signature of the format its name says. The path itself is the
 * contract's to judge first (`checkThemePublicPath`), which is also where SVG
 * is still refused while `themePublicSvgGate` is closed.
 *
 * Server-only, and a module of its own for that reason: the SVG parser has no
 * business in the browser bundle `theme-public-files.ts` is part of.
 */
export function checkThemePublicBytes(
  path: string,
  bytes: Uint8Array,
): { ok: true; mimeType?: string } | { ok: false; message: string } {
  const textType = themePublicTextMimeType(path);
  if (textType) {
    if (bytes.byteLength > THEME_PUBLIC_LIMITS.maxFileBytes) {
      return {
        ok: false,
        message: `Files are limited to ${THEME_PUBLIC_LIMITS.maxFileBytes / 1024 / 1024} MB.`,
      };
    }
    let content: string;
    try {
      content = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    } catch {
      return { ok: false, message: "The file must contain valid UTF-8 text." };
    }
    if (content.includes("\0")) {
      return { ok: false, message: "Text files cannot contain null bytes." };
    }
    if (
      textType.startsWith("application/json") ||
      textType.startsWith("application/manifest+json")
    ) {
      try {
        const value: unknown = JSON.parse(content);
        if (
          textType.startsWith("application/manifest+json") &&
          (value === null || typeof value !== "object" || Array.isArray(value))
        ) {
          return {
            ok: false,
            message: "A web manifest must be a JSON object.",
          };
        }
      } catch {
        return { ok: false, message: "The file must contain valid JSON." };
      }
    }
    if (textType.startsWith("application/xml")) {
      try {
        // Data XML only, not another way to upload executable SVG/XHTML/XSLT.
        // Saxes never fetches entities. Abort on DOCTYPE before processing it.
        const parser = new SaxesParser({ xmlns: true });
        let depth = 0;
        parser.on("xmldecl", (declaration) => {
          if (
            declaration.encoding &&
            declaration.encoding.toLowerCase() !== "utf-8"
          ) {
            throw new Error("XML declarations must use UTF-8.");
          }
        });
        parser.on("error", (error) => {
          throw error;
        });
        parser.on("doctype", () => {
          throw new Error("DOCTYPE is not allowed.");
        });
        parser.on("processinginstruction", () => {
          throw new Error("Processing instructions are not allowed.");
        });
        parser.on("opentag", (tag) => {
          if (++depth > 128) throw new Error("XML nesting exceeds 128 levels.");
          if (
            [
              "http://www.w3.org/2000/svg",
              "http://www.w3.org/1999/xhtml",
              "http://www.w3.org/1999/XSL/Transform",
            ].includes(tag.uri) ||
            ["svg", "html", "script", "style"].includes(tag.local.toLowerCase())
          ) {
            throw new Error(
              "Executable document elements are not allowed in data XML.",
            );
          }
        });
        parser.on("closetag", () => {
          depth--;
        });
        parser.write(content).close();
      } catch (error) {
        return {
          ok: false,
          message: `The file must contain safe, well-formed data XML (${error instanceof Error ? error.message.slice(0, 200) : "invalid XML"}).`,
        };
      }
    }
    return { ok: true };
  }
  if (isThemePublicSvgPath(path)) {
    // Refused before parsing, so a large file costs nothing to turn away.
    if (bytes.byteLength > THEME_PUBLIC_LIMITS.maxSvgBytes) {
      return {
        ok: false,
        message: `SVG files are limited to ${THEME_PUBLIC_LIMITS.maxSvgBytes / 1024 / 1024} MB.`,
      };
    }
    const verdict = validateSvg(bytes);
    return verdict.ok
      ? { ok: true }
      : { ok: false, message: describeSvgRefusal(verdict) };
  }
  if (!themePublicBytesMatch(path, bytes)) {
    if (/\.(?:png|jpe?g|gif|webp|avif)$/i.test(path)) {
      for (const ext of ["jpg", "png", "gif", "webp"]) {
        if (!themePublicBytesMatch("image." + ext, bytes)) continue;
        const dimensions = readImageDimensions(ext, bytes);
        const { maxDimension, maxPixels } = THEME_SOURCE_IMAGE_LIMITS;
        if (dimensions && dimensions.width <= maxDimension && dimensions.height <= maxDimension &&
            dimensions.width * dimensions.height <= maxPixels && completeRasterContainer(ext, bytes)) {
          return {ok:true, mimeType: ext === "jpg" ? "image/jpeg" : "image/" + ext};
        }
        break;
      }
    }
    if (/\.png$/i.test(path) && themePublicBytesMatch("image.jpg", bytes)) {
      return {
        ok: false,
        message: "This file has a JPEG signature. Export it as PNG or rename it to .jpg and update its references.",
      };
    }
    if (themePublicDocumentMimeType(path) === "application/pdf") {
      return {
        ok: false,
        message: `A .pdf file must be a PDF: its bytes start with "${PDF_SIGNATURE}". This one does not, so it was not stored.`,
      };
    }
    return {
      ok: false,
      message: "The file's content is not the format its name says.",
    };
  }
  // An image under src/ may be decoded and resized by the build: what that
  // costs is set by its declared dimensions, which a matching signature says
  // nothing about. One whose dimensions cannot be read is not admitted.
  if (isThemeSourceAssetPath(path)) {
    const extension = path.slice(path.lastIndexOf(".") + 1).toLowerCase();
    if (isMeasurableImageExtension(extension)) {
      const dimensions = readImageDimensions(extension, bytes);
      if (!dimensions) {
        return {
          ok: false,
          message: "The image's dimensions could not be read from its header.",
        };
      }
      const { maxDimension, maxPixels } = THEME_SOURCE_IMAGE_LIMITS;
      if (
        dimensions.width > maxDimension ||
        dimensions.height > maxDimension ||
        dimensions.width * dimensions.height > maxPixels
      ) {
        return {
          ok: false,
          message: `Images under src/ are limited to ${maxDimension} pixels a side and ${maxPixels / 1_000_000} megapixels (this one declares ${dimensions.width} × ${dimensions.height}).`,
        };
      }
    }
  }
  return { ok: true };
}
