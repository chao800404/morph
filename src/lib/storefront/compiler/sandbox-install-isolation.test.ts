// @vitest-environment node
import { readFileSync, readdirSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { STARTER_THEME_FILES } from "../starter-theme-files";
import { refuseNativeProjectFiles } from "../theme-framework/cloudflare-native-build";
import { planNativeStartBuild } from "../theme-framework/tanstack-start-native-build";
import { DEFAULT_APPROVED_DEPENDENCIES } from "./sandbox-vite-theme-build-runner.types";
import { planThemeSandboxWorkspace } from "./theme-sandbox-workspace";
import {
  isPackageManagerConfigPath,
  refuseThemeWorkspacePath,
} from "./theme-workspace-path";

/**
 * Where packages get installed, pinned by structure (Category A design §4).
 *
 * Morph installs packages in three places only, each from a lockfile Morph
 * commits and each without running any package's install script: the Sandbox
 * image (Dockerfile.sandbox) and the two `toolchain:*` scripts that install
 * the same lockfiles into a checkout. Nothing installs a package while a
 * request, a build or a preview runs.
 *
 * The first install on behalf of a Theme, when one is added, has one home:
 * a function `installThemeDependencies` in `compiler/sandbox-toolchain.ts`.
 * It does not exist yet. This file names it so that it cannot appear
 * anywhere else, or without `--ignore-scripts`, unnoticed.
 */
const REPOSITORY_ROOT = resolve(import.meta.dirname, "../../../..");

/** The one file and function a Theme dependency install may live in. */
const THEME_INSTALL_HOME = {
  file: "src/lib/storefront/compiler/sandbox-toolchain.ts",
  function: "installThemeDependencies",
} as const;

/**
 * `npm rebuild` lines the image may run after an install without scripts,
 * each named here with its reason. None: the image smoke
 * (sandbox/toolchain-smoke.mjs) shows esbuild and workerd, the only
 * packages with an install script in any toolchain, run without theirs.
 */
const ALLOWED_REBUILDS: readonly string[] = [];

const PACKAGE_MANAGER = "(?:npm|pnpm|yarn|bun)";
/** A package manager given a verb that installs: `npm ci`, `pnpm add`, … */
const INSTALL_COMMAND = new RegExp(
  `\\b${PACKAGE_MANAGER}\\s+(?:ci|install|i|add)\\b`,
);
const REBUILD_COMMAND = new RegExp(`\\b${PACKAGE_MANAGER}\\s+rebuild\\b[^&|;]*`);

function read(path: string): string {
  return readFileSync(join(REPOSITORY_ROOT, path), "utf8");
}

/** A Dockerfile's instructions, comments dropped and continuations joined. */
function dockerInstructions(source: string): string[] {
  const instructions: string[] = [];
  let current = "";
  for (const raw of source.split("\n")) {
    const line = raw.trim();
    if (line.startsWith("#")) continue;
    if (line.endsWith("\\")) {
      current += `${line.slice(0, -1)} `;
      continue;
    }
    current += line;
    if (current.trim()) instructions.push(current.trim());
    current = "";
  }
  return instructions;
}

describe("the installs Morph pins run no package's install script", () => {
  it("every install in the Sandbox image carries --ignore-scripts", () => {
    const commands = dockerInstructions(read("Dockerfile.sandbox"))
      .filter((instruction) => instruction.startsWith("RUN "))
      .flatMap((instruction) => instruction.slice(4).split("&&"))
      .map((command) => command.trim());
    const installs = commands.filter((command) => INSTALL_COMMAND.test(command));
    // The platform toolchain, the Start toolchain and the Astro toolchain.
    expect(installs).toHaveLength(3);
    for (const install of installs) {
      expect(install, install).toMatch(/^npm ci --ignore-scripts /);
    }
    const rebuilds = commands.filter((command) => REBUILD_COMMAND.test(command));
    expect(rebuilds).toEqual(ALLOWED_REBUILDS);
  });

  it("every install among the package scripts carries --ignore-scripts", () => {
    const scripts = (
      JSON.parse(read("package.json")) as { scripts: Record<string, string> }
    ).scripts;
    const installs = Object.entries(scripts).filter(([, command]) =>
      INSTALL_COMMAND.test(command),
    );
    expect(installs.map(([name]) => name).sort()).toEqual([
      "toolchain:astro",
      "toolchain:start",
    ]);
    for (const [name, command] of installs) {
      expect(command, name).toMatch(/^npm ci --ignore-scripts --prefix sandbox\/toolchains\//);
    }
    expect(
      Object.entries(scripts)
        .filter(([, command]) => REBUILD_COMMAND.test(command))
        .map(([name]) => name),
    ).toEqual(ALLOWED_REBUILDS);
  });
});

/**
 * A package manager handed a verb that installs or runs a package, in code:
 * as one command string (`"npm ci"`), or as a program and its arguments
 * (`"npm", ["ci"]`). `npx` is such a verb by itself.
 */
const INSTALL_VERBS = "(?:install|ci|add|i|rebuild|dlx|exec)";
const INSTALL_IN_CODE = new RegExp(
  `(?:\\b${PACKAGE_MANAGER}\\b["'\`]?\\s*,?\\s*\\[?\\s*["'\`]?\\s*${INSTALL_VERBS}\\b)|\\bnpx\\b`,
);

function sourceFiles(directory: string): string[] {
  const found: string[] = [];
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === "__fixtures__" || entry.name === "node_modules") continue;
      found.push(...sourceFiles(path));
      continue;
    }
    if (!/\.(?:ts|tsx|mts|mjs|js)$/.test(entry.name)) continue;
    if (/\.(?:test|test-support|generated)\./.test(entry.name)) continue;
    found.push(path);
  }
  return found;
}

/** Source with its comments blanked, line numbers kept. */
function withoutComments(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, (comment) => comment.replace(/[^\n]/g, " "))
    .replace(/(^|[^:"'`\\])\/\/[^\n]*/g, "$1");
}

type InstallSite = { file: string; line: number; text: string };

function installSites(): InstallSite[] {
  const sites: InstallSite[] = [];
  for (const root of ["src/lib", "src/server"]) {
    for (const path of sourceFiles(join(REPOSITORY_ROOT, root))) {
      const lines = withoutComments(readFileSync(path, "utf8")).split("\n");
      lines.forEach((text, index) => {
        if (!INSTALL_IN_CODE.test(text)) return;
        sites.push({
          file: relative(REPOSITORY_ROOT, path).split("\\").join("/"),
          line: index + 1,
          text: text.trim(),
        });
      });
    }
  }
  return sites;
}

/** The line span of `function <name>` in `source`, or null when absent. */
function functionSpan(
  source: string,
  name: string,
): { start: number; end: number } | null {
  const lines = source.split("\n");
  const start = lines.findIndex((line) =>
    new RegExp(`\\bfunction\\s+${name}\\b`).test(line),
  );
  if (start < 0) return null;
  let depth = 0;
  let opened = false;
  for (let index = start; index < lines.length; index += 1) {
    for (const character of lines[index]!) {
      if (character === "{") {
        depth += 1;
        opened = true;
      } else if (character === "}") depth -= 1;
    }
    if (opened && depth === 0) return { start: start + 1, end: index + 1 };
  }
  return null;
}

describe("nothing installs a package while Morph runs", () => {
  it("recognizes an install however the command is passed", () => {
    for (const code of [
      'await session.exec("npm ci --prefix /workspace");',
      'spawn("npm", ["install"]);',
      "execFile(`pnpm`, [`add`, name]);",
      'session.startProcess("yarn add left-pad");',
      'exec("bun install");',
      'exec("npm rebuild esbuild");',
      'exec("pnpm dlx create-thing");',
      'exec("npx create-thing");',
      'spawn("pnpm", ["exec", "thing"]);',
    ]) {
      expect(INSTALL_IN_CODE.test(code), code).toBe(true);
    }
    for (const code of [
      "// Installed with `npm ci` in the image.",
      'throw new Error("Run pnpm toolchain:start to install the toolchain.");',
      'const manager = "npm";',
    ]) {
      expect(INSTALL_IN_CODE.test(withoutComments(code)), code).toBe(false);
    }
  });

  it("no code under src/lib or src/server passes an install verb to a package manager, outside the one named home", () => {
    const sites = installSites();
    const home = functionSpan(
      read(THEME_INSTALL_HOME.file),
      THEME_INSTALL_HOME.function,
    );
    const outside = sites.filter(
      (site) =>
        site.file !== THEME_INSTALL_HOME.file ||
        home === null ||
        site.line < home.start ||
        site.line > home.end,
    );
    expect(outside).toEqual([]);
    // Inside it, when it exists: never without --ignore-scripts.
    if (home !== null) {
      const body = read(THEME_INSTALL_HOME.file)
        .split("\n")
        .slice(home.start - 1, home.end)
        .join("\n");
      expect(body).toContain("--ignore-scripts");
    }
  });

  it("is zero today: the home is named and its contract written, and the function does not exist yet", () => {
    expect(installSites()).toEqual([]);
    const source = read(THEME_INSTALL_HOME.file);
    expect(functionSpan(source, THEME_INSTALL_HOME.function)).toBeNull();
    // The contract the first install must meet, kept beside the link step
    // it would replace.
    expect(source).toContain(THEME_INSTALL_HOME.function);
    for (const term of [
      "frozen lockfile",
      "--ignore-scripts",
      "fresh container per retry",
      "no platform credential",
    ]) {
      expect(source, term).toContain(term);
    }
  });
});

/** A native Start project: its own Vite and Wrangler configuration. */
const NATIVE_PROJECT = [
  {
    path: "vite.config.ts",
    content: `import { defineConfig } from "vite";
import { cloudflare } from "@cloudflare/vite-plugin";
import { tanstackStart } from "@tanstack/react-start/plugin/vite";
export default defineConfig({ plugins: [cloudflare({ viteEnvironment: { name: "ssr" } }), tanstackStart()] });
`,
  },
  {
    path: "wrangler.jsonc",
    content: `{
  "name": "shop",
  "compatibility_date": "2025-09-02",
  "compatibility_flags": ["nodejs_compat"],
  "main": "@tanstack/react-start/server-entry",
}`,
  },
  {
    path: "src/components/Hero.tsx",
    content: "export default function Hero() { return <h1>Hi</h1>; }\n",
  },
];

const PACKAGE_MANAGER_CONFIGS = [
  ".npmrc",
  ".yarnrc",
  ".yarnrc.yml",
  "pnpm-workspace.yaml",
  ".pnpmfile.cjs",
  ".pnpmfile.mjs",
] as const;

describe("a package manager's configuration never reaches a workspace", () => {
  it("names each such file, at any depth and in any case", () => {
    for (const name of PACKAGE_MANAGER_CONFIGS) {
      expect(isPackageManagerConfigPath(name), name).toBe(true);
      expect(isPackageManagerConfigPath(`src/${name}`), name).toBe(true);
      expect(isPackageManagerConfigPath(`src\\${name.toUpperCase()}`), name).toBe(true);
    }
    for (const name of ["npmrc.ts", "src/yarnrc.md", "pnpm-workspace.yaml.tsx", ".npmrc.md", "src/pnpmfile.cjs"]) {
      expect(isPackageManagerConfigPath(name), name).toBe(false);
    }
  });

  it("refuses package-manager configuration except the ignored .npmrc", () => {
    for (const name of PACKAGE_MANAGER_CONFIGS) {
      for (const path of [name, `packages/app/${name}`]) {
        if (name === ".npmrc") {
          expect(refuseThemeWorkspacePath(path), path).toBeNull();
          expect(
            refuseThemeWorkspacePath(path, { ownStartConfig: true }),
            path,
          ).toBeNull();
          expect(refuseNativeProjectFiles([path]), path).toBeNull();
        } else {
          expect(refuseThemeWorkspacePath(path), path).toContain(
            "RESERVED_THEME_PATH",
          );
          expect(
            refuseThemeWorkspacePath(path, { ownStartConfig: true }),
            path,
          ).toContain("RESERVED_THEME_PATH");
          expect(refuseNativeProjectFiles([path]), path).toMatchObject({
            ok: false,
            code: "NATIVE_PACKAGE_MANAGER_CONFIG",
          });
        }
      }
    }
  });

  it("refuses a native build of a project that holds one, except the ignored .npmrc", () => {
    for (const name of PACKAGE_MANAGER_CONFIGS) {
      const plan = planNativeStartBuild([
        ...NATIVE_PROJECT,
        { path: name, content: "ignore-scripts=false\n" },
      ]);
      if (name === ".npmrc") {
        expect(plan, name).toMatchObject({ ok: true });
        if (!plan.ok) continue;
        expect(
          plan.workspaceFiles.some((file) => file.path === name),
          name,
        ).toBe(false);
        expect(plan.warnings, name).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              code: "NATIVE_PACKAGE_MANAGER_CONFIG_IGNORED",
              path: name,
            }),
          ]),
        );
      } else {
        expect(plan, name).toMatchObject({
          ok: false,
          code: "NATIVE_PACKAGE_MANAGER_CONFIG",
        });
      }
    }
  });

  it("omits the ignored files from a managed workspace and reports them in preview", () => {
    for (const mode of ["build", "preview-server"] as const) {
      const plan = planThemeSandboxWorkspace({
        files: [
          ...STARTER_THEME_FILES,
          { path: ".npmrc", content: "//registry/:_authToken=secret-token\n" },
          { path: ".env.example", content: "SECRET=1\n" },
        ],
        entry: "src/routes/index.tsx",
        buildId: "bld_ignored_files",
        approvedDependencies: new Set(DEFAULT_APPROVED_DEPENDENCIES),
        mode,
      });
      if (!plan.ok) throw new Error(plan.errorMessage);
      const paths = plan.workspaceFiles.map((file) =>
        file.path.replace(/^\/workspace\//, ""),
      );
      expect(paths).not.toContain(".npmrc");
      expect(paths).not.toContain(".env.example");
      expect(plan.previewWarnings).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            path: ".npmrc",
            message: expect.stringContaining("ignores"),
          }),
          expect.objectContaining({
            path: ".env.example",
            message: expect.stringContaining("ignores"),
          }),
        ]),
      );
    }
  });

  it("is never written by a plan: the managed workspace and the native one hold none", () => {
    const planned: string[] = [];
    for (const mode of ["build", "preview-server"] as const) {
      const plan = planThemeSandboxWorkspace({
        files: STARTER_THEME_FILES,
        entry: "src/routes/index.tsx",
        buildId: "bld_install_isolation",
        approvedDependencies: new Set(DEFAULT_APPROVED_DEPENDENCIES),
        mode,
      });
      if (!plan.ok) throw new Error(plan.errorMessage);
      planned.push(...plan.workspaceFiles.map((file) => file.path));
    }
    const native = planNativeStartBuild(NATIVE_PROJECT);
    if (!native.ok) throw new Error(native.message);
    planned.push(...native.workspaceFiles.map((file) => file.path));
    expect(planned.length).toBeGreaterThan(STARTER_THEME_FILES.length);
    expect(planned.filter((path) => isPackageManagerConfigPath(path))).toEqual([]);
  });
});
