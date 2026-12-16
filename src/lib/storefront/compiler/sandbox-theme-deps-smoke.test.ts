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
import { themeToolchainForFramework } from "../theme-framework/theme-toolchains";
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
import { materializeThemeBuildInput } from "./theme-build-materializer";
import type { ThemeBuildRunnerResult } from "./theme-build-runner.types";
import { planThemeDependencyInstall } from "./theme-dependency-install";
import {
  THEME_DEPS_MARKER,
  THEME_DEPS_PROBE_PATH,
  memoryDependencyArchiveStore,
  themeDependencyFixtureFiles,
} from "./theme-dependency-install.test-support";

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
