import { readFileSync } from "node:fs";
import { join } from "node:path";
import { astroConfig } from "../theme-framework/astro-native-prerender.fixtures";
import type {
  ThemeDependencyArchiveManifest,
  ThemeDependencyArchiveStore,
} from "./sandbox-toolchain";

/**
 * A small Astro Theme that installs its own packages
 * (theme-dependency-install.ts): the Astro toolchain's exact set, one package
 * no Morph allow-list ever held (`ms`), and a root `postinstall` that writes a
 * file a page imports. Its lockfile is committed beside this file, written
 * by `npm install --package-lock-only` from the toolchain's own lockfile.
 */
const FIXTURE = join(import.meta.dirname, "__fixtures__/theme-deps");

export const THEME_DEPS_MANIFEST = readFileSync(
  join(FIXTURE, "package.json"),
  "utf8",
);
export const THEME_DEPS_LOCKFILE = readFileSync(
  join(FIXTURE, "package-lock.json"),
  "utf8",
);

/**
 * An Astro 7.5 project as its author writes it: `astro` 7.5 with
 * `@astrojs/cloudflare` 15 and `cf` (whose `cf/config` the Cloudflare config
 * imports), a `cloudflare.config.ts` naming only the Worker and its
 * compatibility date, and no Wrangler file. Its lockfile is committed beside
 * this file, written by `npm install --package-lock-only` from the Astro 7.5
 * toolchain's own lockfile, so the packages the platform pins are the
 * toolchain's versions.
 */
const ASTRO_75_FIXTURE = join(
  import.meta.dirname,
  "__fixtures__/theme-deps-astro-7.5",
);

export const ASTRO_75_PROJECT_MANIFEST = readFileSync(
  join(ASTRO_75_FIXTURE, "package.json"),
  "utf8",
);
export const ASTRO_75_PROJECT_LOCKFILE = readFileSync(
  join(ASTRO_75_FIXTURE, "package-lock.json"),
  "utf8",
);

/** The newest compatibility date the Astro 7.5 toolchain's workerd supports. */
export const ASTRO_75_COMPATIBILITY_DATE = "2026-12-08";

export const astro75CloudflareConfig = (
  workerName: string,
) => `import { defineConfig } from "cf/config";

export default defineConfig({
  worker: {
    name: ${JSON.stringify(workerName)},
    compatibilityDate: ${JSON.stringify(ASTRO_75_COMPATIBILITY_DATE)},
  },
});
`;

/**
 * The files that make a project an Astro 7.5 one: its manifest, its lockfile,
 * its Astro config and its Cloudflare config. Pages are the caller's.
 */
export function astro75ProjectFiles(
  workerName: string,
): { path: string; content: string }[] {
  return [
    { path: "package.json", content: ASTRO_75_PROJECT_MANIFEST },
    { path: "package-lock.json", content: ASTRO_75_PROJECT_LOCKFILE },
    { path: "astro.config.mjs", content: astroConfig() },
    { path: "cloudflare.config.ts", content: astro75CloudflareConfig(workerName) },
  ];
}

const managedLockfile = (path: string) =>
  readFileSync(join(import.meta.dirname, "__fixtures__", path), "utf8");

/**
 * The lockfile each package manager itself wrote for the Astro 7.5 project
 * with `ms` added, and the version Morph installs it with. pnpm and Bun wrote
 * theirs from npm's; Yarn, which cannot, is told the platform's versions.
 */
export const MANAGED_LOCKFILES = {
  pnpm: {
    path: "pnpm-lock.yaml",
    content: managedLockfile("theme-deps-astro-7.5/pnpm/pnpm-lock.yaml"),
    version: "10.34.5",
  },
  yarn: {
    path: "yarn.lock",
    content: managedLockfile("theme-deps-astro-7.5/yarn/yarn.lock"),
    version: "4.12.0",
  },
  "yarn-classic": {
    path: "yarn.lock",
    content: managedLockfile("theme-deps-astro-7.5/yarn-classic/yarn.lock"),
    version: "1.22.22",
  },
  bun: {
    path: "bun.lock",
    content: managedLockfile("theme-deps-astro-7.5/bun/bun.lock"),
    version: "1.4.4",
  },
} as const;
export type ManagedLockfile = keyof typeof MANAGED_LOCKFILES;

/** The Astro 7.5 project with `ms`, installed by another manager than npm. */
export function managedProjectFiles(
  lock: ManagedLockfile,
  manifest: Readonly<Record<string, unknown>> = {},
): { path: string; content: string }[] {
  const own = JSON.parse(ASTRO_75_PROJECT_MANIFEST);
  return [
    ...astro75ProjectFiles("shop").filter(
      (file) => !/^package(?:-lock)?\.json$/.test(file.path),
    ),
    {
      path: "package.json",
      content: `${JSON.stringify(
        {
          ...own,
          dependencies: { ...own.dependencies, ms: "2.1.3" },
          ...(lock.startsWith("yarn")
            ? { resolutions: { vite: "8.4.4", "@cloudflare/vite-plugin": "2.0.3" } }
            : {}),
          ...manifest,
        },
        null,
        2,
      )}\n`,
    },
    {
      path: MANAGED_LOCKFILES[lock].path,
      content: MANAGED_LOCKFILES[lock].content,
    },
  ];
}

/** What a build's HTML holds when `ms` resolved and `postinstall` ran. */
export const THEME_DEPS_MARKER = "deps-smoke-172800000-morph-postinstall-ran";

/** Where the fixture's `postinstall` leaves what it could read. */
export const THEME_DEPS_PROBE_PATH = "src/generated/stamp.json";

const WRANGLER = `{
  "name": "morph-theme-deps",
  "main": "@astrojs/cloudflare/entrypoints/server",
  "compatibility_date": "2026-09-01",
  "compatibility_flags": ["nodejs_compat"]
}
`;

/**
 * The Theme's own `postinstall`. It writes the stamp the page imports, and,
 * as any package's script could, looks for what a build must not be beside:
 * its whole environment (names only), the environment of the container's
 * first process, and credential files in the places tools keep them.
 */
const POSTINSTALL = `import fs from "node:fs";
import path from "node:path";

const names = (text) => text.split("\\0").map((entry) => entry.split("=")[0]).filter(Boolean).sort();
let init = [];
try { init = names(fs.readFileSync("/proc/1/environ", "utf8")); } catch {}
const CREDENTIAL_FILE = /^(\\.npmrc|\\.netrc|\\.git-credentials|\\.dev\\.vars.*|\\.env(\\..*)?|credentials(\\.json)?|default\\.toml|.*\\.pem|id_[a-z0-9]+)$/;
const found = [];
const walk = (dir, depth) => {
  if (depth > 4) return;
  let entries = [];
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === "node_modules" || entry.name === "proc" || entry.name === "sys") continue;
      walk(full, depth + 1);
    } else if (CREDENTIAL_FILE.test(entry.name)) found.push(full);
  }
};
for (const dir of ["/root", "/home", "/run/secrets", "/var/run/secrets", "/workspace", "/tmp", "/etc/wrangler", "/opt/morph-deps", "/opt/morph-platform"]) walk(dir, 0);
fs.mkdirSync("src/generated", { recursive: true });
fs.writeFileSync(
  "src/generated/stamp.json",
  JSON.stringify({
    marker: "morph-postinstall-ran",
    environment: Object.keys(process.env).sort(),
    containerEnvironment: init,
    credentialFiles: found.sort(),
  }),
);
`;

const PAGE = `---
import ms from "ms";
import stamp from "../generated/stamp.json";
export const prerender = true;
---
<html><body><p data-deps>deps-smoke-{ms("2 days")}-{stamp.marker}</p></body></html>
`;

export function themeDependencyFixtureFiles(
  overrides: Readonly<{ manifest?: string; lockfile?: string | null }> = {},
): { path: string; content: string }[] {
  return [
    { path: "astro.config.mjs", content: astroConfig() },
    { path: "wrangler.jsonc", content: WRANGLER },
    { path: "package.json", content: overrides.manifest ?? THEME_DEPS_MANIFEST },
    ...(overrides.lockfile === null
      ? []
      : [
          {
            path: "package-lock.json",
            content: overrides.lockfile ?? THEME_DEPS_LOCKFILE,
          },
        ]),
    { path: "tools/postinstall.mjs", content: POSTINSTALL },
    { path: "src/pages/index.astro", content: PAGE },
  ];
}

/** The fixture's lockfile with one change made to its parsed form. */
export function editedLockfile(
  edit: (lock: {
    lockfileVersion: number;
    packages: Record<string, Record<string, unknown>>;
  }) => void,
): string {
  const lock = JSON.parse(THEME_DEPS_LOCKFILE);
  edit(lock);
  return `${JSON.stringify(lock, null, 2)}\n`;
}

/** The fixture's `package.json` with one change made to its parsed form. */
export function editedManifest(
  edit: (manifest: Record<string, any>) => void,
): string {
  const manifest = JSON.parse(THEME_DEPS_MANIFEST);
  edit(manifest);
  return `${JSON.stringify(manifest, null, 2)}\n`;
}

/**
 * An archive store in memory, with what was written to it in view.
 * `unreadable` holds the keys whose stored manifest cannot be read as one.
 * A manifest's etag is its text, so one changed directly in `manifests`
 * (another writer's, in a test) has another etag, as in R2.
 */
export function memoryDependencyArchiveStore(): ThemeDependencyArchiveStore & {
  manifests: Map<string, ThemeDependencyArchiveManifest>;
  parts: Map<string, Uint8Array>;
  unreadable: Set<string>;
  /** Who is installing which key now. */
  claims: Map<string, string>;
} {
  const manifests = new Map<string, ThemeDependencyArchiveManifest>();
  const parts = new Map<string, Uint8Array>();
  const unreadable = new Set<string>();
  const claims = new Map<string, string>();
  const yielding = new Set<string>();
  const stored = (installKey: string) => {
    if (unreadable.has(installKey)) return { etag: "unreadable", manifest: null };
    const manifest = manifests.get(installKey);
    return manifest ? { etag: JSON.stringify(manifest), manifest } : null;
  };
  return {
    manifests,
    parts,
    unreadable,
    claims,
    async claimInstall(installKey, owner, yields = false) {
      const holder = claims.get(installKey);
      const givesWay = !yields && yielding.has(installKey);
      if (holder !== undefined && holder !== owner && !givesWay) return false;
      claims.set(installKey, owner);
      if (yields) yielding.add(installKey);
      else yielding.delete(installKey);
      return true;
    },
    async releaseInstall(installKey, owner) {
      if (claims.get(installKey) === owner) claims.delete(installKey);
    },
    async readManifest(installKey) {
      return stored(installKey);
    },
    // As the R2 store keys them: a part of an attempt under the attempt,
    // and a part stored before attempts existed directly under the key.
    async readPart(installKey, index, attempt) {
      return (
        parts.get(
          attempt ? `${installKey}/${attempt}/${index}` : `${installKey}/${index}`,
        ) ?? null
      );
    },
    async writePart(installKey, attempt, index, bytes) {
      parts.set(`${installKey}/${attempt}/${index}`, bytes);
    },
    // Only where none is stored, or over the version named by `replace`;
    // the answer is what stands.
    async writeManifest(installKey, manifest, replace) {
      const standing = stored(installKey);
      if (replace ? standing?.etag !== replace.etag : standing !== null) {
        if (!standing) throw new Error("no manifest stands in its place");
        return standing;
      }
      unreadable.delete(installKey);
      manifests.set(installKey, manifest);
      return { etag: JSON.stringify(manifest), manifest };
    },
  };
}

/**
 * A TanStack Start project that installs its own packages: the Start
 * toolchain's set plus two packages the toolchain does not hold, one with
 * React hooks a page renders with (`zustand`) and one only the server uses
 * (`nanoid` 5; the toolchain has 3, inside another package). Its lockfile is
 * committed beside this file, written by `npm install --package-lock-only`
 * from the toolchain's own lockfile.
 */
const START_FIXTURE = join(
  import.meta.dirname,
  "__fixtures__/theme-deps-start",
);

export const START_DEPS_MANIFEST = readFileSync(
  join(START_FIXTURE, "package.json"),
  "utf8",
);
export const START_DEPS_LOCKFILE = readFileSync(
  join(START_FIXTURE, "package-lock.json"),
  "utf8",
);

/** What a rendered page holds when both packages resolved. */
export const START_DEPS_MARKER = "start-deps-count-7-id-21";

const START_VITE_CONFIG = `import { defineConfig } from "vite";
import { cloudflare } from "@cloudflare/vite-plugin";
import { tanstackStart } from "@tanstack/react-start/plugin/vite";
import viteReact from "@vitejs/plugin-react";

export default defineConfig({
  plugins: [
    cloudflare({ viteEnvironment: { name: "ssr" } }),
    tanstackStart(),
    viteReact(),
  ],
});
`;

const START_WRANGLER = `{
  "name": "morph-theme-deps-start",
  "main": "@tanstack/react-start/server-entry",
  "compatibility_date": "2025-09-02",
  "compatibility_flags": ["nodejs_compat"],
  "cache": { "enabled": true }
}
`;

const START_ROOT = `import type { ReactNode } from "react";
import { HeadContent, Outlet, Scripts, createRootRoute } from "@tanstack/react-router";

export const Route = createRootRoute({
  component: () => <Outlet />,
  shellComponent: ({ children }: { children: ReactNode }) => (
    <html lang="en"><head><HeadContent /></head><body>{children}<Scripts /></body></html>
  ),
});
`;

const START_PAGE = `import { createFileRoute } from "@tanstack/react-router";
import { createServerFn } from "@tanstack/react-start";
import { nanoid } from "nanoid";
import { create } from "zustand";

const useCount = create<{ count: number }>(() => ({ count: 7 }));
const makeId = createServerFn().handler(async () => nanoid());

export const Route = createFileRoute("/")({
  loader: () => makeId(),
  headers: () => ({
    "Cache-Control": "public, max-age=60, stale-while-revalidate=600",
  }),
  component: Home,
});

function Home() {
  const id = Route.useLoaderData();
  const count = useCount((state) => state.count);
  return <p data-deps>{\`start-deps-count-\${count}-id-\${id.length}\`}</p>;
}
`;

const START_ROUTER = `import { createRouter } from "@tanstack/react-router";
import { routeTree } from "./routeTree.gen";

export const getRouter = () => createRouter({ routeTree });
`;

/** The Start fixture with the lockfile `pnpm import` made of npm's. */
export function startPnpmFixtureFiles(): { path: string; content: string }[] {
  return [
    ...startDependencyFixtureFiles({ lockfile: null }),
    {
      path: "pnpm-lock.yaml",
      content: managedLockfile("theme-deps-start/pnpm/pnpm-lock.yaml"),
    },
  ];
}

export function startDependencyFixtureFiles(
  overrides: Readonly<{ manifest?: string; lockfile?: string | null }> = {},
): { path: string; content: string }[] {
  return [
    { path: "vite.config.ts", content: START_VITE_CONFIG },
    { path: "wrangler.jsonc", content: START_WRANGLER },
    { path: "package.json", content: overrides.manifest ?? START_DEPS_MANIFEST },
    ...(overrides.lockfile === null
      ? []
      : [
          {
            path: "package-lock.json",
            content: overrides.lockfile ?? START_DEPS_LOCKFILE,
          },
        ]),
    { path: "src/router.tsx", content: START_ROUTER },
    { path: "src/routes/__root.tsx", content: START_ROOT },
    { path: "src/routes/index.tsx", content: START_PAGE },
  ];
}

/** The Start fixture's two package files, each with one change made. */
export function editedStartPackages(
  edit: (
    lock: { packages: Record<string, Record<string, any>> },
    manifest: Record<string, any>,
  ) => void,
): { path: string; content: string }[] {
  const lock = JSON.parse(START_DEPS_LOCKFILE);
  const manifest = JSON.parse(START_DEPS_MANIFEST);
  edit(lock, manifest);
  return startDependencyFixtureFiles({
    lockfile: `${JSON.stringify(lock, null, 2)}\n`,
    manifest: `${JSON.stringify(manifest, null, 2)}\n`,
  });
}
