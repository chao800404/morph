/**
 * What an Astro site's content files say: the front matter of a Markdown file,
 * or a YAML file, as the same kind of tree a module of the Theme is read as,
 * so that a text is followed into them and written back where it stands.
 */
import picomatch from "picomatch/posix";
import { isAlias, isMap, isScalar, isSeq, parse, parseDocument } from "yaml";

import type { Node } from "./text-origin";

/** Written in a way that is not followed, or read as no text. */
export const UNREAD = "Unread";

const CONTENT_FILE = /\.(?:mdx?|ya?ml|json)$/;
const FRONT_MATTER =
  /^\uFEFF?---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/;
const MAX_CONTENT_FILES = 500;

/** Null where the file says nothing that can be read. */
export function readContentData(path: string, source: string): Node | null {
  const isPage = /\.mdx?$/.test(path);
  const front = isPage ? FRONT_MATTER.exec(source) : null;
  if (isPage && !front) {
    return { type: "ObjectExpression", start: 0, end: 0, properties: [] };
  }
  const text = front ? front[1]! : source;
  const offset = front ? front[0].indexOf("\n") + 1 : 0;
  const document = parseDocument(text, { merge: false });
  if (document.errors.length > 0) return null;
  const nodeOf = (value: unknown): Node => {
    const range = (value as { range?: readonly number[] } | null)?.range;
    const at = {
      start: (range?.[0] ?? 0) + offset,
      end: (range?.[1] ?? 0) + offset,
    };
    const unread = { type: UNREAD, ...at };
    // What has a name of its own may be said again elsewhere.
    if (!range || isAlias(value) || (value as { anchor?: string }).anchor) {
      return unread;
    }
    if (isScalar(value)) {
      if (value.value === null) return { type: "NullLiteral", ...at };
      // Astro reads a plain `2027-01-31` as a date, which a schema may ask for.
      const isDate =
        value.type === "PLAIN" && /^\d{4}-\d/.test(String(value.value));
      return typeof value.value === "string" && !isDate
        ? { type: "StringLiteral", ...at, value: value.value }
        : unread;
    }
    if (isSeq(value)) {
      return {
        type: "ArrayExpression",
        ...at,
        elements: value.items.map(nodeOf),
      };
    }
    if (
      !isMap(value) ||
      value.items.some(({ key }) => !isScalar(key) || key.value === "<<")
    ) {
      return unread;
    }
    return {
      type: "ObjectExpression",
      ...at,
      properties: value.items.flatMap((pair) => {
        const key = String((pair.key as { value: unknown }).value);
        const held = nodeOf(pair.value);
        return [
          {
            type: "ObjectProperty",
            start: held.start,
            end: held.end,
            key: { type: "StringLiteral", ...at, value: key },
            value: held,
          },
        ];
      }),
    };
  };
  return document.contents ? nodeOf(document.contents) : null;
}

const readsAs = (written: string, value: string) => {
  try {
    return parse(written) === value;
  } catch {
    return false;
  }
};

/** Whether what is written at a text's place still says it. */
export const holdsYamlText = (written: string, value: string): boolean =>
  readsAs(written, value) ||
  // A block's indentation is its parent's too.
  (/^[|>]/.test(written) && readsAs(unindented(written), value));

function unindented(block: string): string {
  const [head, ...lines] = block.replaceAll("\r\n", "\n").split("\n");
  const by = Math.min(
    ...lines.filter((line) => line.trim()).map((line) => line.search(/\S/)),
  );
  return [
    head,
    ...lines.map((line) => (line.trim() ? `  ${line.slice(by)}` : "")),
  ].join("\n");
}

/** Plain words need no quotes, in a list between brackets either. */
const PLAIN = /^\p{L}[^:#,[\]{}&*!|>'"%@`\n\r\t]*$/u;

/** Older readers take these for yes and no. */
const TOGGLE = /^(?:y|yes|n|no|on|off|true|false|null)$/i;

/** A text as YAML, in the way the one it replaces was written. */
export function yamlText(written: string, value: string): string {
  const quoted = JSON.stringify(value);
  const end = /^[|>]/.test(written) ? /(?:\r?\n)?$/.exec(written)![0] : "";
  const text =
    written.startsWith("'") && !/[\n\r]/.test(value)
      ? `'${value.replaceAll("'", "''")}'`
      : !/^["'|>]/.test(written) &&
          PLAIN.test(value) &&
          !TOGGLE.test(value) &&
          readsAs(value, value)
        ? value
        : quoted;
  return (readsAs(text, value) ? text : quoted) + end;
}

type ContentFile = Readonly<{
  path: string;
  /** Which entry it is; null where it holds the entries. */
  id: string | null;
}>;

const nameOf = (key: Node | undefined): string | undefined =>
  key?.name ?? key?.value;

const property = (object: Node | undefined, name: string): Node | undefined =>
  object?.type === "ObjectExpression"
    ? (object.properties as Node[]).find(({ key }) => nameOf(key) === name)
        ?.value
    : undefined;

const holdsSpread = (object: Node) =>
  (object.properties as Node[]).some(({ type }) => type !== "ObjectProperty");

type Loader = Readonly<
  { file: string } | { base: string; patterns: readonly string[] }
>;

/**
 * What a collection's loader plainly names; `folder` where it has none, as
 * before there were loaders, and null where it cannot be told.
 */
function loaderOf(config: Node, collection: string): Loader | "folder" | null {
  const constants = new Map<string, Node>();
  // Those of the file itself: a function may have its own of the same name.
  const program = config.type === "File" ? config.program : config;
  for (const statement of program.body as Node[]) {
    const declared =
      statement.type === "ExportNamedDeclaration"
        ? statement.declaration
        : statement;
    if (declared?.type !== "VariableDeclaration") continue;
    for (const { id, init } of declared.declarations as Node[]) {
      if (init && declared.kind === "const") constants.set(id.name, init);
    }
  }
  const held = (node: Node | undefined) =>
    node?.type === "Identifier" ? constants.get(node.name) : node;
  // `./${FOLDER}` with a constant of the file in it is as plain.
  const textOf = (node: Node | undefined, depth = 0): string | null => {
    const at = held(node);
    if (at?.type === "StringLiteral") return at.value;
    if (at?.type !== "TemplateLiteral" || depth > 4) return null;
    return (at.quasis as Node[]).reduce<string | null>((all, quasi, index) => {
      const next = at.expressions[index] as Node | undefined;
      const text = next ? textOf(next, depth + 1) : "";
      return all === null || text === null ? null : all + quasi.value.cooked + text;
    }, "");
  };
  const collections = constants.get("collections");
  if (collections?.type !== "ObjectExpression") return null;
  const declared = property(collections, collection);
  if (!declared) return holdsSpread(collections) ? null : "folder";
  const definition = held(declared);
  const given = held(definition?.arguments?.[0]);
  if (
    definition?.type !== "CallExpression" ||
    given?.type !== "ObjectExpression" ||
    holdsSpread(given)
  ) {
    return null;
  }
  const written = property(given, "loader");
  if (!written) return "folder";
  const loader = held(written);
  if (loader?.type !== "CallExpression") return null;
  const [first, ...others] = loader.arguments as Node[];
  if (loader.callee.name === "file") {
    // Given how to read it, it may say anything.
    const file = textOf(first);
    return file !== null && others.length === 0 ? { file } : null;
  }
  if (
    loader.callee.name !== "glob" ||
    first?.type !== "ObjectExpression" ||
    holdsSpread(first)
  ) {
    return null;
  }
  const base = property(first, "base");
  const pattern = held(property(first, "pattern"));
  const patterns =
    pattern?.type === "ArrayExpression"
      ? (pattern.elements as (Node | null)[])
      : [pattern];
  const folder = base ? textOf(base) : ".";
  const said = patterns.map((each) => textOf(each ?? undefined));
  return folder !== null && said.every((each) => each !== null)
    ? { base: folder, patterns: said as string[] }
    : null;
}

/**
 * The files a collection's entries are written in; null where the site does
 * not plainly say which, or one of them is not read.
 */
export function contentLoaderFiles(
  config: Node | null,
  collection: string,
  paths: readonly string[],
): ContentFile[] | null {
  const plainPath = (path: string) =>
    path.replace(/^(?:\.?\/)+|^\.$/, "").replace(/\/$/, "");
  const loader = config ? loaderOf(config, collection) : "folder";
  if (!loader) return null;
  if (loader !== "folder" && "file" in loader) {
    return [{ path: plainPath(loader.file), id: null }];
  }
  const base =
    loader === "folder" ? `src/content/${collection}` : plainPath(loader.base);
  const patterns = loader === "folder" ? null : loader.patterns;
  const matches = (wanted: boolean) => {
    const own = (patterns ?? ["**/*"]).filter(
      (pattern) => pattern.startsWith("!") !== wanted,
    );
    return own.length > 0
      ? picomatch(own.map((pattern) => plainPath(pattern.replace(/^!/, ""))))
      : () => false;
  };
  const [taken, leftOut] = [matches(true), matches(false)];
  const files = paths.flatMap((path) => {
    const inside = base ? `${base}/` : "";
    const name = path.slice(inside.length);
    return path.startsWith(inside) && taken(name) && !leftOut(name)
      ? [{ path, id: name.replace(/\.[^./]+$/, "") }]
      : [];
  });
  // Before loaders, a folder's other files were no entries.
  const read = files.filter(({ path }) => CONTENT_FILE.test(path));
  return files.length > MAX_CONTENT_FILES ||
    (patterns && read.length < files.length)
    ? null
    : read;
}

/** The entries of a file, by their ids: itself, or those it lists. */
export function contentEntries(
  data: Node,
  id: string | null,
): (readonly [id: string, entry: Node])[] {
  const said = (entry: Node, name: string) => {
    const value = property(entry, name);
    return value?.type === "StringLiteral" ? (value.value as string) : null;
  };
  if (id !== null) return [[said(data, "slug") ?? id, data]];
  if (data.type === "ArrayExpression") {
    return (data.elements as Node[]).map((entry) => [
      said(entry, "id") ?? said(entry, "slug") ?? "",
      entry,
    ]);
  }
  return data.type === "ObjectExpression"
    ? (data.properties as Node[]).map(({ key, value }) => [
        nameOf(key) ?? "",
        value,
      ])
    : [["", data]];
}

/** A file's id is made of its name: `My Bolt.md` is `my-bolt`. */
export const sameEntry = (one: string, other: string): boolean => {
  const made = (id: string) =>
    id
      .toLowerCase()
      .replace(/[^\p{L}\p{N}/]+/gu, "-")
      .replace(/\/index$/, "");
  return made(one) === made(other);
};
