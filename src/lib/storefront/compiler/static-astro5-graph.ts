import type { LockedThemePackage } from "./theme-lockfiles";

// Only the lint parser and its synchronous wrapper may use the older compiler.
export function staticAstro5Graph(
  packages: readonly LockedThemePackage[],
): Readonly<Record<string, readonly string[]>> | undefined {
  if (!packages.some((p) => p.name === "astro" && p.version === "5.0.5"))
    return;
  const graph = {
    astro: ["5.0.5"],
    vite: ["6.0.3"],
    "@astrojs/compiler": ["2.10.3", "2.7.0"],
    "astro-eslint-parser": ["0.16.3"],
    "astrojs-compiler-sync": ["0.3.5"],
    rollup: ["4.28.1"],
  };
  for (const [name, versions] of Object.entries(graph)) {
    const found = packages.filter(
      (p) => p.name === name || p.installedAs === name,
    );
    if (
      found.length !== versions.length ||
      versions.some(
        (v) =>
          !found.some(
            (p) =>
              p.name === name &&
              p.installedAs === name &&
              p.version === v &&
              p.source === null &&
              p.pinned &&
              p.copies === 1,
          ),
      )
    )
      return;
  }
  const forbidden = new Set([
    "@astrojs/cloudflare",
    "@cloudflare/vite-plugin",
    "@astrojs/compiler-rs",
    "wrangler",
    "cf",
  ]);
  if (
    packages.some((p) => forbidden.has(p.name) || forbidden.has(p.installedAs))
  )
    return;
  const astro = packages.find((p) => p.name === "astro")!;
  if (
    astro.dependency("vite").join() !== "6.0.3" ||
    astro.dependency("@astrojs/compiler").join() !== "2.10.3" ||
    packages.some(
      (p) =>
        p.dependency("@astrojs/compiler").includes("2.7.0") &&
        !["astro-eslint-parser", "astrojs-compiler-sync"].includes(p.name),
    )
  )
    return;
  return graph;
}
