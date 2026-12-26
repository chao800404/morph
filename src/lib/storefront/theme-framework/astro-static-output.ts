import { parse } from "@babel/parser";
import type { Node } from "@babel/types";

import {
  literalOptions,
  runtimeValue,
  singleRuntimeImport,
} from "./literal-config";

function off(node?: Node) {
  return !node || (node.type === "BooleanLiteral" && !node.value);
}

/** Astro's own reading of the export (core/routing/prerender.js). */
const ON_DEMAND = /^\s*export\s+const\s+prerender\s*=\s*false;?/m;

/**
 * Whether a file of `src/pages` asks to be rendered on demand. With one, a
 * project with an adapter builds a Worker under `output: "static"` too.
 */
export const astroRendersOnDemand = ({
  path,
  content,
}: {
  path: string;
  content: string;
}) =>
  path.startsWith("src/pages/") &&
  !path.split("/").some((segment) => segment.startsWith("_")) &&
  ON_DEMAND.test(content);

/** Only a literal, adapter-backed configuration whose every page is
 * prerendered can opt in to assets-only collection. Other builds still have
 * to prove a complete Worker artifact. */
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
  if (files.some(astroRendersOnDemand)) return false;
  try {
    const { program } = parse(configs[0]!.content, {
      sourceType: "module",
      plugins: configs[0]!.path.endsWith("ts") ? ["typescript"] : [],
    });
    const body = program.body.filter(
      (node) => node.type !== "ImportDeclaration" || node.importKind !== "type",
    );
    if (body.length !== 3) return false;
    let adapter: string | undefined;
    let define: string | undefined;
    for (const decl of body.slice(0, 2)) {
      if (decl.type !== "ImportDeclaration") return false;
      const spec = singleRuntimeImport(decl);
      if (!spec) return false;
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
    const call = runtimeValue(statement.declaration);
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
