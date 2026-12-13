import { parse } from "@babel/parser";
import { astroStaticPagePaths } from "../compiler/astro-route-registry";
import {
  parseAstroTemplate,
  type AstroParserBinding,
} from "../source-language/astro-parser-client";
import { staticAstroConfig } from "./astro-static-output";

export function staticFrontmatter(source: string) {
  const { program } = parse(source, {
    sourceType: "module",
    plugins: ["typescript"],
  });
  for (const node of program.body) {
    if (
      node.type === "ExportAllDeclaration" ||
      node.type === "ExportDefaultDeclaration"
    )
      return false;
    if (node.type !== "ExportNamedDeclaration") continue;
    const declaration = node.declaration;
    if (node.source || node.specifiers.length || !declaration) return false;
    if (
      declaration.type === "TSInterfaceDeclaration" ||
      declaration.type === "TSTypeAliasDeclaration"
    )
      continue;
    if (
      declaration.type !== "VariableDeclaration" ||
      declaration.kind !== "const"
    )
      return false;
    for (const item of declaration.declarations) {
      if (
        item.id.type !== "Identifier" ||
        item.id.name !== "prerender" ||
        item.init?.type !== "BooleanLiteral" ||
        !item.init.value
      )
        return false;
    }
  }
  return true;
}

export async function validateStaticSources(
  binding: AstroParserBinding | null,
  files: readonly { path: string; content: string }[],
) {
  if (!staticAstroConfig(files)) return;
  astroStaticPagePaths(files);
  for (const { path, content } of files) {
    if (!path.endsWith(".astro")) continue;
    const parsed = await parseAstroTemplate(binding, content);
    if (parsed.status !== "confirmed")
      throw Error("ASTRO_STATIC_PARSE_FAILED: " + path);
    const { attributes, frontmatterInner } = parsed.result;
    if (
      attributes.some((attribute) => attribute[2] === "server:defer") ||
      (frontmatterInner &&
        !staticFrontmatter(content.slice(...frontmatterInner)))
    ) {
      throw Error("ASTRO_STATIC_SOURCE_UNSUPPORTED: " + path);
    }
  }
}
