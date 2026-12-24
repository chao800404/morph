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
  const ast = parseSource(source);
  return ast && readElements(source, ast.program, true);
}
