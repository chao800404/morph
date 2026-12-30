/** Pointing an import of a picture at another picture of the Theme. */
import { resolveThemeImport, themeImportAliases } from "./astro-element-source";

/** Which of the Theme's pictures an import names now. */
export function importedPicture(input: {
  from: string;
  specifier: string;
  paths: readonly string[];
  read: (path: string) => string | undefined;
}): string | null {
  const held = new Set(input.paths);
  return resolveThemeImport(
    input.from,
    input.specifier.replace(/\?.*$/, ""),
    (path) => held.has(path),
    themeImportAliases(input.read),
  );
}

/**
 * How `from` names the picture `to`, in the way it names the one it has now:
 * by the same path alias where that reaches it, or relative to the file.
 * Null when the picture it has now is not one of the Theme's.
 */
export function pictureSpecifier(input: {
  from: string;
  specifier: string;
  to: string;
  /** The Theme's pictures, which are not among its text files. */
  paths: readonly string[];
  read: (path: string) => string | undefined;
}): string | null {
  const { from, to, paths, read } = input;
  const [, specifier, query] = /^([^?]*)(\?.*)?$/.exec(input.specifier)!;
  const now = importedPicture({ from, specifier: specifier!, paths, read });
  if (!now || !paths.includes(to)) return null;
  const suffix = query ?? "";
  if (!specifier!.startsWith(".")) {
    // `@images/a/b.avif` for `src/images/a/b.avif`: what they share is the
    // way below the alias.
    const named = specifier!.split("/");
    const placed = now.split("/");
    let shared = 0;
    while (
      shared < named.length - 1 &&
      shared < placed.length &&
      named.at(-1 - shared) === placed.at(-1 - shared)
    ) {
      shared += 1;
    }
    const folder = placed.slice(0, placed.length - shared).join("/");
    if (shared > 0 && to.startsWith(`${folder}/`)) {
      return `${named.slice(0, named.length - shared).join("/")}${to.slice(folder.length)}${suffix}`;
    }
  }
  const here = from.split("/").slice(0, -1);
  const there = to.split("/");
  let common = 0;
  while (common < here.length && here[common] === there[common]) common += 1;
  const up = here.length - common;
  return `${up === 0 ? "./" : "../".repeat(up)}${there.slice(common).join("/")}${suffix}`;
}

/** Whether the file shows an imported picture in more than one place. */
export function isPictureShared(source: string, start: number): boolean {
  const name = /\bimport\s+([\w$]+)\s+from\s*$/.exec(
    source.slice(0, start),
  )?.[1];
  if (!name) return true;
  const named = new RegExp(
    `(?<![\\w$.])${name.replaceAll("$", "\\$")}(?![\\w$])`,
    "g",
  );
  // The import itself, and the place it is given to the component.
  return (source.match(named)?.length ?? 0) > 2;
}
