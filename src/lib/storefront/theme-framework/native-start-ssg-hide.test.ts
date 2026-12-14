import * as react from "react";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import type { StorefrontPageDocument } from "@/db/storefront.schema";
import { starterThemeWorkspaceFiles } from "@/lib/storefront/starter-theme-files";
import {
  THEME_SECTION_GATE_MODULE,
  themeSectionGateSource,
} from "@/lib/storefront/compiler/theme-section-gate";
import { createNativePrerenderContent } from "@/lib/storefront/compiler/theme-prerender-content";
import { buildThemeRouteRegistry } from "@/lib/storefront/compiler/theme-route-registry";
import { planNativeStartBuild } from "./tanstack-start-native-build";

const VITE_CONFIG = `import { defineConfig } from "vite";
import { cloudflare } from "@cloudflare/vite-plugin";
import { tanstackStart } from "@tanstack/react-start/plugin/vite";
import react from "@vitejs/plugin-react";
export default defineConfig({
  plugins: [
    cloudflare({ viteEnvironment: { name: "ssr" } }),
    tanstackStart({
      prerender: { enabled: true, crawlLinks: false, autoStaticPathsDiscovery: false },
      pages: [{ path: "/about" }],
    }),
    react(),
  ],
});`;

const WRANGLER = JSON.stringify({
  name: "theme",
  main: "src/server.ts",
  compatibility_date: "2025-09-02",
  compatibility_flags: ["nodejs_compat"],
});

const HERO = `export const contentFields = {
  heading: { type: "text", label: "Heading" },
} as const;
export default function Hero({ heading = "HERO-DEFAULT-LEAK" }: { heading?: string }) {
  return <section><h2>{heading}</h2></section>;
}`;

const ABOUT_ROUTE = `import { createFileRoute } from "@tanstack/react-router";
import { content } from "../morph/content";
import Hero from "../components/Hero";
export const Route = createFileRoute("/about")({ component: About });
function About() {
  return (
    <main>
      <div data-morph-section="hidden-sec" data-storefront-field="heading">
        <Hero {...content("hidden-sec")} />
      </div>
      <div data-morph-section="shown-sec" data-storefront-field="heading">
        <Hero {...content("shown-sec")} />
      </div>
    </main>
  );
}`;

function evalTsx(
  source: string,
  requireMap: Record<string, unknown>,
): Record<string, unknown> {
  const js = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      jsx: ts.JsxEmit.ReactJSX,
      target: ts.ScriptTarget.ES2022,
    },
  }).outputText;
  const mod = { exports: {} as Record<string, unknown> };
  const req = (id: string) => {
    if (id in requireMap) return requireMap[id];
    throw new Error(`Unexpected import: ${id}`);
  };
  new Function("require", "module", "exports", js)(req, mod, mod.exports);
  return mod.exports;
}

describe("Start SSG native build strips markers and omits hidden sections from prerendered HTML", () => {
  it("keeps Design edits on visible sections while removing markers, stored values and defaults of hidden sections", async () => {
    const doc: StorefrontPageDocument = {
      version: 1,
      sections: [
        {
          id: "hidden-sec",
          type: "hero",
          enabled: false,
          props: { heading: "HIDDEN-STORED-SECRET" },
        },
        {
          id: "shown-sec",
          type: "hero",
          enabled: true,
          props: { heading: "DESIGN-VISIBLE-HEADING" },
        },
      ],
    };
    const starter = starterThemeWorkspaceFiles().filter(
      (f) => !/^(?:vite\.config\.|wrangler\.jsonc$|package\.json$|src\/routes\/about\.tsx$|src\/components\/Hero\.tsx$)/.test(f.path),
    );
    const files = [
      ...starter,
      { path: "package.json", content: "{}" },
      { path: "vite.config.ts", content: VITE_CONFIG },
      { path: "wrangler.jsonc", content: WRANGLER },
      { path: "src/components/Hero.tsx", content: HERO },
      { path: "src/routes/about.tsx", content: ABOUT_ROUTE },
    ];
    const prerenderContent = await createNativePrerenderContent(
      {
        publicationId: "pub_1",
        storefrontId: "sf_1",
        themeId: "th_1",
        documents: [
          {
            item: {
              id: "about",
              publicationId: "pub_1",
              itemType: "template",
              contentId: "about",
              revisionId: "about-rev",
              metadata: { routePath: "/about" },
            },
            document: { ...doc, renderPolicy: { mode: "ssg" } },
          },
        ],
      } as never,
      buildThemeRouteRegistry(files),
    );
    const plan = planNativeStartBuild(
      files,
      { prerenderContent, nonce: "n1" },
    );
    expect(plan.ok, plan.ok ? "" : plan.message).toBe(true);
    if (!plan.ok) return;

    const preparedAbout = plan.workspaceFiles.find(
      (f) => f.path === "src/routes/about.tsx",
    )!;
    const gateFile = plan.workspaceFiles.find(
      (f) => f.path === `src/${THEME_SECTION_GATE_MODULE}.ts` || f.path.includes("section-gate"),
    );
    expect(preparedAbout.content).toContain("MorphSectionGate");
    expect(preparedAbout.content).not.toContain("data-morph-section");
    expect(preparedAbout.content).not.toContain("data-storefront-field");

    const heroMod = evalTsx(
      plan.workspaceFiles.find((f) => f.path === "src/components/Hero.tsx")!.content,
      {
        react,
        "react/jsx-runtime": await import("react/jsx-runtime"),
      },
    );
    const aboutSealed = prerenderContent.content["/about"]!;
    const gateSource = gateFile?.content ?? themeSectionGateSource();
    const gateMod = evalTsx(gateSource, {
      react,
      "react/jsx-runtime": await import("react/jsx-runtime"),
      "@tanstack/react-router": {
        useRouteContext: () => ({ morphContent: aboutSealed }),
      },
    });
    const routeMod = evalTsx(preparedAbout.content, {
      react,
      "react/jsx-runtime": await import("react/jsx-runtime"),
      "@tanstack/react-router": {
        createFileRoute: () => (opts: { component: React.ComponentType }) => ({
          options: opts,
        }),
      },
      "../morph/content": {
        content: (id: string) =>
          aboutSealed.slots[id] ?? { heading: undefined },
      },
      "../components/Hero": heroMod,
      ...(gateMod
        ? {
            [THEME_SECTION_GATE_MODULE]: gateMod,
            [`../${THEME_SECTION_GATE_MODULE}`]: gateMod,
            [`@/${THEME_SECTION_GATE_MODULE}`]: gateMod,
          }
        : {}),
    });
    const RouteComponent = (
      routeMod.Route as { options: { component: React.ComponentType } }
    ).options.component;
    const html = renderToStaticMarkup(createElement(RouteComponent));

    expect(html).toContain("DESIGN-VISIBLE-HEADING");
    expect(html).not.toContain("HIDDEN-STORED-SECRET");
    expect(html).not.toContain("HERO-DEFAULT-LEAK");
    expect(html).not.toContain("data-morph-section");
    expect(html).not.toContain("data-storefront-field");
  });
});
