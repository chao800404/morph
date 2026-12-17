import { parse } from "@babel/parser";
import { astroRouteRegistry } from "../compiler/astro-route-registry";
import {
  astroStaticCollectionRouteMap,
  astroStaticPagePaths,
} from "../compiler/astro-static-page-paths";
import {
  parseAstroTemplate,
  type AstroParserBinding,
} from "../source-language/astro-parser-client";
import { staticAstroConfig } from "./astro-static-output";

export function staticFrontmatter(
  source: string,
  options?: { allowGetStaticPaths?: boolean },
) {
  const allowGetStaticPaths = options?.allowGetStaticPaths === true;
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
      allowGetStaticPaths &&
      declaration.type === "FunctionDeclaration" &&
      declaration.id?.name === "getStaticPaths"
    )
      continue;
    if (
      declaration.type !== "VariableDeclaration" ||
      declaration.kind !== "const"
    )
      return false;
    for (const item of declaration.declarations) {
      if (item.id.type !== "Identifier") return false;
      if (allowGetStaticPaths && item.id.name === "getStaticPaths") continue;
      if (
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
  const collectionRoutes = astroStaticCollectionRouteMap(files);
  const dynamicCollectionFiles = new Set<string>();
  if (collectionRoutes.size > 0) {
    const registry = astroRouteRegistry(files);
    for (const route of registry.routes) {
      if (
        route.dynamic &&
        !route.isEndpoint &&
        collectionRoutes.has(decodeURIComponent(route.path))
      ) {
        dynamicCollectionFiles.add(route.sourcePath);
      }
    }
  }
  for (const { path, content } of files) {
    if (!path.endsWith(".astro")) continue;
    const parsed = await parseAstroTemplate(binding, content);
    if (parsed.status !== "confirmed")
      throw Error("ASTRO_STATIC_PARSE_FAILED: " + path);
    const { attributes, frontmatterInner } = parsed.result;
    if (
      attributes.some((attribute) => attribute[2] === "server:defer") ||
      (frontmatterInner &&
        !staticFrontmatter(content.slice(...frontmatterInner), {
          allowGetStaticPaths: dynamicCollectionFiles.has(path),
        }))
    ) {
      throw Error("ASTRO_STATIC_SOURCE_UNSUPPORTED: " + path);
    }
  }
}
