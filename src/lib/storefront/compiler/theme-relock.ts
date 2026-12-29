import { chooseThemePackageManager } from "./theme-package-manager";
import { THEME_LOCKFILE_PATHS } from "./theme-lockfiles";
import {
  directThemeVersions,
  lockedThemeVersions,
  readThemeNpmrc,
  THEME_NPMRC_PATH,
  THEME_PACKAGE_LOCK_PATH,
} from "./theme-dependency-install";
import { inOwnShell, themeInstallEnvironment } from "./sandbox-toolchain";

/**
 * A project's lockfile written again for a changed `package.json`, by the
 * project's own package manager, in a build container that does nothing else.
 *
 * Only the lockfile is resolved: no package is unpacked into a project and no
 * script of the project's or of a package's runs. The project's files are not
 * there; the manager is given the manifest without its scripts, the lockfile
 * and the settings an install honours. What comes back is read as any
 * author's lockfile is, and refused if anything the project already locked
 * directly has moved.
 */
export const THEME_RELOCK_TIMEOUT_MS = 180_000;
/** What one source file may hold; a larger lockfile is not one to edit here. */
export const THEME_RELOCK_MAX_BYTES = 1024 * 1024;

const ROOT = "/tmp/morph-relock";

export type ThemeRelockSession = Readonly<{
  exec(
    command: string,
    options?: Readonly<{
      cwd?: string;
      timeoutMs?: number;
      timeout?: number;
      env?: Readonly<Record<string, string>>;
    }>,
  ): Promise<
    Readonly<{
      success?: boolean;
      exitCode?: number;
      stdout?: string;
      stderr?: string;
    }>
  >;
  writeFile(path: string, content: string): Promise<unknown>;
  readFile(path: string): Promise<string | Uint8Array>;
  destroy(): Promise<unknown>;
}>;

export type ThemeRelockPlan =
  | Readonly<{ ok: false; message: string }>
  | Readonly<{
      ok: true;
      lockfilePath: string;
      files: readonly Readonly<{ path: string; content: string }>[];
      command: string;
    }>;

/** Fetched by name and version from the registry, or named by a catalog. */
const REGISTRY_SPEC =
  /^$|^(?:npm:|catalog:)|^[\s\d.xX*^~<>=|v-][^:/]*$|^[a-z][\w.-]*$/i;

/** Every version the settings beside the dependencies put in their place. */
function replacements(settings: Record<string, unknown>): string[] {
  const strings = (value: unknown): string[] =>
    typeof value === "string"
      ? [value]
      : Object.values(record(value)).flatMap(strings);
  return [
    ...["overrides", "resolutions", "catalog", "catalogs"].flatMap((key) =>
      strings(settings[key]),
    ),
    ...Object.values(record(settings.packageExtensions)).flatMap((extension) =>
      ["dependencies", "optionalDependencies", "peerDependencies"].flatMap(
        (group) => strings(record(extension)[group]),
      ),
    ),
  ];
}

const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};

/** The command, and all it is given; decided before any container starts. */
export function planThemeRelock(
  files: ReadonlyMap<string, string>,
): ThemeRelockPlan {
  const refuse = (message: string) => ({ ok: false as const, message });
  let manifest: Record<string, unknown>;
  try {
    manifest = record(JSON.parse(files.get("package.json") ?? "null"));
  } catch {
    return refuse("package.json could not be read.");
  }
  for (const group of [
    "dependencies",
    "devDependencies",
    "optionalDependencies",
  ]) {
    for (const [name, spec] of Object.entries(record(manifest[group]))) {
      if (typeof spec !== "string" || !REGISTRY_SPEC.test(spec)) {
        return refuse(
          `package.json takes "${name}" from outside the npm registry, so Morph does not write its lockfile again. Add the packages listed here yourself, then import the project again.`,
        );
      }
    }
  }
  const choice = chooseThemePackageManager(files, manifest);
  if (choice.kind === "refused") return refuse(choice.message);
  const { scripts: _scripts, ...rest } = manifest;
  const settings = choice.kind === "manager" ? choice.manager.files : [];
  // A Git package runs its own scripts to be resolved, whatever the flags say.
  const replaced = [
    manifest,
    record(manifest.pnpm),
    ...settings
      .filter(({ path }) => /\.ya?ml$/.test(path))
      .map(({ content }) => record(JSON.parse(content))),
  ].flatMap(replacements);
  if (
    replaced.some((spec) => !spec.startsWith("$") && !REGISTRY_SPEC.test(spec))
  ) {
    return refuse(
      "The project replaces a package with one from outside the npm registry (overrides, resolutions or packageExtensions), so Morph does not write its lockfile again. Add the packages listed here yourself, then import the project again.",
    );
  }
  const packageJson = {
    path: "package.json",
    content: `${JSON.stringify(rest, null, 2)}\n`,
  };
  const own = `${ROOT}/cache`;
  if (choice.kind === "npm") {
    const lockfile = files.get(THEME_PACKAGE_LOCK_PATH);
    if (lockfile === undefined) return refuse("The project has no lockfile.");
    const npmrc = readThemeNpmrc(files.get(THEME_NPMRC_PATH));
    if (!npmrc.ok) return refuse(npmrc.message);
    return {
      ok: true,
      lockfilePath: THEME_PACKAGE_LOCK_PATH,
      files: [
        packageJson,
        { path: THEME_PACKAGE_LOCK_PATH, content: lockfile },
      ],
      command:
        `npm install --package-lock-only --ignore-scripts --allow-git=none ${npmrc.flags.join(" ")}`.trim(),
    };
  }
  const { name, version } = choice.manager;
  if (
    !/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(version) ||
    !choice.manager.settings.every((setting) =>
      /^[a-z-]+=[a-z]+$/.test(setting),
    )
  ) {
    return refuse(
      `${name} ${version} is not a version or a setting Morph runs.`,
    );
  }
  if (name === "yarn" && version.startsWith("1.")) {
    return refuse(
      "The project is locked by Yarn 1, which cannot write a lockfile without installing. Add the packages listed here yourself, then import the project again.",
    );
  }
  const spec = `${name === "yarn" ? "@yarnpkg/cli-dist" : name}@${version}`;
  // Beside the project, never in it: npm reads the overrides of the manifest
  // it runs next to.
  const fetched = `{ [ "$(cd / && ${name} --version 2>/dev/null)" = "${version}" ] || npm install --prefix ${ROOT}/manager --no-save --ignore-scripts ${spec}; }`;
  const relock = {
    pnpm: `pnpm install --lockfile-only --no-frozen-lockfile --ignore-scripts --store-dir ${own}/pnpm --config.manage-package-manager-versions=false ${choice.manager.settings.map((setting) => `--config.${setting}`).join(" ")}`.trim(),
    yarn: `YARN_ENABLE_SCRIPTS=0 YARN_ENABLE_TELEMETRY=0 YARN_ENABLE_IMMUTABLE_INSTALLS=false YARN_ENABLE_GLOBAL_CACHE=false YARN_CACHE_FOLDER=${own}/yarn YARN_GLOBAL_FOLDER=${own}/yarn-global yarn install --mode=update-lockfile`,
    bun: `bun install --lockfile-only --ignore-scripts --cache-dir ${own}/bun`,
  }[name];
  return {
    ok: true,
    lockfilePath: THEME_LOCKFILE_PATHS[name],
    files: [
      packageJson,
      { path: THEME_LOCKFILE_PATHS[name], content: choice.lockfile },
      ...settings,
    ],
    command: `${fetched} && export PATH="${ROOT}/manager/node_modules/.bin:$PATH" && ${relock}`,
  };
}

/** Which directly declared packages the new lockfile moved, but was not asked to. */
export function movedByRelock(
  before: ReadonlyMap<string, string>,
  after: ReadonlyMap<string, string>,
  asked: ReadonlySet<string>,
): string[] {
  const manifest = record(JSON.parse(before.get("package.json") ?? "null"));
  const next = record(JSON.parse(after.get("package.json") ?? "null"));
  const names = [
    "dependencies",
    "devDependencies",
    "optionalDependencies",
  ].flatMap((group) => Object.keys(record(manifest[group])));
  const was = lockedThemeVersions(before, manifest);
  const is = lockedThemeVersions(after, next);
  const given = directThemeVersions(before, manifest);
  const gives = directThemeVersions(after, next);
  return names
    .filter((name) => !asked.has(name))
    .filter((name) => {
      const old = was.get(name);
      // Not locked before (an optional package of another platform).
      if (!old) return false;
      // The project's own copy, not one some other package brought.
      if (given.has(name)) return gives.get(name) !== given.get(name);
      const now = is.get(name);
      return !now || ![...old].some((version) => now.has(version));
    })
    .sort();
}

export async function relockTheme(
  session: ThemeRelockSession,
  plan: Extract<ThemeRelockPlan, { ok: true }>,
): Promise<
  | Readonly<{ ok: true; content: string }>
  | Readonly<{ ok: false; message: string }>
> {
  const project = `${ROOT}/project`;
  const failed = (detail: string) => ({
    ok: false as const,
    message: `The lockfile could not be written again. Nothing was changed.\n${detail
      .trim()
      .split("\n")
      .slice(-15)
      .join("\n")
      .slice(-2_000)}`,
  });
  const run = (command: string, timeoutMs: number) =>
    session.exec(command, {
      cwd: "/tmp",
      timeoutMs,
      timeout: timeoutMs,
      env: themeInstallEnvironment(ROOT),
    });
  const directories = plan.files.flatMap(({ path }) =>
    path.includes("/")
      ? [`'${project}/${path.slice(0, path.lastIndexOf("/"))}'`]
      : [],
  );
  const made = await run(
    `rm -rf ${ROOT} && mkdir -p ${project} ${ROOT}/cache ${directories.join(" ")}`,
    30_000,
  );
  if (!(made.success ?? made.exitCode === 0)) return failed(made.stderr ?? "");
  for (const file of plan.files) {
    await session.writeFile(`${project}/${file.path}`, file.content);
  }
  const ran = await run(
    `${inOwnShell(`set -e; export GIT_ALLOW_PROTOCOL=none; cd ${project}; ${plan.command}`)} 2>&1`,
    THEME_RELOCK_TIMEOUT_MS,
  );
  if (!(ran.success ?? ran.exitCode === 0)) {
    return failed(`${ran.stdout ?? ""}\n${ran.stderr ?? ""}`);
  }
  const read = await session.readFile(`${project}/${plan.lockfilePath}`);
  const content =
    typeof read === "string"
      ? read
      : new TextDecoder("utf-8", { fatal: true }).decode(read);
  if (content === "") return failed("The new lockfile is empty.");
  if (new TextEncoder().encode(content).byteLength > THEME_RELOCK_MAX_BYTES) {
    return failed(
      "The new lockfile is larger than 1 MiB, the most one source file may hold.",
    );
  }
  return { ok: true, content };
}
