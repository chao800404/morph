import { traverseFast, type Node } from "@babel/types";
import type { ThemeDependencyInstall } from "./theme-dependency-install";
import { parseThemeSourceModule } from "./theme-import-protection";

/**
 * Layout hint only. Never infer permission to install or execute a script.
 * Look only at a direct Node lifecycle entry, not arbitrary application code.
 * Unknown shapes keep the normal link and the author's checks still run.
 */
export function needsPhysicalModules(
  install: ThemeDependencyInstall,
  files: readonly { path: string; content: string }[],
): boolean {
  if (install.manager || !install.rootScripts.length) return false;
  const manifest = files.find((file) => file.path === "package.json");
  if (!manifest) return false;
  // The dependency plan already validated the manifest.
  const scripts = JSON.parse(manifest.content).scripts;
  return install.rootScripts.some((event) => {
    const command = scripts?.[event];
    if (typeof command !== "string") return false;
    const path = /^\s*node\s+(?:\.\/)?([\w./-]+\.[cm]?[jt]s)(?:\s|$)/.exec(
      command,
    )?.[1];
    if (!path) return false;
    const source = files.find((file) => file.path === path)?.content;
    if (!source?.includes("isSymbolicLink") || !source.includes("node_modules"))
      return false;
    try {
      return rejectsModuleLink(parseThemeSourceModule(source));
    } catch {
      return false;
    }
  });
}

function modulePath(node: Node | null | undefined): boolean {
  if (node?.type === "StringLiteral") return node.value === "node_modules";
  if (
    node?.type !== "CallExpression" ||
    node.callee.type !== "Identifier" ||
    !["join", "resolve"].includes(node.callee.name)
  )
    return false;
  const last = node.arguments.at(-1);
  return last?.type === "StringLiteral" && last.value === "node_modules";
}

function rejectsModuleLink(tree: Node): boolean {
  const paths = new Set<string>();
  const visitors = new Set<string>();
  traverseFast(tree, (node) => {
    if (
      node.type === "VariableDeclarator" &&
      node.id.type === "Identifier" &&
      modulePath(node.init)
    ) {
      paths.add(node.id.name);
    }
    if (
      node.type === "CallExpression" &&
      node.callee.type === "Identifier" &&
      modulePath(node.arguments[0])
    ) {
      visitors.add(node.callee.name);
    }
  });

  function rejects(node: Node, param?: string) {
    if (node.type !== "IfStatement" || node.test.type !== "CallExpression")
      return false;
    const branch = node.consequent;
    const first = branch.type === "BlockStatement" ? branch.body[0] : branch;
    const method = node.test.callee;
    if (
      first?.type !== "ThrowStatement" ||
      method.type !== "MemberExpression" ||
      method.computed ||
      method.property.type !== "Identifier" ||
      method.property.name !== "isSymbolicLink" ||
      method.object.type !== "CallExpression"
    )
      return false;
    const stat = method.object.callee;
    if (stat.type !== "Identifier" || stat.name !== "lstatSync") return false;
    const arg = method.object.arguments[0];
    return (
      modulePath(arg) ||
      (arg?.type === "Identifier" &&
        (paths.has(arg.name) || param === arg.name))
    );
  }

  let found = false;
  traverseFast(tree, (node) => {
    if (rejects(node)) found = true;
    // A directory walker often guards its argument before reading entries.
    if (
      node.type !== "VariableDeclarator" ||
      node.id.type !== "Identifier" ||
      !visitors.has(node.id.name) ||
      node.init?.type !== "ArrowFunctionExpression" ||
      node.init.body.type !== "BlockStatement"
    )
      return;
    const param = node.init.params[0];
    if (
      param?.type === "Identifier" &&
      node.init.body.body.some((stmt) => rejects(stmt, param.name))
    )
      found = true;
  });
  return found;
}
