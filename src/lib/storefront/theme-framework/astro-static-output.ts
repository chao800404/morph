import { parse } from "@babel/parser";
import type { Node } from "@babel/types";

function literalOptions(value: Node | undefined, keys: string[]) {
  if (value?.type !== "ObjectExpression") return null;
  const options = new Map<string, Node>();
  for (const prop of value.properties) {
    if (
      prop.type !== "ObjectProperty" ||
      prop.computed ||
      prop.shorthand ||
      prop.value.type === "AssignmentPattern" ||
      prop.value.type === "ArrayPattern" ||
      prop.value.type === "ObjectPattern" ||
      prop.value.type === "RestElement"
    )
      return null;
    const key =
      prop.key.type === "Identifier"
        ? prop.key.name
        : prop.key.type === "StringLiteral"
          ? prop.key.value
          : null;
    if (!key || !keys.includes(key) || options.has(key)) return null;
    options.set(key, prop.value);
  }
  return options;
}

function off(node?: Node) {
  return !node || (node.type === "BooleanLiteral" && !node.value);
}

/** Only a literal, adapter-backed configuration can opt in to assets-only
 * collection. Other builds still have to prove a complete Worker artifact. */
export function staticAstroConfig(
  files: readonly { path: string; content: string }[],
): boolean {
  const configs = files.filter((file) =>
    /^astro\.config\.[^/]+$/.test(file.path),
  );
  if (
    configs.length !== 1 ||
    !/^astro\.config\.(?:m?[jt]s)$/.test(configs[0]!.path)
  )
    return false;
  try {
    const { body } = parse(configs[0]!.content, {
      sourceType: "module",
    }).program;
    if (body.length !== 3) return false;
    let adapter: string | undefined;
    let define: string | undefined;
    for (const decl of body.slice(0, 2)) {
      if (decl.type !== "ImportDeclaration" || decl.specifiers.length !== 1)
        return false;
      const spec = decl.specifiers[0]!;
      if (
        decl.source.value === "@astrojs/cloudflare" &&
        spec.type === "ImportDefaultSpecifier"
      ) {
        adapter = spec.local.name;
      } else if (
        decl.source.value === "astro/config" &&
        spec.type === "ImportSpecifier" &&
        spec.imported.type === "Identifier" &&
        spec.imported.name === "defineConfig"
      ) {
        define = spec.local.name;
      } else return false;
    }
    const statement = body[2];
    if (!adapter || !define || statement?.type !== "ExportDefaultDeclaration")
      return false;
    const call = statement.declaration;
    if (
      call.type !== "CallExpression" ||
      call.callee.type !== "Identifier" ||
      call.callee.name !== define ||
      call.arguments.length !== 1
    )
      return false;
    const config = literalOptions(call.arguments[0], [
      "output",
      "adapter",
      "session",
      "devToolbar",
      "telemetry",
    ]);
    if (!config || !off(config.get("session")) || !off(config.get("telemetry")))
      return false;
    const toolbar = config.get("devToolbar");
    if (toolbar) {
      const value = literalOptions(toolbar, ["enabled"]);
      if (!value || !off(value.get("enabled"))) return false;
    }
    const output = config.get("output");
    if (
      output &&
      (output.type !== "StringLiteral" || output.value !== "static")
    )
      return false;
    const cf = config.get("adapter");
    if (
      cf?.type !== "CallExpression" ||
      cf.callee.type !== "Identifier" ||
      cf.callee.name !== adapter ||
      cf.arguments.length > 1
    )
      return false;
    if (!cf.arguments.length) return true;
    const opts = literalOptions(cf.arguments[0], [
      "imageService",
      "inspectorPort",
      "remoteBindings",
    ]);
    if (
      !opts ||
      !off(opts.get("inspectorPort")) ||
      !off(opts.get("remoteBindings"))
    )
      return false;
    const image = opts.get("imageService");
    return (
      !image ||
      (image.type === "StringLiteral" &&
        ["passthrough", "compile"].includes(image.value))
    );
  } catch {
    return false;
  }
}
