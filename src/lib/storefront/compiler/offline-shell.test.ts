import { expect, it } from "vitest";
import { buildThemeRouteRegistry } from "./theme-route-registry";
import { startBuildNeedsSeal } from "../theme-framework/native-start-ssg";
import {
  registerThemeStaticPages,
  readRegisteredStaticPages,
} from "./theme-static-pages";

const config = `import {defineConfig, loadEnv} from "vite";
import {tanstackStart as start} from "@tanstack/react-start/plugin/vite";
import {cloudflare} from "@cloudflare/vite-plugin";
import sw from "./sw-plugin";
const env = loadEnv("production", ".", "VITE_");
export default defineConfig({server:{port:3000},plugins:[cloudflare(), start({
  prerender:{enabled:true, crawlLinks:false, autoStaticPathsDiscovery:!!env.STATIC},
  pages:[{path:"/_shell",prerender:{enabled:true,outputPath:"/_shell.html"}}]
}), sw()]});`;
const files = [
  { path: "vite.config.ts", content: config },
  {
    path: "src/routes/__root.tsx",
    content: "export const Route = createRootRoute({})",
  },
  {
    path: "src/routes/index.tsx",
    content: 'export const Route = createFileRoute("/")({})',
  },
  {
    path: "src/routes/[_]shell.tsx",
    content:
      'export const Route = createFileRoute("/_shell")({ssr:false, component:()=>null})',
  },
];
const path = "runtime/client/_shell.html";
const sha256 = "1".repeat(64);
function register(input = files) {
  return registerThemeStaticPages({
    buildInput: {
      framework: "tanstack-start",
      buildMode: "native",
      compilerId: "tanstack-start-native",
      themeId: "t",
      buildId: "b",
      sourceRevisionId: "r",
      revisionNumber: 1,
      entry: "src/router.tsx",
      inputHash: sha256,
      compilerVersion: "1",
      storefrontId: "s",
      files: input,
      contentSnapshot: {
        themeId: "t",
        storefrontId: "s",
        publicationId: "p",
        documents: [],
      },
    },
    clientAssetsDirectory: "runtime/client",
    files: [{ path, sha256 }],
    nativeHtml: [{ path, source: "spa-shell" }],
  });
}
it("seals a declared offline shell without turning other routes into SPA destinations", () => {
  expect(buildThemeRouteRegistry(files).routes.map((r) => r.path)).toContain(
    "/_shell",
  );
  expect(startBuildNeedsSeal(files)).toBe(true);
  const pages = register();
  expect(pages).toEqual([
    { path: "/_shell.html", artifactPath: path, sha256, spaRoutes: [] },
  ]);
  expect(
    readRegisteredStaticPages({
      compilerId: "tanstack-start-native",
      files: [{ path, sha256 }],
      runtime: { clientAssetsDirectory: "runtime/client", staticPages: pages },
    }).ok,
  ).toBe(true);
});
it("does not register a copied shell or an unverified destination", () => {
  expect(() =>
    register([...files, { path: "public/_shell.html", content: "bad" }]),
  ).toThrow();
  expect(() => register(files.slice(0, -1))).toThrow();
  expect(
    startBuildNeedsSeal([
      {
        path: "vite.config.ts",
        content: config.replace("/_shell.html", "/other.html"),
      },
    ]),
  ).toBe(false);
});

it.each([
  [
    "an unrelated plugin",
    config.replace("@tanstack/react-start/plugin/vite", "./another-plugin"),
  ],
  [
    "a disabled page",
    config.replace("enabled:true,outputPath", "enabled:false,outputPath"),
  ],
  ["a computed list", config.replace("pages:[", "pages:[...extra,")],
  ["a wildcard", config.replaceAll("/_shell", "/$/_shell")],
  ["an overridden declaration", config.replace("pages:[", "...custom,pages:[")],
])("does not infer an offline shell from %s", (_, content) => {
  expect(startBuildNeedsSeal([{ path: "vite.config.ts", content }])).toBe(
    false,
  );
});
