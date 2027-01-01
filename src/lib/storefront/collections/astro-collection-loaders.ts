import { parseThemeDeclarationAst } from "../ast/theme-content-fields-source";
import { parseCollectionsDeclaration } from "./collection-declaration";

/**
 * What an Astro Theme's content config asks of Morph's collections
 * (collections v1 design §2, "morphLoader() 怎麼提供 Astro schema").
 *
 * `defineCollection({ loader: morphLoader("cases") })` gets its schema from
 * the loader, built from `src/morph/collections.ts`. Astro lets a collection's
 * own `schema` override the loader's, and a zod schema can transform or drop
 * fields, so the page would read other data than the admin shows. Checking
 * the two agree would mean running or interpreting zod, so a `schema` beside
 * `morphLoader` is refused (`COLLECTION_SCHEMA_DUPLICATE`), and a use of
 * `morphLoader` that is not that one provable form is refused too
 * (`COLLECTION_LOADER_UNPROVEN`). The file is parsed, never run, and never
 * matched as text.
 *
 * A collection that does not use `morphLoader` (`glob()`, `file()`, a loader
 * of the author's) is not looked at.
 */

/** Where Astro reads a project's content config, in its own order. */
export const ASTRO_CONTENT_CONFIG_PATHS = [
  "src/content.config.mjs",
  "src/content.config.js",
  "src/content.config.mts",
  "src/content.config.ts",
] as const;

/** The module a Theme imports `morphLoader` from. */
const MORPH_SDK_ASTRO = "@morph/sdk/astro";
const ASTRO_CONTENT = "astro:content";

/**
 * The schema data of a build's (or a Live Preview's) declared collections, a
 * platform file in the workspace's `.morph/`, never one of the Theme's.
 */
export const COLLECTIONS_SCHEMA_FILE = ".morph/collections-schema.json";

export const COLLECTION_SCHEMA_DUPLICATE = "COLLECTION_SCHEMA_DUPLICATE";
export const COLLECTION_LOADER_UNPROVEN = "COLLECTION_LOADER_UNPROVEN";

export type AstroCollectionLoaders =
  | Readonly<{
      ok: true;
      /** The collections the content config loads with `morphLoader`. */
      collections: readonly string[];
      /**
       * How many `morphLoader("name")` calls the config was proven to make,
       * by name. A build counts the calls actually made against it: one more
       * is a call this reading did not see (another module's, with a schema
       * of its own).
       */
      loaderCalls: Readonly<Record<string, number>>;
    }>
  | Readonly<{
      ok: false;
      code:
        | typeof COLLECTION_SCHEMA_DUPLICATE
        | typeof COLLECTION_LOADER_UNPROVEN;
      message: string;
    }>;

const SKIPPED_KEYS = new Set([
  "loc",
  "start",
  "end",
  "range",
  "extra",
  "leadingComments",
  "trailingComments",
  "innerComments",
  "comments",
  "tokens",
  "errors",
]);

function isNode(value: unknown): value is { type: string } & Record<string, any> {
  return (
    !!value &&
    typeof value === "object" &&
    typeof (value as { type?: unknown }).type === "string"
  );
}

function propertyName(property: any): string | null {
  if (
    !property ||
    (property.type !== "ObjectProperty" && property.type !== "ObjectMethod") ||
    property.computed
  ) {
    return null;
  }
  if (property.key?.type === "Identifier") return property.key.name;
  if (property.key?.type === "StringLiteral") return property.key.value;
  return null;
}

/** Reads the content config among `files`; see the module comment. */
export function astroCollectionLoaders(
  files: readonly Readonly<{ path: string; content?: unknown }>[],
): AstroCollectionLoaders {
  const path = ASTRO_CONTENT_CONFIG_PATHS.find((candidate) =>
    files.some((file) => file.path === candidate),
  );
  if (!path) return { ok: true, collections: [], loaderCalls: {} };
  const source = files.find((file) => file.path === path)!.content;
  const unproven = (detail: string): AstroCollectionLoaders => ({
    ok: false,
    code: COLLECTION_LOADER_UNPROVEN,
    message: `${COLLECTION_LOADER_UNPROVEN}: ${path} ${detail} Write each Morph collection as defineCollection({ loader: morphLoader("name") }), with defineCollection imported from "astro:content", morphLoader imported from "${MORPH_SDK_ASTRO}", and the name a string literal.`,
  });
  if (typeof source !== "string") {
    return unproven("could not be read as text.");
  }

  let ast: any;
  try {
    ast = parseThemeDeclarationAst(source);
  } catch {
    // Astro reports a config it cannot parse itself. Only a file that names
    // the loader is Morph's to refuse: what it loads cannot be proven.
    return source.includes("morphLoader")
      ? unproven("could not be parsed.")
      : { ok: true, collections: [], loaderCalls: {} };
  }
  const program = ast?.program ?? ast;

  const loaders = new Set<string>();
  const defineCollections = new Set<string>();
  for (const statement of program?.body ?? []) {
    if (
      statement?.type === "ImportDeclaration" &&
      statement.source?.value === MORPH_SDK_ASTRO
    ) {
      for (const specifier of statement.specifiers ?? []) {
        if (specifier.type !== "ImportSpecifier") {
          return unproven(
            `imports all of "${MORPH_SDK_ASTRO}" under one name, so its use of morphLoader cannot be read.`,
          );
        }
        const imported =
          specifier.imported?.type === "StringLiteral"
            ? specifier.imported.value
            : specifier.imported?.name;
        if (imported === "morphLoader") loaders.add(specifier.local.name);
      }
    }
    if (
      statement?.type === "ImportDeclaration" &&
      statement.source?.value === ASTRO_CONTENT
    ) {
      for (const specifier of statement.specifiers ?? []) {
        if (specifier.type !== "ImportSpecifier") continue;
        const imported =
          specifier.imported?.type === "StringLiteral"
            ? specifier.imported.value
            : specifier.imported?.name;
        if (imported === "defineCollection") {
          defineCollections.add(specifier.local.name);
        }
      }
    }
    if (
      (statement?.type === "ExportAllDeclaration" ||
        statement?.type === "ExportNamedDeclaration") &&
      statement.source?.value === MORPH_SDK_ASTRO
    ) {
      return unproven(`re-exports from "${MORPH_SDK_ASTRO}".`);
    }
  }

  const collections: string[] = [];
  const loaderCalls: Record<string, number> = {};
  /** Bindings holding a proven `defineCollection({ loader: morphLoader() })`. */
  const provenBindings = new Set<string>();
  let refusal: AstroCollectionLoaders | null = null;

  /** `ancestors` is the chain of nodes above `node`, nearest last. */
  const visit = (node: any, ancestors: readonly any[]): void => {
    if (refusal) return;
    if (
      (node.type === "CallExpression" || node.type === "ImportExpression") &&
      (node.callee?.type === "Import" || node.type === "ImportExpression")
    ) {
      const specifier = node.arguments?.[0] ?? node.source;
      if (
        specifier?.type !== "StringLiteral" ||
        specifier.value === MORPH_SDK_ASTRO
      ) {
        refusal = unproven(
          "imports a module dynamically, so its use of morphLoader cannot be read.",
        );
        return;
      }
    }
    if (node.type === "Identifier" && loaders.has(node.name)) {
      const parent = ancestors[ancestors.length - 1];
      const isImport =
        parent?.type === "ImportSpecifier" ||
        // A property or member named like the import is not a reference.
        (parent?.type === "ObjectProperty" &&
          parent.key === node &&
          !parent.computed &&
          parent.value !== node) ||
        (parent?.type === "MemberExpression" &&
          parent.property === node &&
          !parent.computed);
      if (!isImport) {
        const call = parent;
        const property = ancestors[ancestors.length - 2];
        const object = ancestors[ancestors.length - 3];
        const define = ancestors[ancestors.length - 4];
        if (
          call?.type !== "CallExpression" ||
          call.callee !== node ||
          call.arguments.length !== 1 ||
          call.arguments[0].type !== "StringLiteral"
        ) {
          refusal = unproven(
            "uses morphLoader in a form whose collection cannot be read.",
          );
          return;
        }
        if (
          propertyName(property) !== "loader" ||
          property.value !== call ||
          object?.type !== "ObjectExpression" ||
          define?.type !== "CallExpression" ||
          define.arguments[0] !== object ||
          define.callee?.type !== "Identifier" ||
          !defineCollections.has(define.callee.name)
        ) {
          refusal = unproven(
            "calls morphLoader somewhere other than the loader of a defineCollection({ ... }).",
          );
          return;
        }
        for (const member of object.properties) {
          const name = propertyName(member);
          if (name === null) {
            refusal = unproven(
              `defines the "${call.arguments[0].value}" collection with a spread or computed member, which could hold a schema.`,
            );
            return;
          }
          if (name === "schema") {
            refusal = {
              ok: false,
              code: COLLECTION_SCHEMA_DUPLICATE,
              message: `${COLLECTION_SCHEMA_DUPLICATE}: ${path} gives the "${call.arguments[0].value}" collection a schema beside morphLoader. Remove the schema; its fields are defined in src/morph/collections.ts.`,
            };
            return;
          }
        }
        const name = String(call.arguments[0].value);
        // What the definition is given to. Its result is the collection as
        // it stands only when it is a member's value or a binding's whole
        // value: spread into another object, passed on or read from, a
        // schema could be put beside the loader after all.
        const holder = ancestors[ancestors.length - 5];
        if (
          holder?.type === "ObjectProperty" &&
          holder.value === define &&
          !holder.computed
        ) {
          // A member of an object literal.
        } else if (
          holder?.type === "VariableDeclarator" &&
          holder.init === define &&
          holder.id?.type === "Identifier"
        ) {
          provenBindings.add(holder.id.name);
        } else {
          refusal = unproven(
            `wraps the definition of the "${name}" collection in another expression, which could put a schema beside morphLoader.`,
          );
          return;
        }
        if (!collections.includes(name)) collections.push(name);
        loaderCalls[name] = (loaderCalls[name] ?? 0) + 1;
      }
    }
    const next = [...ancestors, node];
    for (const key of Object.keys(node)) {
      if (SKIPPED_KEYS.has(key)) continue;
      const value = node[key];
      if (Array.isArray(value)) {
        for (const child of value) if (isNode(child)) visit(child, next);
      } else if (isNode(value)) {
        visit(value, next);
      }
    }
  };
  if (isNode(program)) visit(program, []);
  // A binding holding a proven definition is used only as a member's value
  // (or exported): never spread, read from, passed on or assigned to.
  const visitBindings = (node: any, parent: any): void => {
    if (refusal) return;
    if (node.type === "Identifier" && provenBindings.has(node.name)) {
      const allowed =
        (parent?.type === "VariableDeclarator" && parent.id === node) ||
        (parent?.type === "ObjectProperty" &&
          !parent.computed &&
          (parent.value === node || parent.key === node)) ||
        parent?.type === "ExportSpecifier" ||
        (parent?.type === "MemberExpression" &&
          parent.property === node &&
          !parent.computed);
      if (!allowed) {
        refusal = unproven(
          `uses "${node.name}", a collection loaded with morphLoader, in a form that could put a schema beside the loader.`,
        );
        return;
      }
    }
    for (const key of Object.keys(node)) {
      if (SKIPPED_KEYS.has(key)) continue;
      const value = node[key];
      if (Array.isArray(value)) {
        for (const child of value) if (isNode(child)) visitBindings(child, node);
      } else if (isNode(value)) {
        visitBindings(value, node);
      }
    }
  };
  if (!refusal && provenBindings.size > 0 && isNode(program)) {
    visitBindings(program, null);
  }
  return refusal ?? { ok: true, collections, loaderCalls };
}

/**
 * The content of `COLLECTIONS_SCHEMA_FILE`: each validly declared
 * collection's field types, from the text of the source's
 * `src/morph/collections.ts` (null when it has none). Types only: `min`,
 * `max` and the like are the admin form's to check, not a build's, so a value
 * saved under an older bound is not judged again.
 */
export function collectionsSchemaFileContent(
  declarationSource: string | null | undefined,
): string {
  const collections: Record<
    string,
    {
      fields: Record<
        string,
        { type: string; fields?: Record<string, { type: string }> }
      >;
    }
  > = {};
  for (const declared of parseCollectionsDeclaration(declarationSource)
    .collections) {
    if (declared.status !== "valid") continue;
    const fields: (typeof collections)[string]["fields"] = {};
    for (const [name, field] of Object.entries(declared.declaration.fields)) {
      fields[name] =
        field.type === "array"
          ? {
              type: "array",
              ...(field.fields
                ? {
                    fields: Object.fromEntries(
                      Object.entries(field.fields).map(([row, definition]) => [
                        row,
                        { type: definition.type },
                      ]),
                    ),
                  }
                : {}),
            }
          : { type: field.type };
    }
    collections[declared.key] = { fields };
  }
  return JSON.stringify({ collections });
}

/**
 * Source of `async function collectionSchemas()`, for the integrations Morph
 * writes into a build's and a Live Preview's workspace: each declared
 * collection's zod schema for its loader, from `COLLECTIONS_SCHEMA_FILE`
 * under `rootExpression` (an expression of the generated module; it also
 * imports `fs` and `path`).
 *
 * Types only, every field optional (a collection has no required field). A
 * list's rows keep their declared members, as the projection does
 * (`projectCollectionEntries`). `keepUndeclared` keeps an entry's members the
 * file does not name: a Live Preview's file can be older than the content it
 * is read with for a moment, and must not drop a field declared since.
 */
export function astroCollectionSchemasSource(
  rootExpression: string,
  options: Readonly<{ keepUndeclared?: boolean }> = {},
): string {
  return `async function collectionSchemas() {
  let declared;
  try {
    declared = JSON.parse(fs.readFileSync(path.join(${rootExpression}, ${JSON.stringify(COLLECTIONS_SCHEMA_FILE)}), "utf8")).collections;
  } catch {
    return {};
  }
  if (!declared || typeof declared !== "object") return {};
  const { z } = await import("astro/zod");
  const keepUndeclared = ${options.keepUndeclared ? "true" : "false"};
  const scalar = (type) =>
    type === "number" ? z.number()
      : type === "boolean" ? z.boolean()
        : type === "text" || type === "textarea" || type === "url" || type === "select" || type === "richtext" || type === "color" || type === "date" ? z.string()
          : z.unknown();
  const loose = (shape) => (z.looseObject ? z.looseObject(shape) : z.object(shape).passthrough());
  const fieldsOf = (fields) => {
    const shape = {};
    for (const [name, field] of Object.entries(fields || {})) {
      const value = field.type === "array"
        ? z.array(field.fields ? z.object(fieldsOf(field.fields)) : z.unknown())
        : scalar(field.type);
      shape[name] = value.nullish();
    }
    return shape;
  };
  const schemas = {};
  for (const [name, collection] of Object.entries(declared)) {
    const shape = fieldsOf(collection && collection.fields);
    schemas[name] = keepUndeclared ? loose(shape) : z.object(shape);
  }
  return schemas;
}`;
}
