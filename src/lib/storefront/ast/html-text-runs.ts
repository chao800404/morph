/**
 * The texts in a string that holds markup, `"Equip with <b>ScrewFast</b>"`,
 * so that each is edited on its own and the tags stay as the author wrote
 * them.
 */
import { escapeAstroText, readAstroEntities } from "./astro-element-source";

export type HtmlRun = Readonly<{
  /** Where it stands in `html`. */
  start: number;
  end: number;
  text: string;
  /** The same with the space around it, which stays as it is. */
  shown: string;
  /** The markup it is a part of. */
  html: string;
  /** Inside an element of that markup, not beside it. */
  nested: boolean;
}>;

const TAG =
  /<!--[\s\S]*?-->|<(\/?)([a-zA-Z][\w-]*)((?:"[^"]*"|'[^']*'|[^'">])*)>/g;
const VOID =
  /^(?:area|base|br|col|embed|hr|img|input|link|meta|source|track|wbr)$/i;
/** What is in these is no text of the page. */
const NO_TEXT = /^(?:script|style|template|textarea|title|svg|math|xmp|iframe|noembed|noframes|noscript|plaintext)$/i;

/** Null where the markup is not plainly tags and texts. */
export function readHtmlRuns(html: string): HtmlRun[] | null {
  const runs: HtmlRun[] = [];
  const open: string[] = [];
  let from = 0;
  const take = (end: number): boolean => {
    const raw = html.slice(from, end);
    if (raw === "") return true;
    const text = raw.includes("<") ? null : readAstroEntities(raw);
    if (text === null) return false;
    const start = from + /^\s*/.exec(raw)![0].length;
    runs.push({
      start,
      end: Math.max(start, end - /\s*$/.exec(raw)![0].length),
      text: readAstroEntities(raw.trim()) ?? text,
      shown: text,
      html,
      nested: open.length > 0,
    });
    return true;
  };
  for (const match of html.matchAll(TAG)) {
    if (!take(match.index)) return null;
    from = match.index + match[0].length;
    const [, closing, name, rest] = match;
    if (!name) continue;
    if (NO_TEXT.test(name)) return null;
    if (closing) {
      if (open.pop() !== name.toLowerCase()) return null;
    } else if (!VOID.test(name) && !rest!.endsWith("/")) {
      open.push(name.toLowerCase());
    }
  }
  return take(html.length) && open.length === 0 ? runs : null;
}

/** The markup with that text replaced; what stands around it is kept. */
export const writeHtmlRun = (run: HtmlRun, text: string): string =>
  run.html.slice(0, run.start) +
  escapeAstroText(text) +
  run.html.slice(run.end);
