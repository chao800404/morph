import { parse } from "@babel/parser";
import type { Node, ObjectMethod, ObjectProperty } from "@babel/types";

/**
 * Read the configuration a theme writes through its AST, not its text.
 *
 * The earlier checks matched `configPath:` (and the adapter options a preview
 * does not carry) against the whole source string. A comment or a string
 * literal could therefore refuse a build or produce a warning about an option
 * that was never passed. Parsing the config removes both false positives. A
 * source that does not parse is not treated as declaring the option; the build
 * itself will report the syntax error.
 */
function parseConfig(source: string): Node | null {
  try {
    return parse(source, {
      sourceType: "module",
      plugins: ["typescript"],
    }).program;
  } catch {
    return null;
  }
}

function visit(value: unknown, visitNode: (node: Node) => void): void {
  if (Array.isArray(value)) {
    for (const item of value) visit(item, visitNode);
    return;
  }
  if (!value || typeof value !== "object") return;
  if (typeof (value as { type?: unknown }).type === "string") {
    visitNode(value as Node);
  }
  for (const [key, child] of Object.entries(value)) {
    if (
      key === "loc" ||
      key === "start" ||
      key === "end" ||
      key === "extra" ||
      key === "range" ||
      key === "comments" ||
      key.endsWith("Comments")
    ) {
      continue;
    }
    visit(child, visitNode);
  }
}

function propertyKey(node: ObjectProperty | ObjectMethod): string | null {
  if (node.computed) return null;
  if (node.key.type === "Identifier") return node.key.name;
  if (node.key.type === "StringLiteral") return node.key.value;
  return null;
}

/**
 * Which of the named options the config declares as object properties, in the
 * caller's order. Values, imports and execution are not inspected: this is the
 * same bounded reading the checks need, without treating comments as code.
 */
export function configDeclaresOptions(
  source: string,
  options: readonly string[],
): readonly string[] {
  const program = parseConfig(source);
  if (!program) return [];
  const declared = new Set<string>();
  visit(program, (node) => {
    if (node.type !== "ObjectProperty") return;
    const key = propertyKey(node);
    if (key !== null && options.includes(key)) declared.add(key);
  });
  return options.filter((option) => declared.has(option));
}

export type ViteProxyOption = "server.proxy" | "preview.proxy";

/**
 * Whether the config declares Vite's `server.proxy` or `preview.proxy` as an
 * object option. Only an object property named `proxy` inside an object
 * property named `server` or `preview` counts; a comment or a string does not.
 */
export function configDeclaresViteProxy(
  source: string,
): readonly ViteProxyOption[] {
  const program = parseConfig(source);
  if (!program) return [];
  const declared = new Set<ViteProxyOption>();
  visit(program, (node) => {
    if (node.type !== "ObjectProperty") return;
    const key = propertyKey(node);
    if (key !== "server" && key !== "preview") return;
    if (node.value.type !== "ObjectExpression") return;
    const hasProxy = node.value.properties.some(
      (property) =>
        (property.type === "ObjectProperty" ||
          property.type === "ObjectMethod") &&
        propertyKey(property) === "proxy",
    );
    if (hasProxy) {
      declared.add(key === "server" ? "server.proxy" : "preview.proxy");
    }
  });
  return [...declared];
}
