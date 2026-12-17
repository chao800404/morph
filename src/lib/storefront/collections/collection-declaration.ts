import {
  parseThemeDeclarationAst,
  readStaticLiteral,
} from "@/lib/storefront/ast/theme-content-fields-source";
import {
  themeContentFieldDefinitionSchema,
  type ThemeContentFieldDefinition,
} from "@/lib/storefront/theme-content-capabilities";

/**
 * Where a Theme declares its content collections (collections v1 design, §2).
 *
 * One named export holding literal data:
 *
 * ```ts
 * export const collections = {
 *   cases: {
 *     label: "案例",
 *     path: "/works/[slug]",
 *     fields: { title: { type: "text", label: "標題" } },
 *   },
 * };
 * ```
 *
 * The file is only parsed, with the same literal reader the component
 * `contentFields` declaration uses; nothing here imports or runs it. Its
 * name deliberately does not end in `.fields.ts`, which would make it a
 * component sidecar (`isContentFieldsSidecarPath`).
 */
export const COLLECTIONS_DECLARATION_PATH = "src/morph/collections.ts";
export const COLLECTIONS_DECLARATION_EXPORT = "collections";

const MAX_DECLARATION_BYTES = 512 * 1024;
export const MAX_DECLARED_COLLECTIONS = 50;
export const MAX_COLLECTION_FIELDS = 100;

const COLLECTION_KEY = /^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/;
const FIELD_KEY = /^[a-zA-Z][a-zA-Z0-9_]{0,63}$/;
const COLLECTION_PROPERTIES = new Set(["label", "path", "fields"]);
/** `path` names where one item is shown: a site path with one `[slug]`. */
const COLLECTION_PATH =
  /^\/(?:[A-Za-z0-9._~-]+\/)*\[slug\](?:\/[A-Za-z0-9._~-]+)*$/;

export function isCollectionKey(value: string): boolean {
  return COLLECTION_KEY.test(value);
}

/** One collection as its declaration states it, validated. */
export type CollectionDeclaration = Readonly<{
  key: string;
  label: string;
  /** Optional: lets the admin open one item in Live Preview. */
  path?: string;
  fields: Readonly<Record<string, ThemeContentFieldDefinition>>;
}>;

export type DeclaredCollection =
  | Readonly<{
      key: string;
      status: "valid";
      declaration: CollectionDeclaration;
    }>
  | Readonly<{
      key: string;
      status: "invalid";
      diagnostics: readonly string[];
    }>;

export type CollectionsDeclarationFileError = Readonly<{
  message: string;
  /** 1-based, where the parser stopped; absent when it is not a position. */
  line?: number;
  /** 1-based. */
  column?: number;
}>;

/**
 * What the declaration file says.
 *
 * - `absent`: the Theme has no such file; it declares no collection.
 * - `invalid`: the file as a whole could not be understood (a syntax error,
 *   no `collections` export, a member that is not literal data). No
 *   collection can be told from it, so none is listed from it.
 * - `valid`: the file was read. Each collection is judged on its own: one
 *   whose definition is wrong is `invalid` and the others are unaffected.
 */
export type CollectionsDeclarationResult =
  | Readonly<{ file: "absent"; collections: readonly [] }>
  | Readonly<{
      file: "invalid";
      error: CollectionsDeclarationFileError;
      collections: readonly [];
    }>
  | Readonly<{ file: "valid"; collections: readonly DeclaredCollection[] }>;

/* The AST is Babel's; typed loosely as the sibling parser does. */
/* eslint-disable @typescript-eslint/no-explicit-any */

function unwrap(node: any): any {
  let current = node;
  while (
    current &&
    (current.type === "TSAsExpression" ||
      current.type === "TSSatisfiesExpression" ||
      current.type === "TSNonNullExpression")
  ) {
    current = current.expression;
  }
  return current;
}

function propertyKey(property: any): string | null {
  if (property?.type !== "ObjectProperty" || property.computed) return null;
  if (property.key?.type === "Identifier") return property.key.name;
  if (property.key?.type === "StringLiteral") return property.key.value;
  return null;
}

function findCollectionsInitializer(ast: any): any | null | undefined {
  for (const statement of ast.program.body ?? []) {
    const declaration =
      statement.type === "ExportNamedDeclaration"
        ? statement.declaration
        : null;
    if (declaration?.type !== "VariableDeclaration") continue;
    for (const declarator of declaration.declarations ?? []) {
      if (
        declarator.id?.type === "Identifier" &&
        declarator.id.name === COLLECTIONS_DECLARATION_EXPORT
      ) {
        return declarator.init ?? null;
      }
    }
  }
  return undefined;
}

/**
 * A key written twice anywhere inside `node`, as a path, or null.
 *
 * The literal reader keeps the last of two equal keys, as JavaScript does,
 * so a duplicate would silently drop a declaration the author can still see
 * in the file.
 */
function duplicateKeyPath(node: any, path: string): string | null {
  const value = unwrap(node);
  if (value?.type === "ArrayExpression") {
    for (const [index, element] of (value.elements ?? []).entries()) {
      const found = duplicateKeyPath(element, `${path}[${index}]`);
      if (found) return found;
    }
    return null;
  }
  if (value?.type !== "ObjectExpression") return null;
  const seen = new Set<string>();
  for (const property of value.properties ?? []) {
    const key = propertyKey(property);
    if (key === null) continue;
    const here = path ? `${path}.${key}` : key;
    if (seen.has(key)) return here;
    seen.add(key);
    const found = duplicateKeyPath(property.value, here);
    if (found) return found;
  }
  return null;
}

function readCollection(key: string, node: any): DeclaredCollection {
  const invalid = (...diagnostics: string[]): DeclaredCollection => ({
    key,
    status: "invalid",
    diagnostics,
  });

  const duplicate = duplicateKeyPath(node, "");
  if (duplicate) {
    return invalid(`"${duplicate}" is declared more than once.`);
  }
  const literal = readStaticLiteral(node);
  if (
    !literal.ok ||
    typeof literal.value !== "object" ||
    literal.value === null ||
    Array.isArray(literal.value)
  ) {
    return invalid(
      "集合必須是靜態的物件字面值：不能使用變數、函式呼叫或展開。",
    );
  }
  const value = literal.value as Record<string, unknown>;
  const diagnostics: string[] = [];

  for (const property of Object.keys(value)) {
    if (!COLLECTION_PROPERTIES.has(property)) {
      diagnostics.push(
        `未知的屬性「${property}」。集合只有 label、path 與 fields。`,
      );
    }
  }

  const label = typeof value.label === "string" ? value.label.trim() : "";
  if (!label || label.length > 80) {
    diagnostics.push("label 必須是 1 到 80 個字元的文字。");
  }

  let path: string | undefined;
  if (value.path !== undefined) {
    if (
      typeof value.path !== "string" ||
      value.path.length > 200 ||
      !COLLECTION_PATH.test(value.path)
    ) {
      diagnostics.push(
        "path 必須是含有一個 [slug] 區段的網站路徑，例如 /works/[slug]。",
      );
    } else {
      path = value.path;
    }
  }

  const fields: Record<string, ThemeContentFieldDefinition> = {};
  const declared = value.fields;
  if (
    typeof declared !== "object" ||
    declared === null ||
    Array.isArray(declared)
  ) {
    diagnostics.push("fields 必須是欄位定義的物件。");
  } else {
    const entries = Object.entries(declared as Record<string, unknown>);
    if (entries.length === 0) {
      diagnostics.push("fields 至少要宣告一個欄位。");
    }
    if (entries.length > MAX_COLLECTION_FIELDS) {
      diagnostics.push(`fields 宣告的欄位超過 ${MAX_COLLECTION_FIELDS} 個。`);
    }
    for (const [fieldKey, definition] of entries) {
      if (!FIELD_KEY.test(fieldKey)) {
        diagnostics.push(`欄位名稱無效：「${fieldKey}」。`);
        continue;
      }
      const parsed = themeContentFieldDefinitionSchema.safeParse(definition);
      if (!parsed.success) {
        const reason = parsed.error.issues[0]?.message;
        diagnostics.push(
          `欄位「${fieldKey}」的定義無效${reason ? `：${reason}` : ""}。`,
        );
        continue;
      }
      // `of` names the component that renders one row. A collection has no
      // such component, so its rows must be declared here.
      if (parsed.data.type === "array" && !parsed.data.fields) {
        diagnostics.push(
          `欄位「${fieldKey}」：集合的清單要用 fields 宣告列欄位，不能用 of。`,
        );
        continue;
      }
      fields[fieldKey] = parsed.data;
    }
  }

  // Unlike a component's contentFields, a wrong field is not dropped: an
  // item is the only copy of its data, and a form missing one of its fields
  // would look complete.
  if (diagnostics.length > 0) return invalid(...diagnostics);
  return {
    key,
    status: "valid",
    declaration: { key, label, ...(path ? { path } : {}), fields },
  };
}

function fileError(error: unknown): CollectionsDeclarationFileError {
  const message = error instanceof Error ? error.message : "無法解析這個檔案。";
  const loc = (error as { loc?: { line?: unknown; column?: unknown } } | null)
    ?.loc;
  return {
    message,
    ...(typeof loc?.line === "number" ? { line: loc.line } : {}),
    // Babel's column is 0-based.
    ...(typeof loc?.column === "number" ? { column: loc.column + 1 } : {}),
  };
}

const invalidFile = (
  error: CollectionsDeclarationFileError,
): CollectionsDeclarationResult => ({
  file: "invalid",
  error,
  collections: [],
});

/**
 * Reads `src/morph/collections.ts`. `source` is the file's text; null or
 * undefined when the Theme has no such file.
 */
export function parseCollectionsDeclaration(
  source: string | null | undefined,
): CollectionsDeclarationResult {
  if (source === null || source === undefined) {
    return { file: "absent", collections: [] };
  }
  if (source.length > MAX_DECLARATION_BYTES) {
    return invalidFile({
      message: `${COLLECTIONS_DECLARATION_PATH} 太大，無法讀取。`,
    });
  }

  let ast: any;
  try {
    ast = parseThemeDeclarationAst(source);
  } catch (error) {
    return invalidFile(fileError(error));
  }

  const initializer = unwrap(findCollectionsInitializer(ast));
  if (initializer === undefined || initializer === null) {
    return invalidFile({
      message: `${COLLECTIONS_DECLARATION_PATH} 必須宣告 "export const ${COLLECTIONS_DECLARATION_EXPORT} = { ... }"。`,
    });
  }
  const at = (node: any) => ({
    ...(typeof node?.loc?.start?.line === "number"
      ? { line: node.loc.start.line as number }
      : {}),
    ...(typeof node?.loc?.start?.column === "number"
      ? { column: (node.loc.start.column as number) + 1 }
      : {}),
  });
  if (initializer.type !== "ObjectExpression") {
    return invalidFile({
      message: `"${COLLECTIONS_DECLARATION_EXPORT}" 必須是靜態的物件字面值。`,
      ...at(initializer),
    });
  }
  const properties: any[] = initializer.properties ?? [];
  if (properties.length > MAX_DECLARED_COLLECTIONS) {
    return invalidFile({
      message: `"${COLLECTIONS_DECLARATION_EXPORT}" 宣告的集合超過 ${MAX_DECLARED_COLLECTIONS} 個。`,
      ...at(initializer),
    });
  }

  // A member that is not `key: value` (a spread, a computed key, a method)
  // hides which collections exist, so the whole file cannot be trusted.
  const keyed: Array<{ key: string; node: any }> = [];
  for (const property of properties) {
    const key = propertyKey(property);
    if (key === null) {
      return invalidFile({
        message: `"${COLLECTIONS_DECLARATION_EXPORT}" 只能包含 "name: { ... }" 形式的項目。`,
        ...at(property),
      });
    }
    keyed.push({ key, node: property.value });
  }

  const counts = new Map<string, number>();
  for (const { key } of keyed) counts.set(key, (counts.get(key) ?? 0) + 1);

  const collections: DeclaredCollection[] = [];
  const listed = new Set<string>();
  for (const { key, node } of keyed) {
    if (listed.has(key)) continue;
    listed.add(key);
    if (!COLLECTION_KEY.test(key)) {
      collections.push({
        key,
        status: "invalid",
        diagnostics: [
          `集合名稱「${key}」無效。請使用英文字母、數字、"-" 與 "_"，並以字母開頭。`,
        ],
      });
      continue;
    }
    if ((counts.get(key) ?? 0) > 1) {
      collections.push({
        key,
        status: "invalid",
        diagnostics: [`集合「${key}」被宣告了不只一次。`],
      });
      continue;
    }
    collections.push(readCollection(key, node));
  }
  return { file: "valid", collections };
}

/** The validated declaration of `key`, or null. */
export function declaredCollection(
  result: CollectionsDeclarationResult,
  key: string,
): DeclaredCollection | null {
  return result.collections.find((entry) => entry.key === key) ?? null;
}
