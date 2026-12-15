// @vitest-environment node
import { describe, expect, it } from "vitest";
import {
  heldThemeBuildResult,
  releasedThemeBuildResult,
} from "./theme-build-artifact-file.test-support";
import { TAILWIND_VERSION } from "./tailwind-builtin-stylesheets";
import { withThemeManagedStartBuildIdentity } from "./theme-morph-sdk";
import { STARTER_THEME_FILES } from "@/lib/storefront/starter-theme-files";
import { STARTER_THEME_CATALOG_FILES } from "@/lib/storefront/starter-theme-catalog-files";
import { LocalViteThemeBuildRunner } from "./local-vite-theme-build-runner";
import type { ThemeBuildRunnerInput } from "./theme-build-runner.types";
import { START_TOOLCHAIN } from "./sandbox-toolchain.test-support";

// Real Vite builds. These reach ~8s under a loaded parallel run, and 20s was
// not enough headroom above that; the sibling describe below already uses 60s.
//
// That 60s is Vitest's ceiling on the test. The runner has a second, independent
// ceiling of its own — `maxDurationMs`, the guard that kills a runaway build —
// and it defaults to 30s. These tests are not asserting that guard; they assert
// that a Theme builds correctly, on a machine whose speed is not the subject.
// Left at the default, a contended run turns "the machine was busy" into a
// *product* verdict:
//
//   TIMEOUT: TanStack Start Theme build exceeded maximum allowed duration of 30000ms
//
// which reads as a build failure and sends the reader to the compiler instead of
// to the machine. So the correctness tests state a budget far above anything a
// build needs, and the guard is asserted separately with a budget no machine can
// meet.
const BUILD_BUDGET_MS = 180_000;

describe("LocalViteThemeBuildRunner (Phase 4B-5)", { timeout: 60_000 }, () => {
  const createInput = (
    files: Array<{
      path: string;
      content: string | Uint8Array;
      isEntry?: boolean;
    }>,
    overrides?: Partial<ThemeBuildRunnerInput>,
  ): ThemeBuildRunnerInput => ({
    buildId: "test-build-1",
    storefrontId: "storefront-1",
    themeId: "theme-1",
    sourceRevisionId: "rev-1",
    revisionNumber: 1,
    entry: "src/pages/index.tsx",
    inputHash: "a".repeat(64),
    compilerId: "tailwind-v4-build",
    compilerVersion: withThemeManagedStartBuildIdentity(TAILWIND_VERSION),
    toolchainId: START_TOOLCHAIN.id,
    files: files as any,
    ...overrides,
  });

  it("builds starter theme successfully into dist index.html, js, and css bundles with Tailwind v4 utilities", async () => {
    const runner = new LocalViteThemeBuildRunner({ maxDurationMs: BUILD_BUDGET_MS });

    const input = createInput([
      {
        path: "src/styles/global.css",
        content: `@import "tailwindcss";
:root {
  --color-brand: #3b82f6;
  --brand: #3b82f6;
}`,
      },
      {
        path: "src/components/Hero.tsx",
        content: `export default function Hero() {
  return (
    <section className="grid md:text-[80px] bg-(--brand) [&>img]:object-cover">
      <h1>Hero Title</h1>
      <img src="/hero.png" alt="Hero" />
    </section>
  );
}`,
      },
      {
        path: "src/pages/index.tsx",
        content: `import Hero from "../components/Hero";
export default function HomePage() {
  return (
    <main className="min-h-screen">
      <Hero />
    </main>
  );
}`,
        isEntry: true,
      },
    ]);

    const result = await heldThemeBuildResult(runner.run(input));

    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.artifacts.length).toBeGreaterThanOrEqual(3);

      const htmlArtifact = result.artifacts.find(
        (a) => a.path === "index.html",
      );
      expect(htmlArtifact).toBeDefined();
      expect(htmlArtifact?.mimeType).toBe("text/html");
      // Verify portable relative asset base: dist/index.html references ./assets/*
      expect(String(htmlArtifact?.content)).toMatch(/src=["']\.\/assets\//);

      const jsArtifact = result.artifacts.find(
        (a) => a.path.startsWith("assets/") && a.path.endsWith(".js"),
      );
      expect(jsArtifact).toBeDefined();
      expect(jsArtifact?.mimeType).toBe("application/javascript");

      const cssArtifact = result.artifacts.find(
        (a) => a.path.startsWith("assets/") && a.path.endsWith(".css"),
      );
      expect(cssArtifact).toBeDefined();
      expect(cssArtifact?.mimeType).toBe("text/css");

      // Verify real Tailwind v4 compilation in the output CSS
      const cssContent = String(cssArtifact?.content);
      expect(cssContent).toContain("grid");
      expect(cssContent).toContain("80px");
      expect(cssContent).toMatch(/var\(--brand\)/);
      expect(cssContent).toMatch(/object-cover/);

      expect(result.manifestJson.entry).toBe("src/pages/index.tsx");
      expect(result.manifestJson.cssChunks?.length).toBeGreaterThan(0);
      expect(result.manifestJson.jsChunks?.length).toBeGreaterThan(0);
      expect(result.durationMs).toBeGreaterThan(0);
    }
  });

  it("builds a Theme using tsconfig path aliases", async () => {
    const runner = new LocalViteThemeBuildRunner({ maxDurationMs: BUILD_BUDGET_MS });
    const input = createInput([
      {
        path: "tsconfig.json",
        content: JSON.stringify({
          compilerOptions: { paths: { "@/*": ["src/*"] } },
        }),
      },
      {
        path: "src/styles/global.css",
        content: '@import "tailwindcss";',
      },
      {
        path: "src/components/Hero.tsx",
        content:
          "export default function Hero() { return <h1>Alias works</h1>; }",
      },
      {
        path: "src/pages/index.tsx",
        content:
          'import Hero from "@/components/Hero"; export default () => <Hero />;',
        isEntry: true,
      },
    ]);

    const result = await releasedThemeBuildResult(runner.run(input));

    expect(
      result.success,
      result.success ? undefined : result.errorMessage,
    ).toBe(true);
  });

  it("builds source-authored TanStack routes through the isolated client preview adapter", async () => {
    const runner = new LocalViteThemeBuildRunner({ maxDurationMs: BUILD_BUDGET_MS });
    const input = createInput(
      [
        {
          path: "morph.theme.json",
          content: JSON.stringify({
            entry: "src/routes/index.tsx",
            router: { framework: "tanstack-start" },
          }),
        },
        {
          path: "src/router.tsx",
          content: `import { createRouter } from "@tanstack/react-router";
import { routeTree } from "./routeTree.gen";
export function getRouter() { return createRouter({ routeTree }); }`,
        },
        {
          path: "src/routes/__root.tsx",
          content: `import { Outlet, createRootRoute } from "@tanstack/react-router";
export const Route = createRootRoute({ component: () => <Outlet /> });`,
        },
        {
          path: "src/routes/index.tsx",
          content: `import { createFileRoute } from "@tanstack/react-router";
export const Route = createFileRoute("/")({ component: () => <main>Home</main> });`,
        },
      ],
      { entry: "src/routes/index.tsx" },
    );

    const result = await releasedThemeBuildResult(runner.run(input));

    expect(
      result.success,
      result.success ? undefined : result.errorMessage,
    ).toBe(true);
    if (result.success) {
      expect(result.manifestJson.metadata).toEqual(
        expect.objectContaining({
          router: "tanstack-start",
          runtime: "cloudflare-worker",
          workerEntry: "runtime/server/index.js",
          previewRuntime: "tanstack-router-client",
          routes: expect.arrayContaining([
            expect.objectContaining({ path: "/" }),
          ]),
        }),
      );
      expect(result.manifestJson.artifactEntry).toBe("preview/index.html");
      expect(result.artifacts.map((artifact) => artifact.path)).toContain(
        "runtime/server/index.js",
      );
      expect(
        result.artifacts.some(
          (artifact) => artifact.path === "preview/index.html",
        ),
      ).toBe(true);
    }
  });

  it("builds the complete stored starter Theme route contract", async () => {
    const runner = new LocalViteThemeBuildRunner({ maxDurationMs: BUILD_BUDGET_MS });
    const input = createInput(STARTER_THEME_FILES, {
      entry: "src/routes/index.tsx",
    });

    const result = await releasedThemeBuildResult(runner.run(input));

    expect(
      result.success,
      result.success ? undefined : result.errorMessage,
    ).toBe(true);
    if (result.success) {
      expect(result.manifestJson.metadata).toEqual(
        expect.objectContaining({ router: "tanstack-start" }),
      );
    }
  });

  it("builds the independent catalog routes and isomorphic public loaders", async () => {
    const runner = new LocalViteThemeBuildRunner({ maxDurationMs: BUILD_BUDGET_MS });
    const result = await releasedThemeBuildResult(runner.run(
      createInput([...STARTER_THEME_FILES, ...STARTER_THEME_CATALOG_FILES], {
        entry: "src/routes/index.tsx",
      }),
    ));
    expect(
      result.success,
      result.success ? undefined : result.errorMessage,
    ).toBe(true);
  });

  it("preserves binary artifacts intact as Uint8Array without utf-8 corruption", async () => {
    const runner = new LocalViteThemeBuildRunner({ maxDurationMs: BUILD_BUDGET_MS });

    // 4-byte PNG signature header: 0x89, 0x50, 0x4E, 0x47
    const mockPngBytes = new Uint8Array([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
    ]);

    const input = createInput([
      {
        path: "src/styles/global.css",
        content: '@import "tailwindcss";',
      },
      {
        path: "public/test-image.png",
        content: mockPngBytes,
      },
      {
        path: "src/pages/index.tsx",
        content: `export default function Page() {
  return <div><img src="/test-image.png" alt="Test" /></div>;
}`,
        isEntry: true,
      },
    ]);

    const result = await heldThemeBuildResult(runner.run(input));

    expect(result.success).toBe(true);
    if (result.success) {
      const pngArtifact = result.artifacts.find(
        (a) => a.path === "test-image.png",
      );
      expect(pngArtifact).toBeDefined();
      expect(pngArtifact?.mimeType).toBe("image/png");
      expect(pngArtifact?.content instanceof Uint8Array).toBe(true);
      if (pngArtifact?.content instanceof Uint8Array) {
        expect(Array.from(pngArtifact.content.slice(0, 4))).toEqual([
          0x89, 0x50, 0x4e, 0x47,
        ]);
      }
    }
  });

  it("blocks path traversal escape attempts in relative imports", async () => {
    const runner = new LocalViteThemeBuildRunner({ maxDurationMs: BUILD_BUDGET_MS });

    const input = createInput([
      {
        path: "src/styles/global.css",
        content: '@import "tailwindcss";',
      },
      {
        path: "src/pages/index.tsx",
        content: `import escape from "../../../../package.json";
export default function Page() {
  return <div>{String(escape)}</div>;
}`,
        isEntry: true,
      },
    ]);

    const result = await releasedThemeBuildResult(runner.run(input));

    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.errorMessage).toContain("WORKSPACE_PATH_ESCAPE");
    }
  });

  it("blocks path traversal escape in virtual file paths", async () => {
    const runner = new LocalViteThemeBuildRunner({ maxDurationMs: BUILD_BUDGET_MS });

    const input = createInput([
      {
        path: "../../etc/passwd",
        content: "malicious file",
      },
      {
        path: "src/pages/index.tsx",
        content: "export default () => <div>Hello</div>;",
        isEntry: true,
      },
    ]);

    const result = await releasedThemeBuildResult(runner.run(input));

    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.errorMessage).toContain("WORKSPACE_PATH_ESCAPE");
    }
  });

  it("refuses an ignored-name file whose path escapes the workspace", async () => {
    const runner = new LocalViteThemeBuildRunner({ maxDurationMs: BUILD_BUDGET_MS });

    const result = await releasedThemeBuildResult(runner.run(
      createInput([
        { path: "../outside/.npmrc", content: "//registry/:_authToken=x" },
        {
          path: "src/pages/index.tsx",
          content: "export default () => <div>Hello</div>;",
          isEntry: true,
        },
      ]),
    ));

    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.errorMessage).toContain("WORKSPACE_PATH_ESCAPE");
    }
  });

  it("rejects compiler identity mismatch", async () => {
    const runner = new LocalViteThemeBuildRunner({ maxDurationMs: BUILD_BUDGET_MS });

    const input = createInput(
      [
        {
          path: "src/pages/index.tsx",
          content: "export default () => <div>Hello</div>;",
          isEntry: true,
        },
      ],
      {
        compilerVersion: "4.2.0-different",
      },
    );

    const result = await releasedThemeBuildResult(runner.run(input));

    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.errorMessage).toContain("COMPILER_IDENTITY_MISMATCH");
    }
  });

  it("handles TSX syntax errors cleanly by returning failure result with diagnostics", async () => {
    const runner = new LocalViteThemeBuildRunner({ maxDurationMs: BUILD_BUDGET_MS });

    const input = createInput([
      {
        path: "src/styles/global.css",
        content: '@import "tailwindcss";',
      },
      {
        path: "src/pages/index.tsx",
        content: `export default function Broken() {
  return (
    <div>
      <h1>Unclosed tag
    </div>
  );
}`,
        isEntry: true,
      },
    ]);

    const result = await releasedThemeBuildResult(runner.run(input));

    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.errorMessage).toBeDefined();
      expect(result.diagnosticsJson?.errors?.length).toBeGreaterThan(0);
      expect(result.logs?.some((l) => l.level === "error")).toBe(true);
    }
  });

  it("blocks unapproved dependencies with a clean security diagnostic", async () => {
    const runner = new LocalViteThemeBuildRunner({ maxDurationMs: BUILD_BUDGET_MS });

    const input = createInput([
      {
        path: "src/styles/global.css",
        content: '@import "tailwindcss";',
      },
      {
        path: "src/pages/index.tsx",
        content: `import axios from "axios";
export default function Page() {
  return <div>{typeof axios}</div>;
}`,
        isEntry: true,
      },
    ]);

    const result = await releasedThemeBuildResult(runner.run(input));

    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.errorMessage).toContain("UNAPPROVED_DEPENDENCY");
      expect(result.errorMessage).toContain("axios");
    }
  });

  it("blocks direct relative filesystem imports from node_modules with UNAPPROVED_DEPENDENCY_PATH", async () => {
    const runner = new LocalViteThemeBuildRunner({ maxDurationMs: BUILD_BUDGET_MS });

    const input = createInput([
      {
        path: "src/styles/global.css",
        content: '@import "tailwindcss";',
      },
      {
        path: "src/pages/index.tsx",
        content: `import { clsx } from "../../node_modules/clsx/dist/clsx.mjs";
export default function Page() {
  return <div>{typeof clsx}</div>;
}`,
        isEntry: true,
      },
    ]);

    const result = await releasedThemeBuildResult(runner.run(input));

    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.errorMessage).toContain("UNAPPROVED_DEPENDENCY_PATH");
      expect(result.errorMessage).toContain("node_modules");
    }
  });

  it("blocks web-root filesystem imports from /node_modules with UNAPPROVED_DEPENDENCY_PATH", async () => {
    const runner = new LocalViteThemeBuildRunner({ maxDurationMs: BUILD_BUDGET_MS });

    const input = createInput([
      {
        path: "src/styles/global.css",
        content: '@import "tailwindcss";',
      },
      {
        path: "src/pages/index.tsx",
        content: `import { clsx } from "/node_modules/clsx/dist/clsx.mjs";
export default function Page() {
  return <div>{typeof clsx}</div>;
}`,
        isEntry: true,
      },
    ]);

    const result = await releasedThemeBuildResult(runner.run(input));

    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.errorMessage).toContain("UNAPPROVED_DEPENDENCY_PATH");
    }
  });

  it("fails a build that exceeds its own duration budget, whatever the machine is doing", async () => {
    // The guard is a product guarantee: a build that runs away in a container
    // has to be killed rather than hold the worker. Asserted with a budget no
    // machine can meet, so this says "the guard fires" and cannot be influenced
    // by how fast the machine is — the opposite of the shape that let a
    // contended run report a product timeout.
    const files = [
      {
        path: "src/components/Minimal.tsx",
        content: "export default function Minimal() { return <p>Minimal</p>; }",
      },
      {
        path: "src/pages/index.tsx",
        content:
          'import Minimal from "../components/Minimal";\nexport default function Page() { return <Minimal />; }',
      },
    ];

    const killed = await new LocalViteThemeBuildRunner({
      maxDurationMs: 1,
    }).run(createInput(files));

    if (killed.success) throw new Error("the duration guard did not fire");
    expect(killed.errorMessage).toContain("TIMEOUT");
    expect(killed.errorMessage).toContain("maximum allowed duration");

    // The same Theme with a budget it can meet does build, so the failure above
    // is the guard and not a fixture that could never have compiled.
    const allowed = await releasedThemeBuildResult(
      new LocalViteThemeBuildRunner({
        maxDurationMs: BUILD_BUDGET_MS,
      }).run(createInput(files)),
    );
    expect(allowed.success).toBe(true);
  });

  it("enforces max source files limit", async () => {
    const runner = new LocalViteThemeBuildRunner({
      maxDurationMs: BUILD_BUDGET_MS,
      maxSourceFiles: 2,
    });

    const input = createInput([
      { path: "src/1.tsx", content: "export default () => 1;" },
      { path: "src/2.tsx", content: "export default () => 2;" },
      { path: "src/3.tsx", content: "export default () => 3;" },
    ]);

    const result = await releasedThemeBuildResult(runner.run(input));

    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.errorMessage).toContain("LIMIT_EXCEEDED");
      expect(result.errorMessage).toContain("max source files limit");
    }
  });

  it("enforces max source size limit", async () => {
    const runner = new LocalViteThemeBuildRunner({
      maxDurationMs: BUILD_BUDGET_MS,
      maxSourceSizeBytes: 50,
    });

    const input = createInput([
      {
        path: "src/pages/index.tsx",
        content:
          "export default function Home() { return <div>" +
          "x".repeat(100) +
          "</div>; }",
        isEntry: true,
      },
    ]);

    const result = await releasedThemeBuildResult(runner.run(input));

    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.errorMessage).toContain("LIMIT_EXCEEDED");
      expect(result.errorMessage).toContain("total source size");
    }
  });

  it("blocks theme virtual files located inside node_modules before write", async () => {
    const runner = new LocalViteThemeBuildRunner({ maxDurationMs: BUILD_BUDGET_MS });

    const attackPaths = [
      "node_modules/vite/x.js",
      "src/node_modules/evil.ts",
      "node_modules/.bin/vite",
    ];

    for (const attackPath of attackPaths) {
      const input = createInput([
        {
          path: attackPath,
          content: "malicious code",
        },
      ]);

      const result = await releasedThemeBuildResult(runner.run(input));

      expect(result.success).toBe(false);
      if (!result.success) {
        expect(result.errorMessage).toContain("RESERVED_THEME_PATH");
      }
    }
  });

  it("enforces maxOutputSizeBytes preflight limit", async () => {
    const runner = new LocalViteThemeBuildRunner({
      maxDurationMs: BUILD_BUDGET_MS,
      maxOutputSizeBytes: 10, // 10 bytes limit
    });

    const input = createInput([
      {
        path: "src/pages/index.tsx",
        content:
          "export default function Home() { return <div>Normal size</div>; }",
        isEntry: true,
      },
    ]);

    const result = await releasedThemeBuildResult(runner.run(input));

    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.errorMessage).toContain("LIMIT_EXCEEDED");
      expect(result.errorMessage).toContain("Theme dist output");
    }
  });

  it("enforces maxOutputFiles preflight limit", async () => {
    const runner = new LocalViteThemeBuildRunner({
      maxDurationMs: BUILD_BUDGET_MS,
      maxOutputFiles: 1, // Only 1 file allowed, but Vite build produces index.html + js + css (>= 2)
    });

    const input = createInput([
      {
        path: "src/styles/global.css",
        content: '@import "tailwindcss";',
      },
      {
        path: "src/pages/index.tsx",
        content: "export default function Home() { return <div>Home</div>; }",
        isEntry: true,
      },
    ]);

    const result = await releasedThemeBuildResult(runner.run(input));

    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.errorMessage).toContain("LIMIT_EXCEEDED");
      expect(result.errorMessage).toContain("file count");
    }
  });
});

describe(
  "build output stays free of editor annotations",
  { timeout: 60_000 },
  () => {
    it("never ships Theme source positions in a build artifact", async () => {
      // Build Preview shows an immutable artifact and carries no editor channel,
      // so source positions would be unreadable weight — and would place Theme
      // source paths into stored build output.
      const runner = new LocalViteThemeBuildRunner({ maxDurationMs: BUILD_BUDGET_MS });
      const result = await heldThemeBuildResult(runner.run({
        buildId: "loc-build",
        storefrontId: "storefront-1",
        themeId: "theme-1",
        sourceRevisionId: "rev-1",
        revisionNumber: 1,
        entry: "src/routes/index.tsx",
        inputHash: "a".repeat(64),
        compilerId: "tailwind-v4-build",
        compilerVersion: withThemeManagedStartBuildIdentity(TAILWIND_VERSION),
        toolchainId: START_TOOLCHAIN.id,
        files: STARTER_THEME_FILES as never,
      } as never));

      expect(
        result.success,
        result.success ? undefined : result.errorMessage,
      ).toBe(true);
      if (!result.success) return;

      const allOutput = result.artifacts
        .filter((artifact) => artifact.path.endsWith(".js"))
        .map((artifact) =>
          typeof artifact.content === "string"
            ? artifact.content
            : new TextDecoder().decode(artifact.content as Uint8Array),
        )
        .join("");

      expect(allOutput).not.toContain("data-morph-loc");
    });
  },
);
