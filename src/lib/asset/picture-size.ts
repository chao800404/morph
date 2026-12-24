import { readImageDimensions } from "@/lib/storefront/theme-image-dimensions";
import { imageMimeFromHeader } from "./image-mime";

/**
 * How large a library picture is on screen, read from its first bytes.
 *
 * It lets a page keep a picture's place before it has loaded. A size is a
 * help, so a file that does not say one is stored without it, never refused.
 */

/** Enough to pass a photo's metadata, which comes before its size. */
export const PICTURE_HEADER_BYTES = 512 * 1024;

/**
 * A JPEG's Exif orientation, 1 to 8, or null where it names none.
 *
 * Exif is a TIFF file in the first APP1 segment: a byte order, the offset of
 * a directory, then entries of 12 bytes, one of them the orientation.
 */
function jpegOrientation(bytes: Uint8Array): number | null {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  // Metadata segments (APPn, comments) come before the frame.
  for (let at = 2; at + 4 <= bytes.length;) {
    const marker = view.getUint16(at);
    if ((marker < 0xffe0 || marker > 0xffef) && marker !== 0xfffe) return null;
    const tiff = at + 10;
    if (
      marker === 0xffe1 &&
      tiff + 8 <= bytes.length &&
      view.getUint32(at + 4) === 0x45786966 // "Exif"
    ) {
      const little = view.getUint16(tiff) === 0x4949; // "II"
      const directory = tiff + view.getUint32(tiff + 4, little);
      if (directory + 2 > bytes.length) return null;
      const entries = view.getUint16(directory, little);
      for (let index = 0; index < entries; index += 1) {
        const entry = directory + 2 + index * 12;
        if (entry + 12 > bytes.length) return null;
        if (view.getUint16(entry, little) === 0x0112)
          return view.getUint16(entry + 8, little);
      }
      return null;
    }
    at += 2 + view.getUint16(at + 2);
  }
  return null;
}

export function pictureSize(
  header: Uint8Array,
): { width: number; height: number } | null {
  const mime = imageMimeFromHeader(header);
  const size = mime && readImageDimensions(mime.slice("image/".length), header);
  if (!size) return null;
  // A phone stores an upright photo lying down and says so; browsers, and the
  // resized copies, show it upright. 5 to 8 are the quarter turns.
  const orientation = mime === "image/jpeg" ? jpegOrientation(header) : null;
  return orientation !== null && orientation >= 5 && orientation <= 8
    ? { width: size.height, height: size.width }
    : size;
}
