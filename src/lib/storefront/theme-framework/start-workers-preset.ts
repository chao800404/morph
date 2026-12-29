import { parse } from "@babel/parser";
import type { Node } from "@babel/types";
import { literalOptions } from "./literal-config";

// Project only a literal Workers target. Never evaluate the author's config
// in Core or silently discard other Nitro plugins, hooks or bindings.
export function startWorkersPreset(
  files: ReadonlyMap<string, string>,
  previewPlugin?: string,
) {
  if ([...files.keys()].some((path) => /^(?:server|\.nitro)\//.test(path)))
    return null;
  if (
    [
      "wrangler.toml",
      "wrangler.json",
      "wrangler.jsonc",
      "cloudflare.config.ts",
    ].some((path) => files.has(path)) ||
    [...files.keys()].some((path) => /^nitro\.config\./.test(path))
  )
    return null;
  const configs = [...files.keys()].filter((path) =>
    /^vite\.config\.(?:ts|js|mjs)$/.test(path),
  );
  const path = configs[0];
  if (!path || configs.length !== 1) return null;
  const source = files.get(path)!;
  if (!source.includes("nitro/vite")) return null;
  try {
    const manifest = JSON.parse(files.get("package.json") ?? "null");
    const has = (name: string) =>
      [manifest?.dependencies, manifest?.devDependencies].some(
        (group) => typeof group?.[name] === "string",
      );
    if (!has("nitro")) return null;
    const nativeNitro = !has("@cloudflare/vite-plugin");
    if (
      nativeNitro &&
      (!has("@tanstack/react-start") || !files.has("pnpm-lock.yaml"))
    )
      return null;
    const body = parse(source, {
      sourceType: "module",
      plugins: ["typescript"],
    }).program.body;
    let local: string | undefined,
      define: string | undefined,
      config: Node | undefined,
      from = 0,
      to = 0;
    for (const stmt of body) {
      if (stmt.type === "ImportDeclaration") {
        if (stmt.source.value === "@cloudflare/vite-plugin") return null;
        if (stmt.importKind === "type") continue;
        for (const spec of stmt.specifiers) {
          if (
            spec.type !== "ImportSpecifier" ||
            spec.importKind === "type" ||
            spec.imported.type !== "Identifier"
          )
            continue;
          if (
            stmt.source.value === "vite" &&
            spec.imported.name === "defineConfig"
          )
            define = spec.local.name;
          if (
            stmt.source.value === "nitro/vite" &&
            spec.imported.name === "nitro"
          ) {
            if (
              local ||
              stmt.specifiers.length !== 1 ||
              stmt.start == null ||
              stmt.end == null
            )
              return null;
            local = spec.local.name;
            from = stmt.start;
            to = stmt.end;
          }
        }
      }
      if (stmt.type === "ExportDefaultDeclaration") config = stmt.declaration;
    }
    if (!local || !config) return null;
    if (config.type === "Identifier") {
      const id = config.name;
      const decl = body.find(
        (s) =>
          s.type === "VariableDeclaration" &&
          s.kind === "const" &&
          s.declarations.length === 1 &&
          s.declarations[0]?.id.type === "Identifier" &&
          s.declarations[0].id.name === id,
      );
      if (decl?.type !== "VariableDeclaration" || !decl.declarations[0]?.init)
        return null;
      config = decl.declarations[0].init;
    }
    if (
      config.type === "CallExpression" &&
      config.callee.type === "Identifier" &&
      config.callee.name === define &&
      config.arguments.length === 1
    )
      config = config.arguments[0];
    const plugins = literalOptions(config, [
      "plugins",
      "resolve",
      "server",
      "build",
      "base",
      "css",
      "define",
      "optimizeDeps",
    ])?.get("plugins");
    if (plugins?.type !== "ArrayExpression") return null;
    const calls = plugins.elements.filter(
      (el) =>
        el?.type === "CallExpression" &&
        el.callee.type === "Identifier" &&
        el.callee.name === local,
    );
    const call = calls[0];
    if (
      calls.length !== 1 ||
      call?.type !== "CallExpression" ||
      call.arguments.length !== 1 ||
      call.start == null ||
      call.end == null ||
      call.start < to
    )
      return null;
    // No second adapter use can be redirected by rewriting the import.
    const stack: unknown[] = [body];
    while (stack.length) {
      const node = stack.pop();
      if (!node || typeof node !== "object" || node === call) continue;
      if (
        "start" in node &&
        node.start === from &&
        "type" in node &&
        node.type === "ImportDeclaration"
      )
        continue;
      if (
        "type" in node &&
        node.type === "Identifier" &&
        "name" in node &&
        node.name === local
      )
        return null;
      stack.push(...Object.values(node));
    }
    const opts = literalOptions(call.arguments[0], ["preset", "cloudflare"]);
    const preset = opts?.get("preset");
    if (
      preset?.type !== "StringLiteral" ||
      preset.value !== "cloudflare-module"
    )
      return null;
    const cf = literalOptions(opts?.get("cloudflare"), ["wrangler"]);
    const w = literalOptions(cf?.get("wrangler"), [
      "name",
      "compatibility_date",
    ]);
    const name = w?.get("name"),
      date = w?.get("compatibility_date");
    if (name?.type !== "StringLiteral" || date?.type !== "StringLiteral")
      return null;
    const content =
      source.slice(0, from) +
      (nativeNitro && previewPlugin
        ? // Keep the platform plugin external to Vite's config bundle so the
          // checked loader sees the import and verifies the adapter options.
          `const { cloudflare: ${local} } = await import(new URL(${JSON.stringify(previewPlugin)}).href);`
        : `import { cloudflare as ${local} } from "@cloudflare/vite-plugin";`) +
      source.slice(to, call.start) +
      local +
      '({viteEnvironment:{name:"ssr"}})' +
      source.slice(call.end);
    return {
      path,
      nativeNitro,
      content: nativeNitro && !previewPlugin ? source : content,
      worker: {
        name: name.value,
        compatibility_date: date.value,
        compatibility_flags: ["nodejs_compat"],
      },
    };
  } catch {
    return null;
  }
}
