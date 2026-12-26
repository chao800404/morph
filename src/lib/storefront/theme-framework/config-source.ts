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
 *
 * Only object literals are read: a proxy passed through a variable or a
 * spread (`server: sharedServer`) is not detected, which costs only the
 * warning, never a refusal.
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

/**
 * What a call of an import's default export passes as the named option:
 *
 * - `declared`: its object-literal argument has the option as a property;
 * - `unverifiable`: the argument is not a plain object literal (a variable,
 *   a spread, a computed key), so Morph cannot say whether it names the
 *   option;
 * - `absent`: every such call passes a literal without it, or the config does
 *   not call that import.
 *
 * Scoped to the calls whose callee is the default import from `moduleName`,
 * under the local name the config gave it, so another plugin's option of the
 * same name is not this one's.
 */
export type CallOptionReading = "declared" | "unverifiable" | "absent";

function unwrapExpression(node: Node): Node {
  let current = node;
  while (
    current.type === "TSAsExpression" ||
    current.type === "TSSatisfiesExpression" ||
    current.type === "ParenthesizedExpression" ||
    current.type === "TSNonNullExpression"
  ) {
    current = current.expression;
  }
  return current;
}

export function defaultImportCallDeclaresOption(
  source: string,
  moduleName: string,
  option: string,
): CallOptionReading {
  const program = parseConfig(source);
  if (!program || program.type !== "Program") return "absent";
  const locals = new Set<string>();
  for (const statement of program.body) {
    if (
      statement.type !== "ImportDeclaration" ||
      statement.source.value !== moduleName
    ) {
      continue;
    }
    for (const specifier of statement.specifiers) {
      if (specifier.type === "ImportDefaultSpecifier") {
        locals.add(specifier.local.name);
      } else if (
        specifier.type === "ImportSpecifier" &&
        (specifier.imported.type === "Identifier"
          ? specifier.imported.name
          : specifier.imported.value) === "default"
      ) {
        locals.add(specifier.local.name);
      }
    }
  }
  if (locals.size === 0) return "absent";

  let result: CallOptionReading = "absent";
  visit(program, (node) => {
    if (node.type !== "CallExpression") return;
    const callee = unwrapExpression(node.callee);
    if (callee.type !== "Identifier" || !locals.has(callee.name)) return;
    const first = node.arguments[0];
    if (first === undefined) return;
    const argument = unwrapExpression(first);
    if (argument.type !== "ObjectExpression") {
      if (result !== "declared") result = "unverifiable";
      return;
    }
    for (const property of argument.properties) {
      if (property.type === "SpreadElement") {
        if (result !== "declared") result = "unverifiable";
        continue;
      }
      let key: string | null;
      if (property.computed) {
        key = property.key.type === "StringLiteral" ? property.key.value : null;
        if (key === null) {
          if (result !== "declared") result = "unverifiable";
          continue;
        }
      } else {
        key = propertyKey(property);
      }
      if (key === option) result = "declared";
    }
  });
  return result;
}

/** A hint for a missing Wrangler file only. The loader still has to observe
 * and approve the actual Cloudflare calls in both preview and build. */
export function callsCloudflarePlugin(source: string): boolean {
  const program = parseConfig(source);
  if (program?.type !== "Program") return false;
  const namespaces = new Set<string>();
  const names = new Set<string>();
  for (const node of program.body) {
    if (
      node.type !== "ImportDeclaration" ||
      node.importKind === "type" ||
      node.source.value !== "@cloudflare/vite-plugin"
    )
      continue;
    for (const spec of node.specifiers) {
      if (spec.type === "ImportNamespaceSpecifier")
        namespaces.add(spec.local.name);
      if (
        spec.type === "ImportSpecifier" &&
        spec.importKind !== "type" &&
        spec.imported.type === "Identifier" &&
        spec.imported.name === "cloudflare"
      )
        names.add(spec.local.name);
    }
  }
  let found = false;
  visit(program, (node) => {
    if (
      node.type === "CallExpression" &&
      ((node.callee.type === "Identifier" && names.has(node.callee.name)) ||
        (node.callee.type === "MemberExpression" &&
          !node.callee.computed &&
          node.callee.object.type === "Identifier" &&
          namespaces.has(node.callee.object.name) &&
          node.callee.property.type === "Identifier" &&
          node.callee.property.name === "cloudflare"))
    )
      found = true;
  });
  return found;
}
