/**
 * The values of the content fields that are strings with a form: a colour, a
 * date and a formatted text. One place says what each may be, for the write
 * that stores it, the control that edits it, and the source it is read from.
 */
import { sanitizeThemeLinkHref } from "./theme-link";

const HEX_COLOR = /^#(?:[0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/i;
/** A function of numbers alone: nothing in it can name an address. */
const FUNCTION_COLOR =
  /^(?:rgba?|hsla?|hwb|lab|lch|oklab|oklch)\([\d.,%/\s+-]+(?:deg|rad|turn)?[\d.,%/\s+-]*\)$/i;

/** A CSS colour an author picks; a keyword is not told from a word. */
export const isColorValue = (value: string): boolean =>
  value.length <= 100 && (HEX_COLOR.test(value) || FUNCTION_COLOR.test(value));

const DATE = /^(\d{4})-(\d{2})-(\d{2})$/;
const TIME = /^(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d{1,3})?)?$/;

/** `2027-01-31`, a day there is. */
export function isDateValue(value: string): boolean {
  const [, year, month, day] = DATE.exec(value) ?? [];
  if (!year) return false;
  const at = new Date(Date.UTC(Number(year), Number(month) - 1, Number(day)));
  return at.toISOString().slice(0, 10) === value;
}

/** `2027-01-31T09:30`: a day and the time a clock on the wall says. */
export function isDateTimeValue(value: string): boolean {
  const at = value.indexOf("T");
  return (
    at > 0 && isDateValue(value.slice(0, at)) && TIME.test(value.slice(at + 1))
  );
}

/** What a formatted text may have in it. */
const RICH_TEXT_TAGS = new Set([
  "p",
  "br",
  "strong",
  "em",
  "u",
  "s",
  "a",
  "ul",
  "ol",
  "li",
  "h2",
  "h3",
  "h4",
  "blockquote",
]);
const TAG = /^<(\/?)([a-z][a-z0-9]*)((?:\s[^<>]*)?)>$/;
const ATTRIBUTE = /\s+([a-z]+)="([^"<>]*)"/g;

const unescapeAttribute = (value: string): string | null => {
  const read = value
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;(?!#|[a-z]+;)/gi, "\u0000");
  // Another entity could spell a scheme this does not see.
  return read.includes("&") ? null : read.replace(/\u0000/g, "&");
};

function areRichTextAttributes(tag: string, written: string): boolean {
  if (written.trim() === "") return true;
  if (tag !== "a" || written.replace(ATTRIBUTE, "").trim() !== "") return false;
  const seen = new Set<string>();
  for (const [, name, value] of written.matchAll(ATTRIBUTE)) {
    if (seen.has(name!)) return false;
    seen.add(name!);
    const read = unescapeAttribute(value!);
    if (read === null) return false;
    if (name === "href") {
      if (sanitizeThemeLinkHref(read) === undefined) return false;
    } else if (name === "target") {
      if (read !== "_blank" && read !== "_self") return false;
    } else if (name === "rel") {
      if (!/^[a-z ]*$/.test(read)) return false;
    } else return false;
  }
  return true;
}

/**
 * Whether `value` is a formatted text and nothing else.
 *
 * A site puts it on its page as markup, so this is a list of what may stand in
 * it, not a search for what may not: text, and the tags above, each closed,
 * with an address on a link alone. What the editor writes is in this form;
 * whatever is not is refused rather than mended.
 */
export function isRichTextValue(value: string): boolean {
  const open: string[] = [];
  for (const piece of value.split(/(<[^>]*>)/)) {
    if (!piece.startsWith("<")) {
      if (/[<>\u0000]/.test(piece)) return false;
      continue;
    }
    const [, closing, tag, attributes] = TAG.exec(piece) ?? [];
    if (!tag || !RICH_TEXT_TAGS.has(tag)) return false;
    if (closing) {
      if (attributes || open.pop() !== tag) return false;
      continue;
    }
    if (!areRichTextAttributes(tag, attributes ?? "")) return false;
    if (tag !== "br") open.push(tag);
  }
  return open.length === 0;
}

/** The same within one line: words and links, no paragraph of its own. */
export const isInlineRichTextValue = (value: string): boolean =>
  isRichTextValue(value) &&
  !/<\/?(?:p|ul|ol|li|h[1-6]|blockquote)\b/.test(value);

/** The words of a formatted text, for a list or a label. */
export const richTextWords = (value: string): string =>
  value
    .replace(/<[^>]*>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, "&")
    .replace(/\s+/g, " ")
    .trim();
