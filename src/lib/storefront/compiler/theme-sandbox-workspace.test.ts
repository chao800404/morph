// @vitest-environment node
import { localThemeToolchainModules, localThemeToolchainRoot } from "./local-theme-toolchain";
import { describe, expect, it, vi } from "vitest";
import { ATOMIC_WRITE_TEMP_PATTERN } from "./atomic-write-temp";
import {
  materializeThemeSandboxWorkspace,
  planThemeSandboxWorkspace,
  prepareThemeSandboxWorkspace,
  runWithConcurrency,
  unplannedWorkspaceFiles,
} from "./theme-sandbox-workspace";
import { DEFAULT_APPROVED_DEPENDENCIES } from "./sandbox-vite-theme-build-runner.types";
import { STARTER_THEME_FILES } from "@/lib/storefront/starter-theme-files";
import { START_TOOLCHAIN } from "./sandbox-toolchain.test-support";

const CARD = `import type { ThemeContentFields } from "../morph/content-fields";

export const contentFields = {
  heading: { type: "text", label: "Heading" },
  items: {
    type: "array",
    label: "Items",
    fields: { title: { type: "text", label: "Title" } },
  },
} as const satisfies ThemeContentFields;

export default function Card({ heading, items = [] }) {
  return (
    <section>
      <h1>{heading}</h1>
      {items.map((item, index) => (
        <p key={item.id}>{item.title}</p>
      ))}
    </section>
  );
}
`;

const prepare = async (mode: "build" | "preview-server") => {
  const written = new Map<string, string>();
  const result = await prepareThemeSandboxWorkspace({
    session: {
      async mkdir() {},
      async writeFile(path, content) {
        written.set(path, String(content));
      },
    },
    files: [
      { path: "src/components/Card.tsx", content: CARD },
      {
        path: "src/pages/index.tsx",
        content: `import Card from "../components/Card";\nexport default () => <Card />;\n`,
      },
    ],
    entry: "src/pages/index.tsx",
    buildId: "workspace-test",
    approvedDependencies: new Set(DEFAULT_APPROVED_DEPENDENCIES),
    mode,
  });
  return {
    result,
    card: written.get("/workspace/src/components/Card.tsx") ?? "",
    viteConfig: written.get("/workspace/vite.config.ts") ?? "",
    indexHtml: written.get("/workspace/index.html") ?? "",
  };
};

describe("laying out the workspace a Theme is served from", () => {
  it.each([
    {
      mode: "preview-server" as const,
      previewRuntime: "start" as const,
      allowed: true,
    },
    {
      mode: "preview-server" as const,
      previewRuntime: "client" as const,
      allowed: false,
    },
    {
      mode: "build" as const,
      previewRuntime: "start" as const,
      allowed: true,
    },
  ])(
    "only relaxes server imports for Start-compiled outputs: $mode / $previewRuntime",
    ({ mode, previewRuntime, allowed }) => {
      const plan = planThemeSandboxWorkspace({
        files: [
          ...STARTER_THEME_FILES,
          {
            path: "src/helper.server.ts",
            content: "export const read = () => 'server';",
          },
          {
            path: "src/routes/helper.tsx",
            content: `import { createFileRoute } from '@tanstack/react-router';
import { createServerFn } from '@tanstack/react-start';
import { read } from '../helper.server';
const fn = createServerFn().handler(() => read());
export const Route = createFileRoute('/helper')({ loader: () => fn() });`,
          },
        ],
        entry: "src/routes/index.tsx",
        buildId: "server-boundary-wiring",
        approvedDependencies: new Set(DEFAULT_APPROVED_DEPENDENCIES),
        mode,
        previewRuntime,
      });
      expect(plan.ok).toBe(allowed);
    },
  );
  it("runs the preview's diagnostic script before either module graph", async () => {
    const { indexHtml } = await prepare("preview-server");
    const diagnostic = indexHtml.indexOf("morph:storefront-preview-diagnostic");
    expect(diagnostic).toBeGreaterThan(-1);
    expect(diagnostic).toBeLessThan(indexHtml.indexOf('src="/__entry.tsx"'));
    expect(diagnostic).toBeLessThan(
      indexHtml.indexOf('src="/src/morph/preview-bridge.ts"'),
    );
  });

  it("leaves the diagnostic script out of a build", async () => {
    const { indexHtml } = await prepare("build");
    expect(indexHtml).not.toContain("morph:storefront-preview-diagnostic");
  });

  it("removes regular files left by an older workspace plan", async () => {
    const deleted: string[] = [];
    const written: string[] = [];
    await materializeThemeSandboxWorkspace(
      {
        async mkdir() {},
        async writeFile(path) {
          written.push(path);
        },
        async listFiles() {
          return {
            success: true,
            files: [
              {
                absolutePath: "/workspace/src/routes/index.tsx",
                type: "file" as const,
              },
              {
                absolutePath: "/workspace/src/routes/deleted.tsx",
                type: "file" as const,
              },
              {
                absolutePath: "/workspace/.morph-preview-workspace.sha256",
                type: "file" as const,
              },
              {
                absolutePath: "/workspace/node_modules",
                type: "symlink" as const,
              },
              {
                absolutePath: "/workspace/node_modules/.vite/deps/react.js",
                type: "file" as const,
              },
              {
                absolutePath: "/workspace/src/routeTree.gen.ts",
                type: "file" as const,
              },
              {
                absolutePath: "/workspace/.vite/deps/chunk.js",
                type: "file" as const,
              },
            ],
          };
        },
        async deleteFile(path) {
          deleted.push(path);
        },
      },
      [
        {
          path: "/workspace/src/routes/index.tsx",
          content: "export default function Page() {}",
        },
      ],
    );

    expect(deleted).toEqual(["/workspace/src/routes/deleted.tsx"]);
    expect(written).toEqual(["/workspace/src/routes/index.tsx"]);
  });

  it("leaves a local dev server's Vite cache and a legacy node_modules moved aside alone, and nothing else under .morph", () => {
    const listed = [
      "/workspace/.morph/vite-cache/node_modules/.vite/deps/react.js",
      "/workspace/.morph/vite-cache/node_modules.legacy-1765400000000-abcd1234/.vite/deps/_metadata.json",
      "/workspace/.morph/vite-cache-other/chunk.js",
      "/workspace/.morph/notes.ts",
      "/workspace/src/routes/index.tsx",
    ].map((absolutePath) => ({ absolutePath, type: "file" }));
    expect(
      unplannedWorkspaceFiles(listed, [
        { path: "/workspace/src/routes/index.tsx", content: "" },
      ]),
    ).toEqual([
      "/workspace/.morph/vite-cache-other/chunk.js",
      "/workspace/.morph/notes.ts",
    ]);
  });

  it("tolerates FileNotFoundError when a stale file was already removed", async () => {
    const deleted: string[] = [];
    const written: string[] = [];

    await materializeThemeSandboxWorkspace(
      {
        async mkdir() {},
        async writeFile(path) {
          written.push(path);
        },
        async listFiles() {
          return {
            success: true,
            files: [
              {
                absolutePath: "/workspace/src/routes/deleted.tsx",
                type: "file" as const,
              },
            ],
          };
        },
        async deleteFile(path) {
          deleted.push(path);
          const error = new Error(`File not found: ${path}`);
          error.name = "FileNotFoundError";
          throw error;
        },
      },
      [
        {
          path: "/workspace/src/routes/index.tsx",
          content: "export default function Page() {}",
        },
      ],
    );

    expect(deleted).toEqual(["/workspace/src/routes/deleted.tsx"]);
    expect(written).toEqual(["/workspace/src/routes/index.tsx"]);
  });

  it("refuses to materialize when it cannot see what is already there", async () => {
    // Reconciliation is the only thing standing between a warm sandbox and a
    // deleted component that still satisfies an old import. A listing that
    // failed says nothing about what is on disk, and carrying on would write
    // the new plan over an unknown workspace while reporting success.
    const deleted: string[] = [];
    const written: string[] = [];

    await expect(
      materializeThemeSandboxWorkspace(
        {
          async mkdir() {},
          async writeFile(path) {
            written.push(path);
          },
          async listFiles() {
            return { success: false, files: [] };
          },
          async deleteFile(path) {
            deleted.push(path);
          },
        },
        [
          {
            path: "/workspace/src/routes/index.tsx",
            content: "export default function Page() {}",
          },
        ],
      ),
    ).rejects.toThrow(/existing Theme preview workspace/i);

    expect(deleted).toEqual([]);
    expect(written).toEqual([]);
  });

  it("materializes for a writer that cannot reconcile at all", async () => {
    // A build lays out a fresh container, so it has no prior plan to remove
    // and no reason to carry the two calls that would do it. Requiring them
    // would make the build path fail on a capability it does not need.
    const written: string[] = [];

    await materializeThemeSandboxWorkspace(
      {
        async mkdir() {},
        async writeFile(path) {
          written.push(path);
        },
      },
      [
        {
          path: "/workspace/src/routes/index.tsx",
          content: "export default function Page() {}",
        },
      ],
    );

    expect(written).toEqual(["/workspace/src/routes/index.tsx"]);
  });

  it("creates each directory once and bounds independent file writes", async () => {
    const directories: string[] = [];
    const written: string[] = [];
    let activeWrites = 0;
    let maximumActiveWrites = 0;
    const result = await prepareThemeSandboxWorkspace({
      session: {
        async mkdir(path) {
          directories.push(path);
        },
        async writeFile(path) {
          written.push(path);
          activeWrites += 1;
          maximumActiveWrites = Math.max(maximumActiveWrites, activeWrites);
          await new Promise((resolve) => setTimeout(resolve, 1));
          activeWrites -= 1;
        },
      },
      files: [
        { path: "src/components/Card.tsx", content: CARD },
        {
          path: "src/components/SecondCard.tsx",
          content: CARD.replace("Card", "SecondCard"),
        },
        {
          path: "src/pages/index.tsx",
          content: `import Card from "../components/Card";\nexport default () => <Card />;\n`,
        },
      ],
      entry: "src/pages/index.tsx",
      buildId: "concurrency-test",
      approvedDependencies: new Set(DEFAULT_APPROVED_DEPENDENCIES),
      mode: "preview-server",
    });

    expect(result.ok).toBe(true);
    expect(new Set(directories).size).toBe(directories.length);
    expect(new Set(written).size).toBe(written.length);
    expect(maximumActiveWrites).toBeGreaterThan(1);
    expect(maximumActiveWrites).toBeLessThanOrEqual(8);
  });

  it("validates the complete plan before it touches the workspace", async () => {
    const mkdir = vi.fn(async () => {});
    const writeFile = vi.fn(async () => {});
    const result = await prepareThemeSandboxWorkspace({
      session: { mkdir, writeFile },
      files: [
        {
          path: "src/pages/index.tsx",
          content: `export default () => <p>Invalid config</p>;\n`,
        },
        {
          path: "tsconfig.json",
          content: JSON.stringify({ extends: "@company/tsconfig" }),
        },
      ],
      entry: "src/pages/index.tsx",
      buildId: "invalid-plan-test",
      approvedDependencies: new Set(DEFAULT_APPROVED_DEPENDENCIES),
      mode: "preview-server",
    });

    expect(result.ok).toBe(false);
    expect(mkdir).not.toHaveBeenCalled();
    expect(writeFile).not.toHaveBeenCalled();
  });

  it("keeps a repeated row addressable even though the declaration is lifted", async () => {
    // The two passes disagree if they run the other way round: lifting the
    // declaration first leaves nothing exported to read, every row field is
    // judged undeclared, and nothing repeated stays editable.
    const { card, result } = await prepare("preview-server");

    expect(card).toContain(
      "data-storefront-field-path={`items.${index}.title`}",
    );
    expect(card).toContain('data-storefront-field="title"');
    expect(card).toContain("data-storefront-item-id={item?.id}");

    // And the lift still happened, so the module is a Fast Refresh boundary.
    expect(card).not.toContain("export const contentFields");
    expect(card).toContain("const contentFields = {");
    expect(result.ok && result.hoistedContentFields).toContain(
      "src/components/Card.tsx",
    );
  });

  it("records where each annotated element sits in the author's own file", async () => {
    const { card } = await prepare("preview-server");
    // Derived from the author's own file rather than hardcoded, because that
    // is exactly the claim: the position survives the lift, which blanks its
    // keyword in place rather than moving a byte.
    const lines = CARD.split("\n");
    const line = lines.findIndex((text) => text.includes("<h1>")) + 1;
    // The `<` itself, one-based: the same position the parsed source keys the
    // element by, which is what lets the Inspector look it up.
    const column = lines[line - 1]!.indexOf("<h1>") + 1;
    expect(card).toContain(
      `data-morph-loc="src/components/Card.tsx:${line}:${column}"`,
    );
  });

  it("names the top-level field an element shows", async () => {
    const { card } = await prepare("preview-server");
    expect(card).toContain('data-storefront-field="heading"');
  });

  it("serves preview assets and HMR from the preview-only URL namespace", async () => {
    const { viteConfig } = await prepare("preview-server");

    expect(viteConfig).toContain("const isLivePreview = true");
    expect(viteConfig).toContain('"/__morph-theme-preview__/"');
    expect(viteConfig).toContain('? { path: "hmr" }');
    // Polling sees every file; a save's temporary file is none of the
    // Theme's (atomicWriteTempPath).
    expect(viteConfig).toContain(
      `? { usePolling: true, interval: 100, ignored: [${ATOMIC_WRITE_TEMP_PATTERN}] }`,
    );
    expect(viteConfig).toContain('name: "morph-preview-http-hmr"');
    expect(viteConfig).toContain('name: "morph-preview-svg-isolation"');
    expect(viteConfig).toContain('name: "morph-preview-root-public"');
    // router-core's browser entries are pre-bundled; see
    // THEME_PREVIEW_DEP_OPTIMIZE_INCLUDES.
    expect(viteConfig).toContain('"@tanstack/router-core/ssr/client"');
    expect(viteConfig).toContain('"@tanstack/router-core/isServer"');
    expect(viteConfig).toContain(
      "...(previewRootPublicPlugin ? [previewRootPublicPlugin] : [])",
    );
    expect(viteConfig).toContain('"/__morph-theme-preview__/_morph/hmr"');
    expect(viteConfig).toContain("__morphApplyViteHmrPayload");
  });

  it("maps root-path public/ URLs in the Live Preview only, never in a build", async () => {
    // A build serves public/ at the root already; what it produces is what
    // the storefront serves, so the preview's mapping has no place in it.
    const { viteConfig } = await prepare("build");
    expect(viteConfig).toContain("const previewRootPublicPlugin = null;");
    expect(viteConfig).not.toContain('name: "morph-preview-root-public"');
  });

  it("carries the inert request record in the Live Preview only, never in a build", async () => {
    // The same config text whether or not the record is on: the container's
    // environment turns it on, so no workspace file changes with it.
    const preview = (await prepare("preview-server")).viteConfig;
    expect(preview).toContain('name: "morph-preview-request-trace"');
    expect(preview).toContain(
      'process.env.MORPH_PREVIEW_REQUEST_TRACE !== "1"',
    );
    expect(preview).toContain(
      "...(previewRequestTracePlugin ? [previewRequestTracePlugin] : []),",
    );
    const build = (await prepare("build")).viteConfig;
    expect(build).toContain("const previewRequestTracePlugin = null;");
    expect(build).not.toContain('name: "morph-preview-request-trace"');
  });

  it("never lets the Live Preview's dev server close an idle connection, in both runtimes", async () => {
    // workerd's container connection pool keeps idle connections 5 s, as
    // Node's server does; see theme-preview-keep-idle-connections.ts.
    const preview = (await prepare("preview-server")).viteConfig;
    expect(preview).toContain('name: "morph-preview-keep-idle-connections"');
    // Once in the full Start preview's plugins, once in the client-only one's.
    expect(
      preview.split(
        "...(previewKeepIdleConnectionsPlugin ? [previewKeepIdleConnectionsPlugin] : []),",
      ).length - 1,
    ).toBe(2);
    const build = (await prepare("build")).viteConfig;
    expect(build).toContain("const previewKeepIdleConnectionsPlugin = null;");
    expect(build).not.toContain('name: "morph-preview-keep-idle-connections"');
  });

  it("leaves authored route modules for the generated preview entry to accept", async () => {
    const written = new Map<string, string>();
    const result = await prepareThemeSandboxWorkspace({
      session: {
        async mkdir() {},
        async writeFile(path, content) {
          written.set(path, String(content));
        },
      },
      files: [
        {
          path: "morph.theme.json",
          content: JSON.stringify({ router: { framework: "tanstack-start" } }),
        },
        {
          path: "src/router.tsx",
          content: "export function getRouter() { return null; }",
        },
        {
          path: "src/routes/__root.tsx",
          content: "export const Route = createRootRoute({});",
        },
        {
          path: "src/routes/index.tsx",
          content: 'export const Route = createFileRoute("/")({});',
        },
      ],
      entry: "src/routes/index.tsx",
      buildId: "route-hmr-test",
      approvedDependencies: new Set(DEFAULT_APPROVED_DEPENDENCIES),
      mode: "preview-server",
    });

    expect(result.ok).toBe(true);
    const viteConfig = written.get("/workspace/vite.config.ts") ?? "";
    expect(viteConfig).toContain("const previewRouteSourcePatterns = [");
    expect(viteConfig).toContain('"/workspace/src/routes/__root.tsx"');
    expect(viteConfig).toContain('"/workspace/src/routes/index.tsx"');
    expect(viteConfig).toContain("/\\/node_modules\\//");
    expect(viteConfig).toContain(
      "viteReact({ exclude: previewReactExcludePatterns })",
    );
  });

  it("serves authenticated draft content from inside the preview workspace", async () => {
    const written = new Map<string, string>();
    const result = await prepareThemeSandboxWorkspace({
      session: {
        async mkdir() {},
        async writeFile(path, content) {
          written.set(path, String(content));
        },
      },
      files: [
        {
          path: "src/pages/index.tsx",
          content: "export default () => <main />;\n",
        },
      ],
      entry: "src/pages/index.tsx",
      buildId: "preview-content-test",
      approvedDependencies: new Set(DEFAULT_APPROVED_DEPENDENCIES),
      mode: "preview-server",
      previewContent: {
        templates: {
          index: {
            slots: { hero: { heading: "Stored draft" } },
            hiddenSlots: [],
          },
        },
        pages: {},
      },
    });

    expect(result.ok).toBe(true);
    // The content travels as data: the module a page loads it from, and the
    // file the dev server's endpoint reads per request.
    expect(
      written.get("/workspace/src/morph/preview-content-snapshot.ts"),
    ).toContain('heading":"Stored draft');
    expect(written.get("/workspace/.morph-preview-content.json")).toContain(
      'heading":"Stored draft',
    );
    // Never in the code or the Vite config, so changing it changes neither.
    expect(
      written.get("/workspace/src/morph/preview-content.ts"),
    ).not.toContain("Stored draft");
    expect(written.get("/workspace/vite.config.ts")).not.toContain(
      "Stored draft",
    );
    expect(written.get("/workspace/vite.config.ts")).toContain(
      'name: "morph-preview-content"',
    );
    expect(written.get("/workspace/vite.config.ts")).toContain(
      'normalizedResolved.includes("/node_modules/.vite/")',
    );
  });

  it("names the container's roots in the config, where the toolchain runs there", async () => {
    const { viteConfig } = await prepare("preview-server");

    // Every path the generated config resolves at runtime is the container's.
    expect(viteConfig).toContain('root: "/workspace"');
    expect(viteConfig).toContain(
      `allow: ["/workspace","${START_TOOLCHAIN.root}/node_modules"]`,
    );
    expect(viteConfig).toContain('path.relative("/workspace", resolved)');
    expect(viteConfig).toContain(
      'resolved = path.resolve("/workspace", source.slice(1))',
    );
    expect(viteConfig).toContain(
      'const importerDir = importer ? path.dirname(importer) : "/workspace";',
    );
    expect(viteConfig).toContain(
      '!normalizedResolved.startsWith("/workspace")',
    );
    expect(viteConfig).toContain(
      `source.startsWith("/@fs${START_TOOLCHAIN.root}/node_modules/")`,
    );
    for (const outDir of ["runtime", "preview"]) {
      expect(viteConfig).toContain(`"/workspace/dist/${outDir}"`);
    }
  });

  it("puts a caller's host root in the config while plan paths stay the workspace's", async () => {
    // A root with a space and a quote: a filesystem path may contain both, and
    // the generated config is text that must survive either.
    const hostRoot = '/tmp/morph theme "quoted"/workspace';
    const toolchainRoot = "/repo/morph";
    const plan = planThemeSandboxWorkspace({
      files: [
        {
          path: "morph.theme.json",
          content: JSON.stringify({ router: { framework: "tanstack-start" } }),
        },
        {
          path: "src/router.tsx",
          content: "export function getRouter() { return null; }",
        },
        {
          path: "src/routes/__root.tsx",
          content: "export const Route = createRootRoute({});",
        },
        {
          path: "src/routes/index.tsx",
          content: 'export const Route = createFileRoute("/")({});',
        },
      ],
      entry: "src/routes/index.tsx",
      buildId: "host-root-test",
      approvedDependencies: new Set(DEFAULT_APPROVED_DEPENDENCIES),
      mode: "preview-server",
      hostWorkspaceRoot: hostRoot,
      toolchainRoot,
    });

    expect(plan.ok).toBe(true);
    if (!plan.ok) return;
    const configFile = plan.workspaceFiles.find(
      (file) => file.path === "/workspace/vite.config.ts",
    );
    const config =
      configFile && "content" in configFile ? configFile.content : "";
    // `JSON.stringify` is what a quote in a path has to travel through, so the
    // escaped form is the exact string the config is expected to contain.
    const root = JSON.stringify(hostRoot);

    expect(config).toContain(`root: ${root}`);
    expect(config).toContain(`path.relative(${root}, resolved)`);
    expect(config).toContain(
      `resolved = path.resolve(${root}, source.slice(1))`,
    );
    expect(config).toContain(
      `const importerDir = importer ? path.dirname(importer) : ${root};`,
    );
    expect(config).toContain(`!normalizedResolved.startsWith(${root})`);
    expect(config).toContain(`${JSON.stringify(`${hostRoot}/dist/preview`)}`);
    expect(config).toContain(
      `allow: [${root},${JSON.stringify(`${toolchainRoot}/node_modules`)}]`,
    );
    expect(config).toContain(
      `source.startsWith(${JSON.stringify(`/@fs${toolchainRoot}/node_modules/`)})`,
    );
    // The route modules Vite must not treat as a Refresh boundary are named
    // where they really are, or the exclusion matches nothing.
    expect(config).toContain(
      `${JSON.stringify(`${hostRoot}/src/routes/index.tsx`)}`,
    );
    // Aliases point into the real root too.
    expect(config).toMatch(/themeAliasDefinitions = \[/);
    expect(config).not.toContain('root: "/workspace"');

    // And the plan's own paths do not move: a writer is still what decides
    // where those land, which is why the local transport translates them.
    expect(config).not.toContain(`${hostRoot}/vite.config.ts`);
    expect(plan.workspaceFiles.map((file) => file.path)).toContain(
      "/workspace/vite.config.ts",
    );
  });

  it("keeps a project's own build configuration and route tree out of the workspace it lays out", () => {
    const AUTHORED_CONFIG = "export default { authored: true };";
    const plan = planThemeSandboxWorkspace({
      files: [
        {
          path: "src/router.tsx",
          content: "export function getRouter() { return null; }",
        },
        {
          path: "src/routes/__root.tsx",
          content: "export const Route = createRootRoute({});",
        },
        {
          path: "src/routes/index.tsx",
          content: 'export const Route = createFileRoute("/")({});',
        },
        { path: "vite.config.ts", content: AUTHORED_CONFIG },
        { path: "wrangler.jsonc", content: '{ "name": "authored" }' },
        { path: "src/routeTree.gen.ts", content: "// authored" },
      ],
      entry: "src/routes/index.tsx",
      buildId: "source-only-test",
      approvedDependencies: new Set(DEFAULT_APPROVED_DEPENDENCIES),
      mode: "preview-server",
    });

    expect(plan.ok).toBe(true);
    if (!plan.ok) return;
    const byPath = new Map(
      plan.workspaceFiles.map((file) => [
        file.path,
        "content" in file ? file.content : "",
      ]),
    );
    // The platform's own configuration, not the author's.
    expect(byPath.get("/workspace/vite.config.ts")).not.toContain("authored");
    expect(byPath.has("/workspace/wrangler.jsonc")).toBe(false);
    expect(byPath.has("/workspace/src/routeTree.gen.ts")).toBe(false);
    expect(byPath.has("/workspace/src/routes/index.tsx")).toBe(true);
  });

  it("leaves a build with the Theme exactly as the author wrote it", async () => {
    const { card, result, viteConfig } = await prepare("build");

    expect(card).toBe(CARD);
    expect(card).toContain("export const contentFields");
    expect(card).not.toContain("data-morph-loc");
    expect(card).not.toContain("data-storefront-field");
    expect(result.ok && result.hoistedContentFields).toEqual([]);
    expect(result.ok && result.annotatedElements).toEqual({});
    expect(viteConfig).toContain("const isLivePreview = false");
    expect(viteConfig).toContain("watch: isLivePreview");
  });

  describe("the preview's vite.config.ts across a page add", () => {
    const PAGE = {
      path: "src/routes/about.tsx",
      content: `import { createFileRoute } from "@tanstack/react-router";
export const Route = createFileRoute("/about")({ component: () => <main></main> });
`,
    };
    const viteConfigFor = (
      previewRuntime: "start" | "client",
      extra: ReadonlyArray<{ path: string; content: string }>,
    ) => {
      const plan = planThemeSandboxWorkspace({
        files: [...STARTER_THEME_FILES, ...extra],
        entry: "src/routes/index.tsx",
        buildId: "route-set",
        approvedDependencies: new Set(DEFAULT_APPROVED_DEPENDENCIES),
        mode: "preview-server",
        previewRuntime,
      });
      if (!plan.ok) throw new Error(`plan refused at ${plan.stage}`);
      const config = plan.workspaceFiles.find(
        (file) => file.path === "/workspace/vite.config.ts",
      );
      return config && "content" in config ? String(config.content) : "";
    };

    // A changed config makes the running Vite restart itself, and makes the
    // Sandbox start treat the change as a platform change. The full Start
    // preview never reads the route list (its viteReact() takes no exclude),
    // so its config must not carry one.
    it("is the same bytes in the full Start preview", () => {
      const before = viteConfigFor("start", []);
      expect(before).toContain("tanstackStart()");
      expect(before).toContain('name: "morph-preview-ssr-route-delete"');
      expect(viteConfigFor("start", [PAGE])).toBe(before);
    });

    it("still lists the route for the client-only preview, which excludes it from Fast Refresh", () => {
      const clientConfig = viteConfigFor("client", [PAGE]);
      expect(clientConfig).toContain('"/workspace/src/routes/about.tsx"');
      expect(clientConfig).toContain("const previewSsrRouteDeletePlugin = null;");
      expect(clientConfig).not.toContain('name: "morph-preview-ssr-route-delete"');
    });

    it("never includes the SSR deleted-route HMR guard in a build", () => {
      const plan = planThemeSandboxWorkspace({
        files: [...STARTER_THEME_FILES],
        entry: "src/routes/index.tsx",
        buildId: "route-set-build",
        approvedDependencies: new Set(DEFAULT_APPROVED_DEPENDENCIES),
        mode: "build",
        previewRuntime: "start",
      });
      if (!plan.ok) throw new Error(`plan refused at ${plan.stage}`);
      const config = plan.workspaceFiles.find(
        (file) => file.path === "/workspace/vite.config.ts",
      );
      const viteConfig =
        config && "content" in config ? String(config.content) : "";
      expect(viteConfig).toContain("const previewSsrRouteDeletePlugin = null;");
      expect(viteConfig).not.toContain('name: "morph-preview-ssr-route-delete"');
    });
  });
});

describe("what a build is given", () => {
  it("ships none of the editor's attributes, including hand-written ones", async () => {
    const { card, result } = await prepare("build");
    expect(card).not.toContain("data-storefront-field");
    expect(card).not.toContain("data-morph-loc");
    expect(result.ok && result.strippedEditorMarkers).toEqual({});
  });

  it("strips a marker the author wrote, and keeps their own attributes", async () => {
    const written = new Map<string, string>();
    const result = await prepareThemeSandboxWorkspace({
      session: {
        async mkdir() {},
        async writeFile(path, content) {
          written.set(path, String(content));
        },
      },
      files: [
        {
          path: "src/components/Marked.tsx",
          content: `export default function Marked({ heading }) {
  return <h1 data-storefront-field="heading" data-analytics-id="cta">{heading}</h1>;
}
`,
        },
        {
          path: "src/pages/index.tsx",
          content: `import Marked from "../components/Marked";\nexport default () => <Marked />;\n`,
        },
      ],
      entry: "src/pages/index.tsx",
      buildId: "strip-test",
      approvedDependencies: new Set(DEFAULT_APPROVED_DEPENDENCIES),
      mode: "build",
    });

    const marked = written.get("/workspace/src/components/Marked.tsx") ?? "";
    expect(marked).not.toContain("data-storefront-field");
    expect(marked).toContain('data-analytics-id="cta"');
    expect(result.ok && result.strippedEditorMarkers).toEqual({
      "src/components/Marked.tsx": 1,
    });
  });
});

describe("runWithConcurrency", () => {
  it("takes no item after a failure, and rejects only once the running ones finish", async () => {
    const started: number[] = [];
    const finished: number[] = [];
    let release!: () => void;
    const slow = new Promise<void>((resolve) => (release = resolve));

    const run = runWithConcurrency([1, 2, 3, 4, 5], 2, async (item) => {
      started.push(item);
      if (item === 1) await slow;
      if (item === 2) throw new Error("disk full");
      finished.push(item);
    });
    let settled = false;
    void run.catch(() => undefined).then(() => (settled = true));

    await new Promise((resolve) => setTimeout(resolve, 10));
    // Item 1 is still running, so the failure is not reported yet.
    expect(settled).toBe(false);
    release();

    await expect(run).rejects.toThrow("disk full");
    expect(started).toEqual([1, 2]);
    expect(finished).toEqual([1]);
  });
});

describe("the Morph SDK in a Theme workspace", () => {
  const SDK_ROUTE = {
    path: "src/routes/sdk.tsx",
    content: `import { createFileRoute } from "@tanstack/react-router";
import { createServerFn } from "@tanstack/react-start";
import { morph } from "@morph/sdk/start";
const read = createServerFn().handler(() => morph.pages.get("/"));
export const Route = createFileRoute("/sdk")({ loader: () => read() });
`,
  };

  const plan = (
    mode: "build" | "preview-server",
    hostWorkspaceRoot?: string,
  ) => {
    const planned = planThemeSandboxWorkspace({
      files: [
        ...STARTER_THEME_FILES,
        SDK_ROUTE,
        // A Theme file at the platform's path is replaced, never used.
        {
          path: ".morph/sdk/start/index.ts",
          content: "export const morph = 1;",
        },
      ],
      entry: "src/routes/index.tsx",
      buildId: "morph-sdk-alias",
      approvedDependencies: new Set(DEFAULT_APPROVED_DEPENDENCIES),
      mode,
      previewRuntime: "client",
      hostWorkspaceRoot,
      toolchainRoot: localThemeToolchainRoot("tanstack-start"),
    });
    if (!planned.ok) throw new Error(planned.errorMessage);
    return planned;
  };

  it.each(["build", "preview-server"] as const)(
    "writes the platform's SDK copy and aliases both names to it: %s",
    (mode) => {
      const planned = plan(mode);
      const byPath = new Map(
        planned.workspaceFiles.map((file) => [
          file.path,
          "content" in file ? file.content : "",
        ]),
      );
      const entry = byPath.get("/workspace/.morph/sdk/start/index.ts") ?? "";
      expect(entry).toContain("x-morph-content-origin");
      expect(entry).not.toContain("export const morph = 1;");
      expect(byPath.has("/workspace/.morph/sdk/src/client.ts")).toBe(true);
      const config = byPath.get("/workspace/vite.config.ts") ?? "";
      expect(config).toContain(
        'path.join("/workspace", ".morph/sdk/start/index.ts")',
      );
      expect(config).toContain("alias: [...morphSdkAliases, ...themeAliases]");
    },
  );

  it.each(["build", "preview-server"] as const)(
    "puts a Start runtime build's prerender server on 127.0.0.1: %s",
    (mode) => {
      // Start prerenders by fetching a Vite preview server it starts itself.
      // On Vite's default "localhost" the build container binds ::1 while
      // the fetch connects to 127.0.0.1 (ECONNREFUSED; PR #461 CI, a home
      // set to SSG). The native wrapper pins the same host. Only the runtime
      // build sets it; nothing else starts a preview server from this config.
      const config =
        plan(mode).workspaceFiles.find(
          (file) => file.path === "/workspace/vite.config.ts",
        ) ?? null;
      const source = config && "content" in config ? config.content : "";
      expect(source).toContain(
        'preview: isStartRuntimeBuild ? { host: "127.0.0.1" } : undefined,',
      );
    },
  );

  it("resolves @morph/sdk and @morph/sdk/start through the generated Vite config, and nothing else under the name", async () => {
    const fs = await import("node:fs");
    const os = await import("node:os");
    const nodePath = await import("node:path");
    const { loadLocalStartToolchain } = await import("./local-theme-toolchain");
    const { createServer } = (await loadLocalStartToolchain()).vite;
    const root = fs.realpathSync(
      fs.mkdtempSync(nodePath.join(os.tmpdir(), "morph-sdk-alias-")),
    );
    const planned = plan("preview-server", root);
    for (const file of planned.workspaceFiles) {
      if (!("content" in file)) continue;
      const target = nodePath.join(root, file.path.slice("/workspace/".length));
      fs.mkdirSync(nodePath.dirname(target), { recursive: true });
      fs.writeFileSync(target, file.content);
    }
    // The config's own imports (the Vite plugins) resolve from the toolchain.
    fs.symlinkSync(
      localThemeToolchainModules("tanstack-start"),
      nodePath.join(root, "node_modules"),
    );
    const server = await createServer({
      configFile: nodePath.join(root, "vite.config.ts"),
      logLevel: "silent",
      server: { middlewareMode: true, hmr: false, watch: null },
    });
    try {
      const resolve = (source: string) =>
        server.environments.client.pluginContainer.resolveId(
          source,
          nodePath.join(root, SDK_ROUTE.path),
        );
      expect((await resolve("@morph/sdk/start"))?.id).toBe(
        nodePath.join(root, ".morph/sdk/start/index.ts"),
      );
      expect((await resolve("@morph/sdk"))?.id).toBe(
        nodePath.join(root, ".morph/sdk/src/index.ts"),
      );
      // The aliases match exactly; another name under @morph is an
      // unapproved package, not a path into the copy.
      await expect(resolve("@morph/sdk/src/client")).rejects.toThrow(
        "UNAPPROVED_DEPENDENCY",
      );
    } finally {
      await server.close();
      fs.rmSync(root, { recursive: true, force: true });
    }
  }, 60_000);
});

describe("Start preview SSR preTransformRequests wiring and dep-scan allowance", () => {
  const getViteConfig = (
    overrides: Partial<Parameters<typeof planThemeSandboxWorkspace>[0]> = {},
  ) => {
    const plan = planThemeSandboxWorkspace({
      files: STARTER_THEME_FILES,
      entry: "src/routes/index.tsx",
      buildId: "depscan-test",
      approvedDependencies: new Set(DEFAULT_APPROVED_DEPENDENCIES),
      mode: "preview-server",
      previewRuntime: "start",
      ...overrides,
    });
    if (!plan.ok) throw new Error(plan.errorMessage);
    const file = plan.workspaceFiles.find(
      (entry) => entry.path === "/workspace/vite.config.ts",
    );
    return file && "content" in file ? file.content : "";
  };

  it("wires morph-preview-ssr-pre-transform only for Start Live Preview, never builds or client-only previews", () => {
    const startPreview = getViteConfig({
      mode: "preview-server",
      previewRuntime: "start",
    });
    expect(startPreview).toContain(
      "const previewSsrPreTransformPlugin = isStartPreview",
    );
    expect(startPreview).toContain("morph-preview-ssr-pre-transform");
    // Only pushed in the isStartPreview branch, never in build/client-only branches.
    const startBranch = startPreview.slice(
      startPreview.indexOf(": isStartPreview\n? ["),
      startPreview.indexOf("    cloudflare({\n      viteEnvironment: { name: \"ssr\" },\n      inspectorPort: false,\n      persistState: false,"),
    );
    expect(startBranch).toContain("previewSsrPreTransformPlugin");
    expect(
      startPreview.split("previewSsrPreTransformPlugin").length - 1,
    ).toBe(3); // decl + truthy check + spread inside isStartPreview

    const buildConfig = getViteConfig({ mode: "build", previewRuntime: "start" });
    expect(buildConfig).toContain("const previewSsrPreTransformPlugin = isStartPreview");
    expect(buildConfig).toContain("const isStartPreview = false;");
    const clientPreview = getViteConfig({
      mode: "preview-server",
      previewRuntime: "client",
    });
    expect(clientPreview).toContain("const isStartPreview = false;");
  });

  it("allows Vite 8 dep-scan only for canonical Start default entries when @tanstack/react-start is approved", async () => {
    const fs = await import("node:fs");
    const os = await import("node:os");
    const nodePath = await import("node:path");
    const tempBase = fs.realpathSync(
      fs.mkdtempSync(nodePath.join(os.tmpdir(), "morph-depscan-")),
    );
    try {
      const workspaceRoot = nodePath.join(tempBase, "workspace");
      const toolchainRoot = nodePath.join(tempBase, "toolchain");
      const defaultEntryDir = nodePath.join(
        toolchainRoot,
        "node_modules/@tanstack/react-start/dist/plugin/default-entry",
      );
      const otherPkgFile = nodePath.join(
        toolchainRoot,
        "node_modules/react/index.js",
      );
      fs.mkdirSync(defaultEntryDir, { recursive: true });
      fs.mkdirSync(nodePath.dirname(otherPkgFile), { recursive: true });
      fs.mkdirSync(workspaceRoot, { recursive: true });
      for (const name of ["client.tsx", "server.ts", "start.ts"]) {
        fs.writeFileSync(nodePath.join(defaultEntryDir, name), "export {};\n");
      }
      fs.writeFileSync(otherPkgFile, "export {};\n");
      const symlinkEscape = nodePath.join(defaultEntryDir, "escape.ts");
      fs.symlinkSync(otherPkgFile, symlinkEscape);

      const loadEnforcer = (
        overrides: Partial<Parameters<typeof planThemeSandboxWorkspace>[0]> = {},
        command: "serve" | "build" = "serve",
      ) => {
        const config = getViteConfig({
          hostWorkspaceRoot: workspaceRoot,
          toolchainRoot,
          ...overrides,
        });
        const approvedMatch = config.match(/const approvedSet = new Set\((\[.*?\])\);/s);
        const startMatch = config.match(/const dependencyEnforcerPlugin = \{/);
        const endMatch = config.match(/\n\/\/ A Vite Web Worker/);
        if (!approvedMatch || !startMatch?.index || !endMatch?.index) {
          throw new Error("Could not extract dependencyEnforcerPlugin from generated config");
        }
        const isStartPreview = overrides.previewRuntime !== "client" && overrides.mode !== "build";
        const snippet = `
          const approvedSet = new Set(${approvedMatch[1]});
          const themeAliasDefinitions = [];
          const morphSdkModuleNames = new Set();
          const themeBaseUrlPlugin = null;
          const isStartPreview = ${isStartPreview};
          const isPreviewDevInfrastructure = () => false;
          let viteCommand = ${JSON.stringify(command)};
          ${config.slice(startMatch.index, endMatch.index)}
          return dependencyEnforcerPlugin;
        `;
        return new Function("path", "fs", snippet)(nodePath, fs) as {
          resolveId(
            source: string,
            importer: string,
            options?: { scan?: boolean },
          ): unknown;
        };
      };

      const enforcer = loadEnforcer();
      const indexHtml = nodePath.join(workspaceRoot, "index.html");
      // Allowed during serve dep-scan with index.html default importer
      for (const name of ["client.tsx", "server.ts", "start.ts"]) {
        expect(
          enforcer.resolveId(
            nodePath.join(defaultEntryDir, name),
            indexHtml,
            { scan: true },
          ),
        ).toBeNull();
      }
      // Refused when scan flag is absent or false
      expect(() =>
        enforcer.resolveId(
          nodePath.join(defaultEntryDir, "client.tsx"),
          indexHtml,
          { scan: false },
        ),
      ).toThrow("UNAPPROVED_DEPENDENCY_PATH");
      expect(() =>
        enforcer.resolveId(
          nodePath.join(defaultEntryDir, "client.tsx"),
          indexHtml,
        ),
      ).toThrow("UNAPPROVED_DEPENDENCY_PATH");
      // Refused when importer is a Theme source file
      expect(() =>
        enforcer.resolveId(
          nodePath.join(defaultEntryDir, "client.tsx"),
          nodePath.join(workspaceRoot, "src/routes/index.tsx"),
          { scan: true },
        ),
      ).toThrow("UNAPPROVED_DEPENDENCY_PATH");
      // Refused during build command
      expect(() =>
        loadEnforcer({}, "build").resolveId(
          nodePath.join(defaultEntryDir, "client.tsx"),
          indexHtml,
          { scan: true },
        ),
      ).toThrow("UNAPPROVED_DEPENDENCY_PATH");
      // Refused when @tanstack/react-start is not approved
      expect(() =>
        loadEnforcer({
          approvedDependencies: new Set(["react"]),
        }).resolveId(
          nodePath.join(defaultEntryDir, "client.tsx"),
          indexHtml,
          { scan: true },
        ),
      ).toThrow("UNAPPROVED_DEPENDENCY_PATH");
      // Refused for non-default-entry files, traversal, and symlink escape
      expect(() =>
        enforcer.resolveId(otherPkgFile, indexHtml, { scan: true }),
      ).toThrow("UNAPPROVED_DEPENDENCY_PATH");
      expect(() =>
        enforcer.resolveId(
          `${defaultEntryDir}/../../../../react/index.js`,
          indexHtml,
          { scan: true },
        ),
      ).toThrow("UNAPPROVED_DEPENDENCY_PATH");
      expect(() =>
        enforcer.resolveId(symlinkEscape, indexHtml, { scan: true }),
      ).toThrow("UNAPPROVED_DEPENDENCY_PATH");
    } finally {
      fs.rmSync(tempBase, { recursive: true, force: true });
    }
  });
});
