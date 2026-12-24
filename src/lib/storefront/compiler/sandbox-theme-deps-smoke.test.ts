// @vitest-environment node
/**
 * A Theme that installs its own packages, built in the real Sandbox image.
 *
 * `CloudflareSandboxViteThemeBuildRunner` itself, on an input made by
 * `materializeThemeBuildInput`, with every session call answered by
 * `docker exec` in a container of the image built from `Dockerfile.sandbox`
 * (docker-sandbox-session.test-support.ts): the real `npm ci` of the Theme's
 * lockfile from the public registry, its root `postinstall`, and the real
 * `astro build` with the installed set. The Theme
 * (theme-dependency-install.test-support.ts) imports a package no Morph
 * allow-list holds and a file its `postinstall` writes.
 *
 * Then what the owner decision of 2026-12-15 requires beside the build:
 * - the `postinstall`, which runs with everything a package's script could
 *   reach, finds no credential in its environment, in the container's first
 *   process's environment, or in a file;
 * - a second container without a network (as a Live Preview's is) gets the
 *   same installed set from the archive the build stored, and installs
 *   nothing.
 *
 * The Worker, the Durable Object and the SDK transport in front of the
 * container are not part of it.
 *
 * Off unless an image is named:
 *
 *   MORPH_SANDBOX_SMOKE_IMAGE=<tag> pnpm exec vitest run src/lib/storefront/compiler/sandbox-theme-deps-smoke.test.ts
 */
import { afterAll, describe, expect, it } from "vitest";
import type { StorefrontThemeBuildDTO } from "../dto/storefront-theme-build.dto";
import type { StorefrontThemeRevisionDTO } from "../dto/storefront-theme-file.dto";
import { wranglerDeployConfig } from "../service/sandbox-wrangler-theme-worker-deployer";
import { planThemeWorkerDeployment } from "../service/theme-worker-deployment-plan";
import {
  VALUE_DEFAULT,
  astroThemeFiles,
} from "../theme-framework/astro-native-prerender.fixtures";
import { planStartThemeWorkspace } from "../theme-framework/tanstack-start-native-preview";
import { selectThemeToolchain } from "../theme-framework/theme-toolchain-selection";
import {
  SANDBOX_PLATFORM_WRANGLER_BIN,
  themeToolchainForFramework,
} from "../theme-framework/theme-toolchains";
import {
  CloudflareSandboxViteThemeBuildRunner,
  type CloudflareSandboxSession,
} from "./cloudflare-sandbox-vite-theme-build-runner";
import { dockerSandboxProvider } from "./docker-sandbox-session.test-support";
import { SANDBOX_WRITE_PART_BYTES } from "./sandbox-file-writer";
import {
  installThemeDependencies,
  prepareSandboxToolchain,
} from "./sandbox-toolchain";
import { DEFAULT_APPROVED_DEPENDENCIES } from "./sandbox-vite-theme-build-runner.types";
import { materializeThemeBuildInput } from "./theme-build-materializer";
import type { ThemeBuildRunnerResult } from "./theme-build-runner.types";
import { planThemeDependencyInstall } from "./theme-dependency-install";
import {
  MANAGED_LOCKFILES,
  START_DEPS_MARKER,
  THEME_DEPS_MARKER,
  THEME_DEPS_PROBE_PATH,
  memoryDependencyArchiveStore,
  managedProjectFiles,
  startDependencyFixtureFiles,
  startPnpmFixtureFiles,
  themeDependencyFixtureFiles,
} from "./theme-dependency-install.test-support";
import { isBinaryWorkspaceFile } from "./theme-sandbox-workspace";

const IMAGE = process.env.MORPH_SANDBOX_SMOKE_IMAGE ?? "";
const NAME_PREFIX =
  process.env.MORPH_SANDBOX_SMOKE_PREFIX ?? `morph-sbx-deps-${process.pid}`;
const ASTRO = themeToolchainForFramework("astro");
const BUILD_ID = "0b1c2d3e-0000-4000-8000-0000000d3e55";
const SECRET_NAME =
  /TOKEN|SECRET|PASSWORD|CREDENTIAL|API_KEY|ACCESS_KEY|CLOUDFLARE_A|BETTER_AUTH|DATABASE|R2_/i;

const store = memoryDependencyArchiveStore();
const sessions: CloudflareSandboxSession[] = [];

function buildInput() {
  return materializeThemeBuildInput({
    build: {
      id: BUILD_ID,
      storefrontId: "store",
      themeId: "theme",
      sourceRevisionId: "rev",
      status: "queued",
      inputHash: null,
      compilerId: null,
      compilerVersion: null,
      contentPublicationId: null,
      framework: "astro",
      inputHashFormat: 2,
      toolchainId: ASTRO.id,
    } as StorefrontThemeBuildDTO,
    revision: {
      id: "rev",
      storefrontId: "store",
      themeId: "theme",
      revisionNumber: 1,
      snapshot: themeDependencyFixtureFiles(),
    } as unknown as StorefrontThemeRevisionDTO,
    astroThemes: true,
  });
}

const text = (value: unknown) =>
  typeof value === "string"
    ? value
    : value instanceof Uint8Array
      ? new TextDecoder().decode(value)
      : new TextDecoder().decode(
          (value as { content: Uint8Array | string }).content as Uint8Array,
        );

/**
 * Starts a build's Worker in `session`, on the platform's own Wrangler with
 * the config a Build Preview generates, and prints each path's status and
 * body, then the end of the server's log.
 */
async function serveBuiltWorker(
  session: CloudflareSandboxSession,
  result: Extract<ThemeBuildRunnerResult, { success: true }>,
  options: Readonly<{ root: string; port: number; paths: readonly string[] }>,
) {
  const { root, port, paths } = options;
  const config = result.artifacts.find(
    (file) => file.path === "runtime/server/wrangler.json",
  )!;
  const workerConfig = JSON.parse(text(await config.read()));
  const planned = planThemeWorkerDeployment({
    target: "build-preview",
    storefrontId: "store",
    manifest: {
      runtime: {
        workerEntry: `runtime/server/${workerConfig.main}`,
        clientAssetsDirectory: "runtime/client",
      },
      files: result.artifacts.map((file) => ({
        path: file.path,
        size: 1,
        sha256: "0".repeat(64),
      })),
    },
    workerConfig,
  } as unknown as Parameters<typeof planThemeWorkerDeployment>[0]);
  if (!planned.success) throw new Error(JSON.stringify(planned));
  for (const [files, directory] of [
    [planned.plan.modules.map((m) => [m.artifactPath, m.modulePath] as const), "server"],
    [planned.plan.assets.map((a) => [a.artifactPath, a.servedPath] as const), "client"],
  ] as const) {
    for (const [artifactPath, relative] of files) {
      const file = result.artifacts.find((entry) => entry.path === artifactPath)!;
      const target = `${root}/${directory}/${relative.replace(/^\/+/, "")}`;
      await session.mkdir(target.slice(0, target.lastIndexOf("/")), { recursive: true });
      const body = await file.read();
      const bytes =
        typeof body === "string" ? Buffer.from(body, "utf8") : Buffer.from(body as Uint8Array);
      await session.writeFile(target, bytes.toString("base64"), { encoding: "base64" });
    }
  }
  await session.writeFile(
    `${root}/server/wrangler.json`,
    `${JSON.stringify(wranglerDeployConfig(planned.plan), null, 2)}\n`,
  );
  const origin = `http://127.0.0.1:${port}`;
  return session.exec(
    [
      `(${SANDBOX_PLATFORM_WRANGLER_BIN} dev --config ${root}/server/wrangler.json --ip 127.0.0.1 --port ${port} --show-interactive-dev-session=false > ${root}/dev.log 2>&1 &)`,
      `for i in $(seq 1 90); do curl -fsS -m 2 -o /dev/null ${origin}${paths[0]} 2>/dev/null && break; sleep 1; done`,
      ...paths.map(
        (path) =>
          `echo "status=$(curl -sS -m 10 -o ${root}/body -w "%{http_code}" -D ${root}/head ${origin}${path}) path=${path}"; grep -i "^cache-control" ${root}/head; cat ${root}/body; echo`,
      ),
      `echo ---; tail -n 30 ${root}/dev.log`,
    ].join("\n"),
    { cwd: "/", env: { WRANGLER_SEND_METRICS: "false", HOME: "/tmp" }, timeoutMs: 180_000 },
  );
}

describe.skipIf(!IMAGE)("a Theme's own packages in the Sandbox image", () => {
  let result: ThemeBuildRunnerResult;
  let probe: {
    marker: string;
    environment: string[];
    containerEnvironment: string[];
    credentialFiles: string[];
  };
  let builtTree = "";
  const planned = planThemeDependencyInstall(themeDependencyFixtureFiles(), ASTRO);
  if (!planned.ok || !planned.install) throw new Error("fixture does not install");
  const install = planned.install;

  afterAll(async () => {
    for (const session of sessions) await session.destroy().catch(() => {});
  });

  it("builds with the lockfile's packages and the Theme's postinstall", async () => {
    const docker = dockerSandboxProvider({ image: IMAGE, namePrefix: NAME_PREFIX });
    const runner = new CloudflareSandboxViteThemeBuildRunner({
      astroThemes: true,
      sandboxBinding: {},
      maxDurationMs: 300_000,
      dependencyArchiveStore: store,
      sandboxProvider: {
        async getSandbox(binding, id) {
          const session = await docker.getSandbox(binding, id);
          sessions.push(session);
          // Kept until the test has read what the build left; removed in
          // afterAll.
          return { ...session, destroy: async () => {} };
        },
      },
    });
    result = await runner.run(buildInput());
    if (!result.success) {
      throw new Error(
        `${result.errorMessage}\n${(result.logs ?? []).map((line) => line.message).join("\n").slice(-4000)}`,
      );
    }
    const html = result.artifacts.filter((file) => file.path.endsWith(".html"));
    const htmlTexts = await Promise.all(
      html.map(async (file) => text(await file.read())),
    );
    expect(
      htmlTexts.some((body) => body.includes(THEME_DEPS_MARKER)),
      html.map((file) => file.path).join(", "),
    ).toBe(true);
    const logged = (result.logs ?? []).map((line) => line.message).join("\n");
    expect(logged).toContain("Theme packages installed");
    expect(logged).toContain('Ran the Theme\'s "postinstall" script.');
    expect(logged).toContain("stored");

    const session = sessions[0]!;
    const stamp = await session.exec(`cat /workspace/${THEME_DEPS_PROBE_PATH}`, {
      cwd: "/",
    });
    expect(stamp.success, stamp.stderr).toBe(true);
    probe = JSON.parse(stamp.stdout!);
    builtTree = (
      await session.exec(
        `sha256sum ${install.root}/node_modules/.package-lock.json | cut -d' ' -f1`,
        { cwd: "/" },
      )
    ).stdout!.trim();
    expect(builtTree).toMatch(/^[0-9a-f]{64}$/);
  }, 900_000);

  it("ran the install and the scripts beside no credential", () => {
    expect(probe.marker).toBe("morph-postinstall-ran");
    expect(probe.environment.length).toBeGreaterThan(5);
    expect(probe.environment.filter((name) => SECRET_NAME.test(name))).toEqual([]);
    expect(
      probe.containerEnvironment.filter((name) => SECRET_NAME.test(name)),
    ).toEqual([]);
    expect(probe.credentialFiles).toEqual([]);
  });

  it("stored one archive of the installed set, under its key", () => {
    const manifest = store.manifests.get(install.installKey);
    expect(manifest).toBeDefined();
    expect(manifest!.parts.length).toBeGreaterThan(0);
    expect(store.parts.size).toBe(manifest!.parts.length);
    expect(manifest!.sizeBytes).toBe(
      manifest!.parts.reduce((sum, part) => sum + part.sizeBytes, 0),
    );
    // Each part is one write into the container that restores it.
    for (const part of manifest!.parts) {
      expect(part.sizeBytes).toBeLessThanOrEqual(SANDBOX_WRITE_PART_BYTES);
    }
  });

  it("gives a container without a network the same set, and installs nothing there", async () => {
    const offline = dockerSandboxProvider({
      image: IMAGE,
      namePrefix: `${NAME_PREFIX}-offline`,
      runArgs: ["--network", "none"],
    });
    const session = await offline.getSandbox({}, "preview");
    sessions.push(session);
    const reached = await session.exec(
      "curl -sS -m 5 -o /dev/null https://registry.npmjs.org/ms",
      { cwd: "/" },
    );
    expect(reached.success).toBe(false);

    const lines: string[] = [];
    const addLog = (_level: string, message: string) => void lines.push(message);
    expect(
      await prepareSandboxToolchain(session, ASTRO, addLog, { link: false }),
    ).toEqual({ ok: true });
    // Without the archive: refused, nothing fetched.
    expect(
      await installThemeDependencies(session, install, {
        install: false,
        store: memoryDependencyArchiveStore(),
        addLog,
      }),
    ).toMatchObject({ ok: false, code: "THEME_DEPS_NOT_INSTALLED" });
    // With it: the build's set.
    expect(
      await installThemeDependencies(session, install, {
        install: false,
        store,
        addLog,
      }),
    ).toEqual({ ok: true, source: "archive" });
    const restoredTree = (
      await session.exec(
        `sha256sum ${install.root}/node_modules/.package-lock.json | cut -d' ' -f1`,
        { cwd: "/" },
      )
    ).stdout!.trim();
    expect(restoredTree).toBe(builtTree);
    const resolved = await session.exec(
      `node -e 'const r=require("module").createRequire("/workspace/x.js");console.log(r("ms/package.json").version, r("astro/package.json").version, require("fs").realpathSync("/workspace/node_modules"))'`,
      { cwd: "/workspace" },
    );
    expect(resolved.stdout!.trim()).toBe(
      `2.1.3 ${ASTRO.directDependencies.astro} ${install.root}/node_modules`,
    );
  }, 600_000);
});

/**
 * The official Cloudflare setup of Astro 7.5 in the same image: a project
 * with `cloudflare.config.ts` and no Wrangler file, on the toolchain its own
 * files choose (theme-toolchain-selection.ts), built by the real `astro build`
 * of `@astrojs/cloudflare` 15 in the container. The build writes the
 * Cloudflare Build Output; what the runner hands back is Morph's artifact
 * layout with the Worker's settings as the deployment plan reads them
 * (cloudflare-build-output.ts).
 *
 * Then the built Worker is started in the container by the platform's own
 * Wrangler, from the config a Build Preview and a publish generate, and
 * answers a server-rendered and a prerendered page: the platform's workerd
 * runs the newest compatibility date the toolchain's own workerd supports.
 */
describe.skipIf(!IMAGE)("an Astro 7.5 Theme with cloudflare.config.ts in the Sandbox image", () => {
  const files = [
    ...astroThemeFiles({ pages: [], plain: true }).filter(
      (file) => file.path !== "wrangler.jsonc",
    ),
    {
      path: "cloudflare.config.ts",
      content: `import { defineConfig } from "cf/config";
export default defineConfig({
  worker: { name: "morph-astro-75-smoke", compatibilityDate: "2026-12-08" },
});
`,
    },
  ];
  const ASTRO_75 = selectThemeToolchain("astro", files);
  const owned: CloudflareSandboxSession[] = [];
  let result: ThemeBuildRunnerResult;

  afterAll(async () => {
    for (const session of owned) await session.destroy().catch(() => {});
  });

  it("chooses the Astro 7.5 toolchain from the project's files", () => {
    expect(ASTRO_75.directDependencies.astro).toMatch(/^7\.5\./);
    expect(ASTRO_75.directDependencies["@astrojs/cloudflare"]).toMatch(/^15\./);
    expect(ASTRO_75.id).not.toBe(ASTRO.id);
  });

  it("builds the Worker and its assets from the Cloudflare Build Output", async () => {
    const docker = dockerSandboxProvider({
      image: IMAGE,
      namePrefix: `${NAME_PREFIX}-a75`,
    });
    const runner = new CloudflareSandboxViteThemeBuildRunner({
      astroThemes: true,
      sandboxBinding: {},
      maxDurationMs: 300_000,
      dependencyArchiveStore: memoryDependencyArchiveStore(),
      sandboxProvider: {
        async getSandbox(binding, id) {
          const session = await docker.getSandbox(binding, id);
          owned.push(session);
          return { ...session, destroy: async () => {} };
        },
      },
    });
    result = await runner.run(
      materializeThemeBuildInput({
        build: {
          id: "0b1c2d3e-0000-4000-8000-0000000a7505",
          storefrontId: "store",
          themeId: "theme",
          sourceRevisionId: "rev",
          status: "queued",
          inputHash: null,
          compilerId: null,
          compilerVersion: null,
          contentPublicationId: null,
          framework: "astro",
          inputHashFormat: 2,
          toolchainId: ASTRO_75.id,
        } as StorefrontThemeBuildDTO,
        revision: {
          id: "rev",
          storefrontId: "store",
          themeId: "theme",
          revisionNumber: 1,
          snapshot: files.map((file) => ({ path: file.path, content: file.content })),
        } as unknown as StorefrontThemeRevisionDTO,
        astroThemes: true,
      }),
    );
    if (!result.success) {
      throw new Error(
        `${result.errorMessage}\n${(result.logs ?? []).map((line) => line.message).join("\n").slice(-4000)}`,
      );
    }
    const paths = result.artifacts.map((file) => file.path);
    expect(paths).toContain("runtime/server/entry.mjs");
    expect(paths).toContain("runtime/client/plain/index.html");
    for (const forbidden of [".cloudflare", ".wrangler", ".morph"]) {
      expect(paths.some((path) => path.includes(forbidden)), forbidden).toBe(false);
    }
    const config = result.artifacts.find(
      (file) => file.path === "runtime/server/wrangler.json",
    )!;
    expect(JSON.parse(text(await config.read()))).toEqual({
      name: "morph-astro-75-smoke",
      main: "entry.mjs",
      // The newest date the toolchain's own workerd supports, which is the
      // adapter's default for a project without a Cloudflare config.
      compatibility_date: "2026-12-08",
      compatibility_flags: [],
      assets: { directory: "../client", binding: "ASSETS" },
    });
  }, 900_000);

  it("runs that Worker on the platform's Wrangler, from the config a Build Preview generates", async () => {
    if (!result?.success) throw new Error("no build to run");
    const served = await serveBuiltWorker(owned[0]!, result, {
      root: "/tmp/morph-a75-worker",
      port: 8791,
      paths: ["/plain/", "/ssr"],
    });
    expect(served.stdout, served.stderr).toContain("status=200 path=/ssr");
    expect(served.stdout).toContain("A3-PLAIN-PAGE");
    expect(served.stdout).toContain(VALUE_DEFAULT);
  }, 300_000);
});

/**
 * A TanStack Start project with its own Vite config and its own packages, in
 * the same image: the runner's `npm ci` and `vite build`, the built Worker on
 * the platform's Wrangler, and its Live Preview workspace in a container
 * without a network, on the set the build archived. The page renders with a
 * hook of a package the toolchain does not hold and with an id a server
 * function makes with another, so a second React, a package left out of the
 * server bundle, or one the import guard refuses all fail here.
 */
describe.skipIf(!IMAGE).each([
  ["npm", startDependencyFixtureFiles],
  // pnpm's own layout: what a package did not declare, it cannot load.
  ["pnpm", startPnpmFixtureFiles],
] as const)("a TanStack Start Theme's own packages, by %s, in the Sandbox image", (by, fixture) => {
  const START = themeToolchainForFramework("tanstack-start");
  const files = fixture();
  const archive = memoryDependencyArchiveStore();
  const owned: CloudflareSandboxSession[] = [];
  let result: ThemeBuildRunnerResult;
  const planned = planThemeDependencyInstall(files, START);
  if (!planned.ok || !planned.install) throw new Error("fixture does not install");
  const install = planned.install;

  afterAll(async () => {
    for (const session of owned) await session.destroy().catch(() => {});
  });

  it("builds with the lockfile's packages", async () => {
    const docker = dockerSandboxProvider({ image: IMAGE, namePrefix: `${NAME_PREFIX}-start-${by}` });
    const runner = new CloudflareSandboxViteThemeBuildRunner({
      sandboxBinding: {},
      maxDurationMs: 600_000,
      dependencyArchiveStore: archive,
      sandboxProvider: {
        async getSandbox(binding, id) {
          const session = await docker.getSandbox(binding, id);
          owned.push(session);
          return { ...session, destroy: async () => {} };
        },
      },
    });
    result = await runner.run(
      materializeThemeBuildInput({
        build: {
          id: "0b1c2d3e-0000-4000-8000-0000005747a7",
          storefrontId: "store",
          themeId: "theme",
          sourceRevisionId: "rev",
          status: "queued",
          inputHash: null,
          compilerId: null,
          compilerVersion: null,
          contentPublicationId: null,
          framework: "tanstack-start",
          inputHashFormat: 2,
          toolchainId: START.id,
        } as StorefrontThemeBuildDTO,
        revision: {
          id: "rev",
          storefrontId: "store",
          themeId: "theme",
          revisionNumber: 1,
          snapshot: files,
        } as unknown as StorefrontThemeRevisionDTO,
        nativeStartBuild: true,
      }),
    );
    if (!result.success) {
      throw new Error(
        `${result.errorMessage}\n${(result.logs ?? []).map((line) => line.message).join("\n").slice(-4000)}`,
      );
    }
    expect((result.logs ?? []).map((line) => line.message).join("\n")).toContain(
      "Theme packages installed",
    );
  }, 1_200_000);

  it("serves a page that renders with them, on the platform's Wrangler", async () => {
    if (!result?.success) throw new Error("no build to run");
    const served = await serveBuiltWorker(owned[0]!, result, {
      root: "/tmp/morph-start-worker",
      port: 8792,
      paths: ["/"],
    });
    expect(served.stdout, served.stderr).toContain("status=200 path=/");
    expect(served.stdout).toContain(START_DEPS_MARKER);
    // The page's own caching, and the switch for it in the project's
    // wrangler.jsonc, both as TanStack Start and Cloudflare document them.
    expect(served.stdout).toMatch(
      /cache-control: public, max-age=60, stale-while-revalidate=600/i,
    );
    const config = result.artifacts.find(
      (file) => file.path === "runtime/server/wrangler.json",
    )!;
    expect(JSON.parse(text(await config.read())).cache).toEqual({
      enabled: true,
    });
  }, 600_000);

  it("previews on the archived set, in a container without a network", async () => {
    const offline = dockerSandboxProvider({
      image: IMAGE,
      namePrefix: `${NAME_PREFIX}-start-${by}-offline`,
      runArgs: ["--network", "none"],
    });
    const session = await offline.getSandbox({}, "preview");
    owned.push(session);
    const lines: string[] = [];
    const addLog = (_level: string, message: string) => void lines.push(message);
    expect(
      await prepareSandboxToolchain(session, START, addLog, { link: false }),
    ).toEqual({ ok: true });
    expect(
      await installThemeDependencies(session, install, {
        install: false,
        store: archive,
        addLog,
      }),
    ).toEqual({ ok: true, source: "archive" });

    const plan = planStartThemeWorkspace({
      files,
      entry: "src/routes/index.tsx",
      buildId: "start-deps-preview",
      approvedDependencies: new Set(DEFAULT_APPROVED_DEPENDENCIES),
      allowedPackages: install.packageNames,
      mode: "preview-server",
      previewRuntime: "start",
      previewContent: { templates: {}, pages: {} } as never,
      toolchainRoot: install.root,
      nativeStartBuild: true,
    });
    if (!plan.ok || !plan.devServer) throw new Error(JSON.stringify(plan));
    for (const file of plan.workspaceFiles) {
      if (isBinaryWorkspaceFile(file)) continue;
      await session.mkdir(file.path.slice(0, file.path.lastIndexOf("/")), { recursive: true });
      await session.writeFile(file.path, file.content);
    }
    const served = await session.exec(
      [
        `(${install.root}/node_modules/.bin/vite --config ${plan.devServer.configPath} --host 127.0.0.1 --port 5173 --strictPort > /tmp/preview.log 2>&1 &)`,
        "for i in $(seq 1 90); do curl -fsS -m 20 -o /tmp/page.html http://127.0.0.1:5173/ 2>/dev/null && break; sleep 1; done",
        "cat /tmp/page.html",
        // The browser's half: the page's component, which Start serves as a
        // module split off the route's, and the package it names as Vite
        // serves it.
        "curl -sS -m 30 http://127.0.0.1:5173/src/routes/index.tsx > /tmp/route.js",
        `split=$(grep -oE '/src/routes/index[.]tsx[?]tsr-split=[^"]*' /tmp/route.js | head -1)`,
        'curl -sS -m 30 "http://127.0.0.1:5173$split" > /tmp/split.js',
        `dep=$(grep -oE '"/[^"]*zustand[^"]*"' /tmp/split.js | head -1 | tr -d '"')`,
        `echo "split=$split dep=$dep status=$(curl -sS -m 30 -o /dev/null -w '%{http_code}' "http://127.0.0.1:5173$dep")"`,
        "echo ---; tail -n 40 /tmp/preview.log",
      ].join("\n"),
      { cwd: "/workspace", env: { ...plan.devServer.env, HOME: "/tmp", WRANGLER_SEND_METRICS: "false" }, timeoutMs: 300_000 },
    );
    expect(served.stdout, served.stderr).toContain(START_DEPS_MARKER);
    expect(served.stdout).toMatch(/dep=\/\S*zustand\S* status=200/);
  }, 900_000);
});

/**
 * The same Astro 7.5 project installed by pnpm, both Yarns and Bun, each from
 * the lockfile it wrote itself, by the version Morph fetches for it: the
 * frozen install and `astro build` in a build container, then the set from its
 * archive in a container without a network, with nothing of the manager left
 * in it.
 */
describe
  .skipIf(!IMAGE)
  .each(Object.keys(MANAGED_LOCKFILES) as (keyof typeof MANAGED_LOCKFILES)[])(
  "an Astro Theme installed by %s in the Sandbox image",
  (lock) => {
    const files = [
      ...managedProjectFiles(lock),
      {
        path: "src/pages/index.astro",
        content: `---
import ms from "ms";
export const prerender = true;
---
<html><body><p>{"managed-" + ms("2 days")}</p></body></html>
`,
      },
    ];
    const toolchain = selectThemeToolchain("astro", files);
    const archive = memoryDependencyArchiveStore();
    const owned: CloudflareSandboxSession[] = [];

    afterAll(async () => {
      for (const session of owned) await session.destroy().catch(() => {});
    });

    it("builds, and its archive is the whole set", async () => {
      const planned = planThemeDependencyInstall(files, toolchain);
      if (!planned.ok || !planned.install) throw new Error(JSON.stringify(planned));
      const install = planned.install;
      const provider = (kind: string, runArgs: string[] = []) => {
        const docker = dockerSandboxProvider({
          image: IMAGE,
          namePrefix: `${NAME_PREFIX}-${lock}-${kind}`,
          runArgs,
        });
        return async (id: string) => {
          const session = await docker.getSandbox({}, id);
          owned.push(session);
          return { ...session, destroy: async () => {} };
        };
      };
      const online = provider("build");
      const result = await new CloudflareSandboxViteThemeBuildRunner({
        astroThemes: true,
        sandboxBinding: {},
        maxDurationMs: 600_000,
        dependencyArchiveStore: archive,
        sandboxProvider: { getSandbox: (_binding, id) => online(id) },
      }).run(
        materializeThemeBuildInput({
          build: {
            id: "0b1c2d3e-0000-4000-8000-0000000a7506",
            storefrontId: "store",
            themeId: "theme",
            sourceRevisionId: "rev",
            status: "queued",
            inputHash: null,
            compilerId: null,
            compilerVersion: null,
            contentPublicationId: null,
            framework: "astro",
            inputHashFormat: 2,
            toolchainId: toolchain.id,
          } as StorefrontThemeBuildDTO,
          revision: {
            id: "rev",
            storefrontId: "store",
            themeId: "theme",
            revisionNumber: 1,
            snapshot: files,
          } as unknown as StorefrontThemeRevisionDTO,
          astroThemes: true,
        }),
      );
      if (!result.success) {
        throw new Error(
          `${result.errorMessage}\n${(result.logs ?? []).map((line) => line.message).join("\n").slice(-4000)}`,
        );
      }
      const page = result.artifacts.find((file) => file.path === "runtime/client/index.html")!;
      expect(text(await page.read())).toContain("managed-172800000");

      const session = await provider("offline", ["--network", "none"])("preview");
      const addLog = () => {};
      expect(
        await prepareSandboxToolchain(session, toolchain, addLog, { link: false }),
      ).toEqual({ ok: true });
      expect(
        await installThemeDependencies(session, install, {
          install: false,
          store: archive,
          addLog,
        }),
      ).toEqual({ ok: true, source: "archive" });
      const found = await session.exec(
        [
          `node -e 'const r=require("module").createRequire("/workspace/x.js");console.log(r("ms/package.json").version, r("astro/package.json").version)'`,
          `ls -A ${install.root}; ls -A ${install.root}/.home 2>/dev/null; du -sm ${install.root} | cut -f1`,
        ].join("\n"),
        { cwd: "/workspace" },
      );
      const [versions, ...left] = found.stdout!.trim().split("\n");
      expect(versions, found.stderr).toBe("2.1.3 7.5.2");
      const size = Number(left.pop());
      console.info(`${lock}: ${size} MB; ${left.join(" ")}`);
      expect(left.filter((name) => /cache|store|manager|bun$|yarn$|pnpm$/.test(name))).toEqual([]);
    }, 900_000);
  },
);
