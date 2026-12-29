import { describe, expect, it } from "vitest";
import { themeSourceCannotReadMorphContent } from "./theme-route-sections";

const route = {
  path: "src/routes/index.tsx",
  content: `import { createFileRoute } from "@tanstack/react-router";
export const Route = createFileRoute("/")({ component: () => <main>Hi</main> });`,
};

const project = { path: "package.json", content: "{}" };

describe("a Theme whose source cannot read Morph content", () => {
  it("is an imported site with its own routes and no Morph import", () => {
    expect(
      themeSourceCannotReadMorphContent([
        project,
        route,
        { path: "src/content/post.mdx", content: "# Glassmorphism" },
      ]),
    ).toBe(true);
  });

  it.each([
    ["the SDK", "src/components/hero.tsx", 'import { content } from "@morph/sdk";'],
    ["the content endpoint", "src/lib/read.ts", 'fetch("/_morph/content")'],
    ["a legacy page", "src/pages/index.tsx", "export default () => null"],
  ])("is never one with %s", (_, path, content) => {
    expect(themeSourceCannotReadMorphContent([project, route, { path, content }])).toBe(false);
  });

  it("is not claimed before the source is loaded", () => {
    expect(themeSourceCannotReadMorphContent([])).toBe(false);
    expect(themeSourceCannotReadMorphContent([route])).toBe(false);
    expect(
      themeSourceCannotReadMorphContent([
        project,
        route,
        { path: "src/a.ts", content: undefined as unknown as string },
      ]),
    ).toBe(false);
  });
});
