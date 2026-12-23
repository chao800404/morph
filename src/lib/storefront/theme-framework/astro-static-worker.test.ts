import { describe, expect, it } from "vitest";
import { planAstroStaticWorker } from "./astro-static-worker";

const page = { path: "src/pages/index.astro", content: "<p>home</p>" };
const config = {
  path: "astro.config.mjs",
  content: `import { defineConfig } from "astro/config";
import cloudflare from "@astrojs/cloudflare";
export default defineConfig({ site: "https://shop.example", adapter: cloudflare() });
`,
};
const plan = (...extra: { path: string; content: string }[]) =>
  planAstroStaticWorker([config, page, ...extra]);

describe("planAstroStaticWorker", () => {
  it("plans Morph's route for a project whose sources show none rendered on demand", () => {
    expect(plan()).toEqual({ keepsBindings: false });
  });

  it("leaves the sealed static release, which has no Worker, as it is", () => {
    const literal = {
      ...config,
      content: config.content.replace('site: "https://shop.example", ', ""),
    };
    expect(planAstroStaticWorker([literal, page])).toBeNull();
  });

  it("leaves a project that already gets a Worker, or Astro's own refusal, as it is", () => {
    expect(
      plan({
        path: "src/pages/api.ts",
        content: "export const prerender = false;\n",
      }),
    ).toBeNull();
    expect(
      plan({
        path: "src/actions/index.ts",
        content: "export const server = {};",
      }),
    ).toBeNull();
  });

  it("keeps the adapter's bindings where the Worker may run code that uses them", () => {
    expect(
      plan({ path: "src/Card.astro", content: "<Cart server:defer />" }),
    ).toEqual({ keepsBindings: true });
    expect(
      plan({
        path: "src/middleware.ts",
        content: "export const onRequest = (c, next) => (c.session, next());",
      }),
    ).toEqual({ keepsBindings: true });
    expect(
      plan({
        path: "src/middleware.ts",
        content: "export const onRequest = (c, next) => next();",
      }),
    ).toEqual({ keepsBindings: false });
  });
});
