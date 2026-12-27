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

const JS_TS_PATH = /\.[cm]?[jt]sx?$/i;

/** 1-based line numbers containing at least one literal NUL byte. */
export function findNullByteLines(text: string): number[] {
  const lines: number[] = [];
  let line = 1;
  let recordedLine = 0;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text.charCodeAt(i);
    if (ch === 10) {
      line += 1;
    } else if (ch === 0 && line !== recordedLine) {
      lines.push(line);
      recordedLine = line;
    }
  }
  return lines;
}

const REGEX_PREV_KEYWORDS = new Set([
  "return",
  "case",
  "throw",
  "in",
  "of",
  "typeof",
  "void",
  "delete",
  "new",
  "yield",
  "await",
  "else",
  "do",
  "export",
  "default",
]);

function prevAllowsRegex(text: string, slashIndex: number): boolean {
  let i = slashIndex - 1;
  while (i >= 0 && /\s/.test(text[i]!)) i -= 1;
  if (i < 0) return true;
  const ch = text[i]!;
  if ("([\{,;:!&|?+-*%^~<>=".includes(ch)) return true;
  if (/[A-Za-z0-9_$]/.test(ch)) {
    let start = i;
    while (start > 0 && /[A-Za-z0-9_$]/.test(text[start - 1]!)) start -= 1;
    return REGEX_PREV_KEYWORDS.has(text.slice(start, i + 1));
  }
  return false;
}

/**
 * Offers an opt-in repair for JS/TS files whose literal `\0` bytes all lie
 * strictly inside single-quoted, double-quoted, or template string literals.
 * Replacing those raw bytes with `\u0000` preserves exact runtime behavior
 * while keeping server-side NUL rejection intact.
 *
 * Returns `undefined` if any `\0` appears outside a string/template literal,
 * after an odd backslash escape, or if lexing hits an unterminated literal.
 */
export function safeTextImportFix(
  path: string,
  content: string,
): SafeImportFix | undefined {
  if (!JS_TS_PATH.test(path) || !content.includes("\0")) return undefined;

  type Mode =
    | "code"
    | "line-comment"
    | "block-comment"
    | "single"
    | "double"
    | "template"
    | "regex"
    | "regex-class";
  let mode: Mode = "code";
  const templateBraceDepths: number[] = [];
  const replacePositions: number[] = [];

  for (let i = 0; i < content.length; i += 1) {
    const ch = content[i]!;
    const next = content[i + 1];

    if (mode === "code") {
      if (ch === "\0") return undefined;
      if (ch === "/" && next === "/") {
        mode = "line-comment";
        i += 1;
      } else if (ch === "/" && next === "*") {
        mode = "block-comment";
        i += 1;
      } else if (ch === "'") {
        mode = "single";
      } else if (ch === '"') {
        mode = "double";
      } else if (ch === "`") {
        mode = "template";
      } else if (ch === "{") {
        if (templateBraceDepths.length > 0) {
          templateBraceDepths[templateBraceDepths.length - 1]! += 1;
        }
      } else if (ch === "}") {
        if (templateBraceDepths.length > 0) {
          const top = templateBraceDepths.length - 1;
          if (templateBraceDepths[top] === 0) {
            templateBraceDepths.pop();
            mode = "template";
          } else {
            templateBraceDepths[top]! -= 1;
          }
        }
      } else if (ch === "/" && prevAllowsRegex(content, i)) {
        mode = "regex";
      }
      continue;
    }

    if (mode === "line-comment") {
      if (ch === "\0") return undefined;
      if (ch === "\n") mode = "code";
      continue;
    }
    if (mode === "block-comment") {
      if (ch === "\0") return undefined;
      if (ch === "*" && next === "/") {
        mode = "code";
        i += 1;
      }
      continue;
    }
    if (mode === "regex") {
      if (ch === "\0") return undefined;
      if (ch === "\\") {
        if (next === "\0" || next === undefined) return undefined;
        i += 1;
      } else if (ch === "[") {
        mode = "regex-class";
      } else if (ch === "/") {
        mode = "code";
      } else if (ch === "\n") {
        return undefined;
      }
      continue;
    }
    if (mode === "regex-class") {
      if (ch === "\0") return undefined;
      if (ch === "\\") {
        if (next === "\0" || next === undefined) return undefined;
        i += 1;
      } else if (ch === "]") {
        mode = "regex";
      } else if (ch === "\n") {
        return undefined;
      }
      continue;
    }

    // String or template literal mode.
    if (ch === "\\") {
      if (next === "\0" || next === undefined) return undefined;
      i += 1;
      continue;
    }
    if (ch === "\0") {
      replacePositions.push(i);
      continue;
    }
    if (mode === "single" && ch === "'") {
      mode = "code";
    } else if (mode === "double" && ch === '"') {
      mode = "code";
    } else if (mode === "template") {
      if (ch === "`") {
        mode = "code";
      } else if (ch === "$" && next === "{") {
        templateBraceDepths.push(0);
        mode = "code";
        i += 1;
      }
    }
  }

  if (mode !== "code" && mode !== "line-comment") return undefined;
  if (templateBraceDepths.length > 0 || replacePositions.length === 0) {
    return undefined;
  }

  const lines = findNullByteLines(content);
  const lineSummary =
    lines.length <= 6
      ? lines.join(", ")
      : `${lines.slice(0, 6).join(", ")} (+${lines.length - 6} more)`;
  const parts: string[] = [];
  let cursor = 0;
  for (const pos of replacePositions) {
    parts.push(content.slice(cursor, pos), "\\u0000");
    cursor = pos + 1;
  }
  parts.push(content.slice(cursor));
  const repaired = parts.join("");
  const count = replacePositions.length;
  return {
    label: `Replace ${count} literal NUL ${count === 1 ? "byte" : "bytes"} in string literals with \\u0000 escapes (lines ${lineSummary})`,
    apply: async () => new TextEncoder().encode(repaired),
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
