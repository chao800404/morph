import { describe, expect, it } from "vitest";

import { themeRoutesFor } from "../theme-framework/theme-routes";
import { affectedPagesReader } from "./affected-pages";

const read = (framework: string, sources: Record<string, string>) => {
  const files = Object.entries(sources).map(([path, content]) => ({
    path,
    content,
  }));
  const routes = themeRoutesFor(framework, files as never);
  if (!routes.ok) throw new Error("no routes");
  return affectedPagesReader(files, routes.registry.routes);
};

describe("affectedPagesReader", () => {
  it("follows an Astro page's imports to a part and its data", () => {
    const pagesOf = read("astro", {
      "src/pages/index.astro": `---\nimport Layout from "../layouts/Layout.astro";\nimport Card from "../components/Card.astro";\n---\n<Layout><Card /></Layout>`,
      "src/pages/about.astro": `---\nimport Layout from "../layouts/Layout.astro";\n---\n<Layout />`,
      "src/pages/blog/[slug].astro": `<p>Post</p>`,
      "src/pages/feed.ts": `import "../copy";\nexport const GET = () => new Response();`,
      "src/layouts/Layout.astro": `<slot />`,
      "src/components/Card.astro": `---\nimport { COPY } from "../copy";\n---\n<p>{COPY}</p>`,
      "src/copy.ts": `export const COPY = "Hi";`,
      "src/unused.ts": `export {};`,
    });
    expect(pagesOf(["src/layouts/Layout.astro"])).toEqual({
      pages: ["/", "/about"],
      partial: false,
    });
    expect(pagesOf(["src/copy.ts"]).pages).toEqual(["/"]);
    expect(pagesOf(["src/unused.ts"]).pages).toEqual([]);
  });

  it("counts the root and the layouts a Start page is drawn in", () => {
    const route = (path: string, from = "") =>
      `import { createFileRoute } from "@tanstack/react-router";\n${from}\nexport const Route = createFileRoute("${path}")({ component: Page });\nfunction Page() { return <p>Hi</p>; }`;
    const pagesOf = read("tanstack-start", {
      "src/routes/__root.tsx": `import { createRootRoute } from "@tanstack/react-router";\nimport { Header } from "../header";\nexport const Route = createRootRoute({ component: () => <Header /> });`,
      "src/routes/index.tsx": route("/"),
      "src/routes/shop.tsx": route("/shop", `import "../bar";`),
      "src/routes/shop.sale.tsx": route("/shop/sale"),
      "src/header.tsx": `export const Header = () => <p>Top</p>;`,
      "src/bar.tsx": `export {};`,
    });
    expect([...pagesOf(["src/header.tsx"]).pages].sort()).toEqual([
      "/",
      "/shop",
      "/shop/sale",
    ]);
    expect([...pagesOf(["src/bar.tsx"]).pages].sort()).toEqual([
      "/shop",
      "/shop/sale",
    ]);
  });
});
