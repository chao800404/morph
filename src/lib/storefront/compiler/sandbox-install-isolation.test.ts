// @vitest-environment node
import { readFileSync, readdirSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { STARTER_THEME_FILES } from "../starter-theme-files";
import { refuseNativeProjectFiles } from "../theme-framework/cloudflare-native-build";
import { planNativeStartBuild } from "../theme-framework/tanstack-start-native-build";
import {
  NO_LOCAL_WORKERS_RUNTIME,
  deploymentSandboxSessionId,
  wranglerDeployInvocation,
} from "../service/sandbox-wrangler-theme-worker-deployer";
import {
  THEME_INSTALL_ENVIRONMENT_KEYS,
  themeInstallEnvironment,
} from "./sandbox-toolchain";
import { DEFAULT_APPROVED_DEPENDENCIES } from "./sandbox-vite-theme-build-runner.types";
import { planThemeSandboxWorkspace } from "./theme-sandbox-workspace";
import {
  isPackageManagerConfigPath,
  refuseThemeWorkspacePath,
} from "./theme-workspace-path";

/**
 * Where packages get installed, pinned by structure (Category A design §4).
 *
 * Morph's own toolchains are installed in three places only, each from a
 * lockfile Morph commits and each without running any package's install
 * script: the Sandbox image (Dockerfile.sandbox) and the two `toolchain:*`
 * scripts that install the same lockfiles into a checkout.
 *
 * A Theme's own packages are installed in one place: the function
 * `installThemeDependencies` in `compiler/sandbox-toolchain.ts`
 * (owner decision, 2026-12-15: a Theme's lockfile is installed exactly,
 * lifecycle scripts included, in a container that holds no credential).
 * This file names that home so an install cannot appear anywhere else
 * unnoticed, and pins what keeps a credential away from it: the fixed
 * environment every command there runs with, and that a build container is
 * never the deployment container, the only one handed a Cloudflare token.
 */
const REPOSITORY_ROOT = resolve(import.meta.dirname, "../../../..");

/** The one file and function a Theme dependency install may live in. */
const THEME_INSTALL_HOME = {
  file: "src/lib/storefront/compiler/sandbox-toolchain.ts",
  function: "installWithinDeadline",
} as const;

/**
 * The one file that has a manager write a lockfile again, for a change the
 * author confirmed. It installs nothing into a Theme and runs no script.
 */
const THEME_RELOCK_FILE = "src/lib/storefront/compiler/theme-relock.ts";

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
    // The platform toolchain, the Start toolchain and the two Astro
    // toolchains (7.4 and 7.5), plus the isolated asset acquisition tool.
    expect(installs).toHaveLength(5);
    expect(installs).toContain(
      "npm ci --ignore-scripts --no-audit --no-fund --cache /tmp/asset-npm",
    );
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

describe("a package is installed while Morph runs in one place only", () => {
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

  it("no code under src/lib or src/server passes an install verb to a package manager, outside the Theme install's one named home", () => {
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
    expect(
      outside.filter((site) => site.file !== THEME_RELOCK_FILE),
    ).toEqual([]);
  });

  it("the one file that writes a lockfile again resolves only, runs no script and holds no credential", () => {
    const source = withoutComments(read(THEME_RELOCK_FILE));
    const commands = source
      .split(/(?=\b(?:npm|pnpm|yarn|bun) install\b)/)
      .filter((text) => /^(?:npm|pnpm|yarn|bun) install\b/.test(text))
      .map((text) => text.split(/[`"\n;]/)[0]!);
    expect(commands).toHaveLength(5);
    for (const command of commands) {
      expect(command, command).toMatch(
        /^npm install --prefix \$\{ROOT\}\/manager --no-save --ignore-scripts \$\{spec\}|^npm install --package-lock-only --ignore-scripts |^(?:pnpm|bun) install --lockfile-only .*--ignore-scripts|^yarn install --mode=update-lockfile$/,
      );
    }
    expect(source).toMatch(/YARN_ENABLE_SCRIPTS=0 [^`]*yarn install/);
    expect(source).toContain("env: themeInstallEnvironment(ROOT)");
    expect(source.match(/session\s*\.exec\(/g)).toHaveLength(1);
    expect(source).not.toMatch(/process\.env|cloudflare:workers/);
  });

  it("the one home installs a frozen lockfile only, with the fixed environment", () => {
    const source = read(THEME_INSTALL_HOME.file);
    const home = functionSpan(source, THEME_INSTALL_HOME.function);
    expect(home).not.toBeNull();
    const inside = installSites().filter(
      (site) =>
        site.file === THEME_INSTALL_HOME.file &&
        site.line >= home!.start &&
        site.line <= home!.end,
    );
    expect(inside.length).toBeGreaterThan(0);
    // Each manager's frozen install, never a verb that resolves a range. The
    // one other: pnpm, Yarn or Bun itself, fetched at an exact version.
    const verbs = inside.flatMap((site) =>
      site.text.split(/(?=\b(?:npm|pnpm|yarn|bun) (?:ci|install|i|add|exec|dlx)\b)/),
    );
    const commands = verbs.filter(
      (text) =>
        /^(?:npm|pnpm|yarn|bun) (?:ci|install|i|add|exec|dlx)\b/.test(text) &&
        // The two messages that say npm's own install did not succeed.
        !/^npm ci (?:refused the lockfile|failed for)/.test(text),
    );
    expect(commands).toHaveLength(6);
    for (const command of commands) {
      expect(command, command).toMatch(
        /^npm ci |^npm install --prefix \.npm-cache\/manager --no-save --no-audit --no-fund \$\{spec\}|^(?:pnpm|yarn|bun) install --(?:frozen-lockfile|immutable)\b/,
      );
    }
    const body = withoutComments(source)
      .split("\n")
      .slice(home!.start - 1, home!.end)
      .join("\n");
    // Every command in it is given an environment, and the only one made
    // there is the fixed list.
    expect(body).toContain("const env = themeInstallEnvironment(root);");
    const execs = body.match(/session\.exec\([\s\S]*?\n\s*\);/g) ?? [];
    expect(execs.length).toBeGreaterThan(0);
    for (const call of execs) expect(call, call).toMatch(/\benv\b/);
    expect(body).not.toMatch(/process\.env|cloudflare:workers/);
    // The contract, kept beside the function.
    for (const term of [
      "frozen lockfile",
      "lifecycle scripts run",
      "no platform credential",
      "never a deployment",
    ]) {
      expect(source, term).toContain(term);
    }
  });
});

/**
 * No Cloudflare token, API key or Morph secret is where a Theme's install or
 * build can read it: not in the environment its commands get, not in the
 * container's own environment, and not in the same container at another
 * time.
 */
describe("a Theme's install and build run beside no credential", () => {
  const SECRET_NAME =
    /TOKEN|SECRET|PASSWORD|CREDENTIAL|API_KEY|ACCESS_KEY|PRIVATE|CLOUDFLARE|BETTER_AUTH|DATABASE|R2_/i;

  it("the install environment is a fixed list with no credential in it", () => {
    const root = `/opt/morph-deps/${"a".repeat(64)}`;
    const env = themeInstallEnvironment(root);
    expect(Object.keys(env).sort()).toEqual([...THEME_INSTALL_ENVIRONMENT_KEYS]);
    // The one CLOUDFLARE_* name is an off switch, never a value of Morph's.
    const { CLOUDFLARE_CF_FETCH_ENABLED: lookup, ...others } = env;
    expect(lookup).toBe("false");
    for (const [key, value] of Object.entries(others)) {
      expect(key, key).not.toMatch(SECRET_NAME);
      expect(value, key).not.toMatch(SECRET_NAME);
    }
    // npm reads no user or global configuration, so no `.npmrc` with a
    // registry token is read from the image or a home directory.
    expect(env.NPM_CONFIG_USERCONFIG).toBe("/dev/null");
    expect(env.NPM_CONFIG_GLOBALCONFIG).toBe("/nonexistent/morph-no-global-npmrc");
    expect(env.HOME.startsWith(`${root}/`)).toBe(true);
  });

  it("no code that builds or previews a Theme names a deployment credential", () => {
    const named: string[] = [];
    for (const path of [
      ...sourceFiles(join(REPOSITORY_ROOT, "src/lib/storefront/compiler")),
      ...sourceFiles(join(REPOSITORY_ROOT, "src/lib/storefront/theme-framework")),
      join(REPOSITORY_ROOT, "src/server/build-sandbox.ts"),
      join(REPOSITORY_ROOT, "src/server/preview-sandbox.ts"),
      join(REPOSITORY_ROOT, "src/server/build-preview-sandbox.ts"),
    ]) {
      const source = withoutComments(readFileSync(path, "utf8"));
      if (/CLOUDFLARE_API_TOKEN|CLOUDFLARE_API_KEY|BETTER_AUTH_SECRET/.test(source)) {
        named.push(relative(REPOSITORY_ROOT, path).split("\\").join("/"));
      }
    }
    expect(named).toEqual([]);
  });

  it("no container is started with variables from the Worker's environment", () => {
    // The SDK starts a container with `envVars` (empty by default) and can be
    // told more with `setEnvVars`; nothing in Morph does either, so a
    // container's own environment is its image's.
    const setters: string[] = [];
    for (const root of ["src/lib", "src/server"]) {
      for (const path of sourceFiles(join(REPOSITORY_ROOT, root))) {
        const source = withoutComments(readFileSync(path, "utf8"));
        if (/\benvVars\b|\bsetEnvVars\b/.test(source)) {
          setters.push(relative(REPOSITORY_ROOT, path).split("\\").join("/"));
        }
      }
    }
    expect(setters).toEqual([]);
    // What the SDK itself copies from the Worker's environment into a
    // container: its two log settings, and nothing else. A new SDK that
    // copies more fails here before it ships.
    const sdkRoot = join(
      REPOSITORY_ROOT,
      "node_modules/@cloudflare/sandbox/dist",
    );
    const copied = readdirSync(sdkRoot)
      .filter((name) => name.endsWith(".js"))
      .flatMap((name) => {
        const source = readFileSync(join(sdkRoot, name), "utf8");
        return [
          ...source.matchAll(
            /\[([^\]]*)\]\.forEach\(\(key\) => \{\s*if \(envObj\?\.\[key\]\) this\.envVars\[key\]/g,
          ),
        ].map((match) => match[1]!.replace(/\s+/g, ""));
      });
    expect(copied).toEqual(['"SANDBOX_LOG_LEVEL","SANDBOX_LOG_FORMAT"']);
    const assigned = readdirSync(sdkRoot)
      .filter((name) => name.endsWith(".js"))
      .flatMap((name) =>
        [
          ...readFileSync(join(sdkRoot, name), "utf8").matchAll(
            /this\.envVars(?:\[[^\]]+\])? = /g,
          ),
        ].map(() => name),
      );
    // The log settings above, the HTTPS interception flag, and `setEnvVars`.
    expect(assigned.length).toBeLessThanOrEqual(4);
  });

  it("the only code handed a Cloudflare token runs it in a container no build uses, and destroys it", async () => {
    const deployer = withoutComments(
      read("src/lib/storefront/service/sandbox-wrangler-theme-worker-deployer.ts"),
    );
    // The token is in one exec's environment, never written to a file.
    expect(deployer).toMatch(/env: \{ \.\.\.invocation\.env \}/);
    expect(deployer).not.toMatch(/writeFile\([^)]*apiToken/);
    expect(deployer).toMatch(/finally \{[\s\S]*sandbox\?\.destroy\(\)/);
    // Its container is named from the release; a build's is its build id, a
    // UUID. The two can never be the same Durable Object, so never the same
    // container.
    const deployId = await deploymentSandboxSessionId(
      "00000000-0000-4000-8000-000000000001",
      "00000000-0000-4000-8000-000000000002",
    );
    expect(deployId).toMatch(/^deploy-[0-9a-f]{32}$/);
    expect(deployId).not.toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
    );
    const runner = withoutComments(
      read("src/lib/storefront/compiler/cloudflare-sandbox-vite-theme-build-runner.ts"),
    );
    expect(runner).toMatch(/provider\.getSandbox\(input\.buildId\)/);
  });

  it("the deployment's wrangler is given no Workers runtime to run a Theme's code with", () => {
    // wrangler profiles a Worker locally when its upload is refused for a
    // startup limit; that would run Theme code beside the token. What it
    // would start is named here, and is not a runtime. That this stops the
    // run is shown with the real wrangler in
    // sandbox-wrangler-deploy-destination.test.ts.
    const invocation = wranglerDeployInvocation({
      apiToken: "fake-token",
      accountId: "fake-account",
    });
    expect(NO_LOCAL_WORKERS_RUNTIME).toBe("/usr/bin/false");
    expect(invocation.env.MINIFLARE_WORKERD_PATH).toBe(NO_LOCAL_WORKERS_RUNTIME);
    // Only uploads: no flag that builds, profiles or previews.
    expect(invocation.argv.slice(1)).toEqual([
      "deploy",
      "--config",
      "/workspace/deploy/server/wrangler.json",
      "--env-file",
      "/dev/null",
    ]);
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

/**
 * A Theme may keep its package manager's settings file: it stays source, and
 * never reaches a workspace. It is not without effect: Core reads the root
 * one for a fixed list of install-behaviour keys and refuses a key that names
 * a registry or a credential (`readThemeNpmrc`; `chooseThemePackageManager`;
 * theme-package-manager.test.ts). `.pnpmfile.*` is code, and is refused as a
 * path.
 */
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

  it("refuses package-manager configuration that is code as a path, and keeps settings as source", () => {
    for (const name of PACKAGE_MANAGER_CONFIGS) {
      for (const path of [name, `packages/app/${name}`]) {
        if (!name.startsWith(".pnpmfile")) {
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

  it("refuses a native build of a project that holds such code; settings no workspace gets", () => {
    for (const name of PACKAGE_MANAGER_CONFIGS) {
      const plan = planNativeStartBuild([
        ...NATIVE_PROJECT,
        { path: name, content: "ignore-scripts=false\n" },
      ]);
      if (!name.startsWith(".pnpmfile")) {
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

  it("omits .npmrc and example variables from a managed workspace and reports them in preview", () => {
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
