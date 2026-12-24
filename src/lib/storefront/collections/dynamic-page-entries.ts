import { themeImportBase } from "../ast/theme-content-binding";
import { parseThemeSourceAst } from "../ast/theme-source-ast";
import type { CollectionsDeclarationResult } from "./collection-declaration";

/**
 * The pages a dynamic page (`/works/[slug]`) stands for, for a list that
 * shows them under it. Two sources can be read without running the Theme:
 *
 * - a Morph collection whose declared `path` is this page's address;
 * - a JSON file of the Theme that an Astro page's `getStaticPaths` maps, one
 *   entry a page: `items.map((item) => ({ params: { slug: item.slug } }))`.
 *
 * Any other page has none, which says nothing about the pages it serves.
 * This names pages only; it grants no write.
 */

/** `/works/[slug]` and `/works/$slug` are one pattern. */
const pattern = (path: string) =>
  path
    .split("/")
    .map((segment) =>
      /^(?:\[[^.\]]+\]|\$[^/]+)$/.test(segment) ? "*" : segment,
    )
    .join("/");

/** The declared collection whose items are shown at `routePath`. */
export function collectionAtRoute(
  declared: CollectionsDeclarationResult,
  routePath: string,
): { key: string; label: string } | null {
  for (const collection of declared.collections) {
    if (collection.status !== "valid") continue;
    const { key, label, path } = collection.declaration;
    if (path && pattern(path) === pattern(routePath)) return { key, label };
  }
  return null;
}

/* The AST is Babel's; typed loosely as the sibling readers do. */
/* eslint-disable @typescript-eslint/no-explicit-any */

const WRAPPERS = new Set([
  "TSAsExpression",
  "TSSatisfiesExpression",
  "TSNonNullExpression",
  "ParenthesizedExpression",
]);
function unwrap(node: any): any {
  let current = node;
  while (current && WRAPPERS.has(current.type)) current = current.expression;
  return current;
}

/** What a function gives back when that is its one statement. */
function returned(node: any): any {
  const fn = unwrap(node);
  if (
    fn?.type !== "ArrowFunctionExpression" &&
    fn?.type !== "FunctionExpression" &&
    fn?.type !== "FunctionDeclaration"
  ) {
    return null;
  }
  if (fn.body.type !== "BlockStatement") return unwrap(fn.body);
  const [only, ...others] = fn.body.body;
  return only?.type === "ReturnStatement" && others.length === 0
    ? unwrap(only.argument)
    : null;
}

function propertyOf(object: any, name: string): any {
  if (object?.type !== "ObjectExpression") return null;
  const found = object.properties.find(
    (property: any) =>
      property.type === "ObjectProperty" &&
      !property.computed &&
      (property.key.name ?? property.key.value) === name,
  );
  return found ? unwrap(found.value) : null;
}

export type JsonPageEntries = Readonly<{
  /** The JSON file, in the Theme. */
  file: string;
  /** The page's one parameter, and the key of an entry that holds it. */
  param: string;
  key: string;
}>;

/** The JSON file an Astro page's `getStaticPaths` makes its pages from. */
export function jsonEntriesOfAstroPage(file: {
  path: string;
  content: string;
}): JsonPageEntries | null {
  const params = [...file.path.matchAll(/\[([^\]]+)\]/g)];
  if (
    params.length !== 1 ||
    params[0]![1]!.startsWith("...") ||
    !file.path.endsWith(".astro")
  ) {
    return null;
  }
  const param = params[0]![1]!;
  const frontmatter = /^\s*---\r?\n([\s\S]*?)\r?\n---/.exec(file.content)?.[1];
  if (!frontmatter) return null;
  const parsed = parseThemeSourceAst({
    path: `${file.path}.ts`,
    content: frontmatter,
  });
  if (!parsed.ok) return null;

  const jsonImports = new Map<string, string>();
  let make: any = null;
  for (const statement of parsed.ast.program.body as any[]) {
    if (statement.type === "ImportDeclaration") {
      const target = themeImportBase(file.path, statement.source.value);
      if (!target?.endsWith(".json")) continue;
      for (const specifier of statement.specifiers) {
        if (specifier.type === "ImportDefaultSpecifier") {
          jsonImports.set(specifier.local.name, target);
        }
      }
    }
    if (statement.type !== "ExportNamedDeclaration") continue;
    const declaration = statement.declaration;
    if (
      declaration?.type === "FunctionDeclaration" &&
      declaration.id?.name === "getStaticPaths"
    ) {
      make = declaration;
    }
    for (const declarator of declaration?.declarations ?? []) {
      if (declarator.id?.name === "getStaticPaths") make = declarator.init;
    }
  }

  const call = returned(make);
  if (
    call?.type !== "CallExpression" ||
    call.callee.type !== "MemberExpression" ||
    call.callee.computed ||
    call.callee.property.name !== "map"
  ) {
    return null;
  }
  const list = unwrap(call.callee.object);
  const json =
    list?.type === "Identifier" ? jsonImports.get(list.name) : undefined;
  const entry = unwrap(call.arguments[0])?.params?.[0];
  const value = propertyOf(
    propertyOf(returned(call.arguments[0]), "params"),
    param,
  );
  if (
    !json ||
    entry?.type !== "Identifier" ||
    value?.type !== "MemberExpression" ||
    value.computed ||
    value.object.name !== entry.name
  ) {
    return null;
  }
  return { file: json, param, key: value.property.name };
}

/** More than a list shows under one row; the rest are in the Theme's file. */
export const MAX_JSON_PAGE_ENTRIES = 200;

/** Each entry's address, and its own name for itself. */
export function readJsonPageEntries(
  json: string,
  entries: JsonPageEntries,
  routePath: string,
): { path: string; title: string }[] {
  let list: unknown;
  try {
    list = JSON.parse(json);
  } catch {
    return [];
  }
  if (!Array.isArray(list)) return [];
  return list.slice(0, MAX_JSON_PAGE_ENTRIES).flatMap((entry) => {
    const record = (entry ?? {}) as Record<string, unknown>;
    const slug = record[entries.key];
    if (typeof slug !== "string" || !slug || slug.includes("/")) return [];
    const title = [record.title, record.name, record.label].find(
      (name) => typeof name === "string" && name.trim(),
    ) as string | undefined;
    return [
      {
        path: routePath.replace(`[${entries.param}]`, () =>
          encodeURIComponent(slug),
        ),
        title: title ?? slug,
      },
    ];
  });
}
