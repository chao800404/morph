/**
 * What one literal of a source said when the site was last published.
 *
 * The two versions of the file are compared token by token. A literal is taken
 * for the published one only when what stands directly before and after it is
 * there, unchanged, in both; where the source around it was written anew it is
 * not known which one it was, and nothing is offered.
 */
import { diffArrays } from "diff";

type Token = Readonly<{ text: string; start: number; end: number }>;

/** A bigger file, or one changed more than this, is compared in Code. */
const MAX_LENGTH = 400_000;
const MAX_CHANGES = 1_000;
const MAX_TIME_MS = 200;

const tokensOf = (source: string): Token[] =>
  Array.from(source.matchAll(/[\p{L}\p{N}_$]+|\S/gu), (match) => ({
    text: match[0],
    start: match.index,
    end: match.index + match[0].length,
  }));

export type PublishedSource = Readonly<{
  /**
   * The published source of the literal at `[start, end)`, to stand in its
   * place; null when it is the same or not known.
   */
  at: (start: number, end: number) => string | null;
}>;

const UNKNOWN: PublishedSource = { at: () => null };

export function comparePublished(
  published: string,
  current: string,
): PublishedSource {
  if (
    published === current ||
    published.length > MAX_LENGTH ||
    current.length > MAX_LENGTH
  ) {
    return UNKNOWN;
  }
  const was = tokensOf(published);
  const now = tokensOf(current);
  const changes = diffArrays(
    was.map(({ text }) => text),
    now.map(({ text }) => text),
    { maxEditLength: MAX_CHANGES, timeout: MAX_TIME_MS },
  );
  if (!changes) return UNKNOWN;
  /** The published token each token of the current source is. */
  const same = new Map<number, number>();
  let from = 0;
  let to = 0;
  for (const { added, removed, count } of changes) {
    if (!added && !removed) {
      for (let step = 0; step < count; step += 1)
        same.set(to + step, from + step);
    }
    if (!added) from += count;
    if (!removed) to += count;
  }
  /** Whether `length` tokens from `at` stand together in both. */
  const stands = (at: number, length: number, step: 1 | -1) => {
    const first = same.get(at);
    if (first === undefined) return false;
    for (let index = 1; index < length; index += 1) {
      const next = at + index * step;
      if (next < 0 || next >= now.length) return true;
      if (same.get(next) !== first + index * step) return false;
    }
    return true;
  };
  return {
    at: (start, end) => {
      const quote =
        end - start > 1 ? /^["'`]/.exec(current.slice(start, end)) : null;
      const isQuoted = quote !== null && current[end - 1] === quote[0];
      const inner = isQuoted ? ([start + 1, end - 1] as const) : [start, end];
      const after = now.findIndex((token) => token.start >= inner[1]!);
      let before = after < 0 ? now.length - 1 : after - 1;
      while (before >= 0 && now[before]!.end > inner[0]!) before -= 1;
      const holdsMarkup = !isQuoted && /[<>]/.test(current.slice(start, end));
      if (
        before < 0 ||
        after < 0 ||
        !stands(before, 2, -1) ||
        !stands(after, holdsMarkup ? 3 : 2, 1)
      ) {
        return null;
      }
      const [first, last] = [same.get(before)!, same.get(after)!];
      if (last <= first) return null;
      const written = published.slice(was[first]!.end, was[last]!.start);
      if (isQuoted) {
        const unescaped = written.replace(/\\[\s\S]/g, "");
        if (
          unescaped.includes(quote[0]) ||
          (quote[0] !== "`" && unescaped.includes("\n")) ||
          (quote[0] === "`" && unescaped.includes("${"))
        ) {
          return null;
        }
        const whole = `${quote[0]}${written}${quote[0]}`;
        return whole === current.slice(start, end) ? null : whole;
      }
      const text = written.trim();
      if (text === current.slice(start, end).trim()) return null;
      // A run of text has no tag in it; a formatted one only its own.
      return (holdsMarkup ? /[{}]/ : /[<>{}]/).test(text) ? null : text;
    },
  };
}
