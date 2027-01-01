/**
 * The elements of one component's source (`.tsx`), as the editor changes them
 * in place.
 *
 * The same view, and the same edits, as for an `.astro` file
 * (`astro-element-source.ts`): a component's JSX says its elements the same
 * way, but for the names of a few attributes.
 */
import { parseSource } from "../editor/text-promotion";
import { readElements, type AstroElement } from "./astro-element-source";

/** Null where the source cannot be read. */
export function readComponentElements(source: string): AstroElement[] | null {
  const held = read.get(source);
  if (held !== undefined) return held;
  const ast = parseSource(source);
  const elements = ast && readElements(source, ast.program, true);
  if (read.size >= MAX_READ) read.delete(read.keys().next().value!);
  read.set(source, elements);
  return elements;
}

/** The same few files are read again with every selection in them. */
const MAX_READ = 24;
const read = new Map<string, AstroElement[] | null>();
