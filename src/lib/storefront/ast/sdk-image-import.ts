/**
 * The names of `@morph/sdk` that read no content.
 *
 * Hide refuses a module that reaches the SDK by itself, because it could read
 * the hidden section another way. `morphImage` only turns an address it is
 * given into other addresses, so a component that imports it, and nothing else
 * of the SDK, is not a reader.
 */
const SDK_IMAGE_NAMES: ReadonlySet<string> = new Set([
  "morphImage",
  "MORPH_IMAGE_WIDTHS",
]);

const SDK_IMAGE_MODULE = "@morph/sdk";

/** Whether a named import takes only those names, from the SDK's own entry. */
export function importsOnlySdkImage(
  specifier: string,
  names: readonly string[],
): boolean {
  return (
    specifier === SDK_IMAGE_MODULE &&
    names.length > 0 &&
    names.every((name) => SDK_IMAGE_NAMES.has(name))
  );
}

const NAME = `(?:${[...SDK_IMAGE_NAMES].join("|")})(?:\\s+as\\s+[\\w$]+)?`;
const IMPORT_STATEMENT = new RegExp(
  `\\bimport\\s*\\{\\s*${NAME}(?:\\s*,\\s*${NAME})*\\s*,?\\s*\\}\\s*from\\s*(["'])${SDK_IMAGE_MODULE}\\1`,
  "g",
);

/**
 * `source` without such imports, for a check that reads text: any mention of
 * the SDK left in it is one that may read content.
 */
export function withoutSdkImageImports(source: string): string {
  return source.replace(IMPORT_STATEMENT, "");
}

/**
 * The picture `{...morphImage(picture)}` puts on an element, as the expression
 * the author wrote. The spread sets `src` from it, so for the question of which
 * field an element shows it stands for `src={picture}`.
 */
export function morphImageSpreadPicture(attribute: any): any | null {
  const call =
    attribute?.type === "JSXSpreadAttribute" ? attribute.argument : null;
  return call?.type === "CallExpression" &&
    call.callee?.type === "Identifier" &&
    call.callee.name === "morphImage"
    ? (call.arguments?.[0] ?? null)
    : null;
}
