import { parse } from "@babel/parser";
import type { Node } from "@babel/types";
import { literalOptions } from "./literal-config";

// A Serwist plugin can run an independent Vite library build. Record that
// graph using the same post hooks as ?worker. Unknown layouts get no proof.
export function instrumentServiceWorker(
  path: string,
  source: string,
  nonce: string,
  allowedPackages: readonly string[],
) {
  if (
    !/^(?:[\w.-]+\/)*[\w.-]+\.[cm]?[jt]s$/.test(path) ||
    !source.includes("@serwist/build") ||
    !source.includes("injectManifest") ||
    source.includes("__morphWorkerProof")
  )
    return source;
  try {
    const body = parse(source, {
      sourceType: "module",
      plugins: ["typescript"],
    }).program.body;
    const bindings = new Set<string>();
    for (const stmt of body)
      if (
        stmt.type === "ImportDeclaration" &&
        stmt.source.value === "vite" &&
        stmt.importKind !== "type"
      ) {
        for (const spec of stmt.specifiers)
          if (
            spec.type === "ImportSpecifier" &&
            spec.importKind !== "type" &&
            spec.imported.type === "Identifier" &&
            spec.imported.name === "build"
          )
            bindings.add(spec.local.name);
      }
    if (!bindings.size) return source;
    const positions: number[] = [];
    const stack: Node[] = [...body];
    while (stack.length) {
      const n = stack.pop()!;
      if (
        n.type === "CallExpression" &&
        n.callee.type === "Identifier" &&
        bindings.has(n.callee.name) &&
        n.arguments.length === 1
      ) {
        const arg = n.arguments[0];
        const options = literalOptions(arg, [
          "root",
          "configFile",
          "define",
          "build",
          "logLevel",
        ]);
        const config = options?.get("configFile"),
          build = options?.get("build");
        if (
          config?.type === "BooleanLiteral" &&
          !config.value &&
          build?.type === "ObjectExpression" &&
          arg?.start != null
        )
          positions.push(arg.start + 1);
      }
      for (const child of Object.values(n))
        for (const v of Array.isArray(child) ? child : [child])
          if (v && typeof v === "object" && typeof v.type === "string")
            stack.push(v);
    }
    if (positions.length !== 1) return source;
    const at = positions[0]!;
    const prefix = "../".repeat(path.split("/").length - 1) || "./";
    const args = JSON.stringify({ nonce, scope: "worker", allowedPackages });
    return (
      'import __morphWorkerProof from "' +
      prefix +
      '.morph/native-resolution.mjs";\n' +
      source.slice(0, at) +
      "plugins:[__morphWorkerProof({workspaceRoot:process.cwd(),..." +
      args +
      "})]," +
      source.slice(at)
    );
  } catch {
    return source;
  }
}

// Only canonical data is allowed to replace the single placeholder. Restore
// the original token and compare the full chunk against its recorded digest.
export function beforePrecache(
  code: string,
  at: number | undefined,
  length: number | undefined,
) {
  const token = "self.__SW_MANIFEST";
  if (
    at === undefined ||
    length === undefined ||
    !Number.isSafeInteger(at) ||
    !Number.isSafeInteger(length) ||
    at < 0 ||
    length < at + token.length
  )
    return null;
  const end = code.length - (length - at - token.length);
  if (end <= at) return null;
  const raw = code.slice(at, end);
  try {
    const entries: unknown = JSON.parse(raw);
    if (
      !Array.isArray(entries) ||
      !entries.every(
        (e) =>
          e &&
          typeof e === "object" &&
          !Array.isArray(e) &&
          Object.keys(e).every((k) => k === "url" || k === "revision") &&
          typeof e.url === "string" &&
          (typeof e.revision === "string" || e.revision === null),
      ) ||
      JSON.stringify(entries) !== raw
    )
      return null;
    return code.slice(0, at) + token + code.slice(end);
  } catch {
    return null;
  }
}
