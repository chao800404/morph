import {
  isBinaryWorkspaceFile,
  type ThemeWorkspacePlanFile,
} from "./theme-sandbox-workspace";
import { readSandboxBytes } from "./sandbox-toolchain";
import type {
  PreviewViteCacheManifest,
  PreviewViteCacheStore,
} from "./r2-preview-vite-cache-store";

/**
 * Vite's bundled dependencies, kept from one Live Preview container for the
 * next one's cold start.
 *
 * Bundling them is most of the time a cold dev server takes to open its port,
 * and a new container has none. The directory is Vite's own (`cacheDir`, as
 * the framework's adapter sets it): nothing of how a page renders changes,
 * and Vite still makes its own check and bundles again where that fails.
 *
 * Vite's check covers the lockfile and the names of the config's plugins, not
 * their code. So the key here covers more (`previewViteCacheKey`), and a
 * cache is used only under the key it was saved for. A miss costs time only.
 *
 * What a cache holds was written beside running Theme code. It is stored for
 * that preview alone, and unpacked only where Theme code may already run.
 */

const FORMAT = 1;
const MARKUP_OR_STYLE = /\.(?:astro|mdx?|css|s[ac]ss|less|styl|pcss)$/i;
const SOURCE =
  /\.(?:astro|mdx?|[cm]?[jt]sx?|css|s[ac]ss|less|styl|pcss|vue|svelte|html?|svg|txt)$/i;
const MODULE = /\.[cm]?[jt]sx?$/i;
const EXTENSIONS = [
  "",
  ".ts",
  ".mts",
  ".cts",
  ".js",
  ".mjs",
  ".cjs",
  ".tsx",
  ".jsx",
  ".json",
];
/** Written by Morph: its config, its modules, its copies of draft content. */
const MORPH_OWN = /^(?:\.morph[/-]|__morph_|src\/morph\/)/;

export type PreviewViteCacheKeyInput = Readonly<{
  files: readonly ThemeWorkspacePlanFile[];
  workspaceRoot: string;
  /** The config the dev server is started with, relative to the workspace. */
  configPath: string;
  /** Vite's cache directory, relative to the workspace. */
  cacheDirectory: string;
  /** Names the bytes of the installed packages. */
  packages: string;
  rootScripts: readonly string[];
}>;

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    bytes as Uint8Array<ArrayBuffer>,
  );
  return Array.from(new Uint8Array(digest), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
}

function resolveRelative(from: string, specifier: string): string | null {
  const parts = from.split("/").slice(0, -1);
  for (const part of specifier.split("/")) {
    if (part === "" || part === ".") continue;
    if (part !== "..") parts.push(part);
    else if (parts.pop() === undefined) return null;
  }
  return parts.join("/");
}

/**
 * The workspace files the config is made of: what it imports, and what those
 * modules name by path. Null where that cannot be told from the text.
 */
function configFiles(
  texts: ReadonlyMap<string, string>,
  paths: readonly string[],
  configPath: string,
): Set<string> | null {
  const found = new Set<string>();
  const open = [configPath];
  while (open.length > 0) {
    const file = open.pop()!;
    if (found.has(file)) continue;
    const text = texts.get(file);
    if (text === undefined) return null;
    found.add(file);
    if (!MODULE.test(file)) continue;
    // Morph's own modules carry plugin source as text, and import the Theme's
    // config by a plain relative import: what they name is followed, no more.
    const own = MORPH_OWN.test(file);
    if (
      !own &&
      /\b(?:import|require)\s*\(\s*(?!["'][^"'\n]+["']\s*[,)])/.test(text)
    ) {
      return null;
    }
    const specifiers = text.matchAll(
      /(?:\bfrom\s*|\bimport\s*\(?\s*|\brequire\s*\(\s*)(["'])([^"'\n]+)\1/g,
    );
    for (const [, , specifier] of specifiers) {
      if (own && !specifier!.startsWith(".")) continue;
      if (/^[#/]/.test(specifier!)) return null;
      if (!specifier!.startsWith(".")) continue;
      const target = resolveRelative(file, specifier!.split("?")[0]!);
      if (target === null) {
        if (own) continue;
        return null;
      }
      const stem = target.replace(/\.[cm]?jsx?$/, "");
      const match = [
        ...EXTENSIONS.map((extension) => target + extension),
        ...EXTENSIONS.map((extension) => `${target}/index${extension}`),
        ...EXTENSIONS.map((extension) => stem + extension),
      ].find((candidate) => texts.has(candidate));
      if (match === undefined) {
        if (own) continue;
        return null;
      }
      open.push(match);
    }
    if (own) continue;
    for (const named of paths) {
      if (!MORPH_OWN.test(named) && text.includes(named)) found.add(named);
    }
  }
  return found;
}

function hasFolderPackages(packageJson: string | undefined): boolean {
  return (
    packageJson !== undefined &&
    /"workspaces"\s*:|"(?:file|link|portal|workspace):/.test(packageJson)
  );
}

/**
 * The key of the Vite cache these files make.
 *
 * Where the config's own files can be told, it covers those and every file
 * that is not source code (package.json, the lockfile, data). Where they
 * cannot, or the Theme's packages can hold its own code, it covers every
 * script too; where the Theme runs root scripts, which may write into its
 * packages, every binary as well. Markup and styles are in it only where the
 * config names them.
 */
export async function previewViteCacheKey(
  input: PreviewViteCacheKeyInput,
): Promise<string> {
  const root = `${input.workspaceRoot}/`;
  const texts = new Map<string, string>();
  const binaries = new Map<string, string>();
  for (const file of input.files) {
    const relative = file.path.startsWith(root)
      ? file.path.slice(root.length)
      : file.path;
    if (isBinaryWorkspaceFile(file)) binaries.set(relative, file.binary.digest);
    else texts.set(relative, file.content);
  }
  const config = configFiles(
    texts,
    [...texts.keys(), ...binaries.keys()],
    input.configPath,
  );
  const scripted = input.rootScripts.length > 0;
  const wide =
    config === null || scripted || hasFolderPackages(texts.get("package.json"));
  const covered = (file: string) =>
    (config?.has(file) ?? file === input.configPath) ||
    (MORPH_OWN.test(file)
      ? config === null && file.startsWith(".morph/") && MODULE.test(file)
      : wide
        ? !MARKUP_OR_STYLE.test(file)
        : !SOURCE.test(file));
  const encoder = new TextEncoder();
  const entries: [string, string][] = [];
  for (const [file, text] of texts) {
    if (covered(file))
      entries.push([file, await sha256Hex(encoder.encode(text))]);
  }
  for (const [file, digest] of binaries) {
    if (scripted || config?.has(file)) entries.push([file, digest]);
  }
  entries.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return sha256Hex(
    encoder.encode(
      JSON.stringify([
        FORMAT,
        input.configPath,
        input.cacheDirectory,
        input.packages,
        input.rootScripts,
        entries,
      ]),
    ),
  );
}

const quoted = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`;
const baseName = (directory: string) =>
  directory.slice(directory.lastIndexOf("/") + 1);
const parentOf = (directory: string) =>
  directory.slice(0, directory.lastIndexOf("/"));

/** Names which dependencies a cache holds: Vite's own records of them. */
const stateCommand = (directory: string) =>
  `find ${quoted(directory)} -maxdepth 2 -name _metadata.json -print0 | LC_ALL=C sort -z | xargs -0 -r cat | sha256sum | cut -d' ' -f1`;

/** In a shell of its own: the session's keeps its options and directory. */
const inBash = (script: string) => `bash -c ${quoted(script)}`;

/**
 * Unpacks the parts (each already checked against its digest) into Vite's
 * cache directory and prints its state. Fails, and leaves that directory as
 * it is, where there is one already. The parts are gone either way.
 */
export function placePreviewViteCacheCommand(input: {
  parts: string;
  directory: string;
}): string {
  const beside = `${input.directory}.restore`;
  return inBash(
    `trap ${quoted(`rm -rf ${quoted(input.parts)} ${quoted(beside)}`)} EXIT; set -e -o pipefail; [ ! -e ${quoted(input.directory)} ]; rm -rf ${quoted(beside)}; mkdir -p ${quoted(beside)}; cat ${quoted(input.parts)}/part-* | tar -xzf - -C ${quoted(beside)}; mv -T ${quoted(beside)}/${quoted(baseName(input.directory))} ${quoted(input.directory)}; ${stateCommand(input.directory)}`,
  );
}

/** Succeeds where a start finds no cache: what it makes is then its own. */
export function noPreviewViteCacheCommand(directory: string): string {
  return inBash(`[ ! -e ${quoted(directory)} ]`);
}

export type PreviewViteCacheSavePlan = Readonly<{
  /** The preview this cache is of, and is kept for. */
  scope: string;
  key: string;
  directory: string;
  /** The workspace's marker, and what it holds while nothing wrote there. */
  fingerprintPath: string;
  fingerprint: string;
  /** The state a restored cache reported, or null where none was restored. */
  restored: string | null;
}>;

export type PreviewViteCacheSaveResult = Readonly<{
  outcome: "saved" | "unchanged" | "skipped";
  reason?: string;
  sizeBytes?: number;
}>;

type CacheContainer = {
  exec(
    command: string,
    options?: { cwd?: string; timeout?: number },
  ): Promise<{
    success?: boolean;
    exitCode?: number;
    stdout?: string;
    stderr?: string;
  }>;
  readFile(path: string, options?: { encoding?: "none" }): Promise<unknown>;
};

const PART_BYTES = 3 * 1024 * 1024;
const MAX_PARTS = 200;
const SCRATCH = "/tmp/morph-vite-cache-save";

/** Prints `unchanged`, or the parts it wrote; exits non-zero with a reason. */
function packCommand(
  plan: PreviewViteCacheSavePlan,
  scratch: string,
  partBytes: number,
): string {
  const directory = quoted(plan.directory);
  const current = [
    `[ "$(tr -d '\\n' < ${quoted(plan.fingerprintPath)})" = ${quoted(plan.fingerprint)} ] || { echo workspace-changed >&2; exit 3; }`,
    `[ -z "$(find ${directory} -maxdepth 1 -name '*_temp*' -print -quit)" ] || { echo still-bundling >&2; exit 3; }`,
  ].join("; ");
  return inBash(
    `set -e -o pipefail; rm -rf ${quoted(scratch)}; mkdir -p ${quoted(scratch)}; [ -d ${directory} ] || { echo no-cache >&2; exit 3; }; ${current}; [ -z "$(find ${directory} ! -type f ! -type d -print -quit)" ] || { echo not-plain-files >&2; exit 3; }; state=$(${stateCommand(plan.directory)}); [ "$state" != ${quoted(plan.restored ?? "")} ] || { echo unchanged; exit 0; }; nice -n 19 tar -C ${quoted(parentOf(plan.directory))} -cf - ${quoted(baseName(plan.directory))} | nice -n 19 gzip -1 | split -b ${partBytes} -d -a 5 - ${quoted(scratch)}/part-; ${current}; [ "$state" = "$(${stateCommand(plan.directory)})" ] || { echo bundled-again >&2; exit 3; }; cd ${quoted(scratch)}; for part in part-*; do echo "$(sha256sum "$part" | cut -d' ' -f1) $(stat -c %s "$part")"; done`,
  );
}

/**
 * Stores the cache a dev server has made, after its start has answered. Best
 * effort: a cache that could not be kept is made again by the next start.
 *
 * `wanted` is asked before each step in the container, so a save never
 * reaches one that stopped, which would start it again.
 */
export async function savePreviewViteCache(
  container: CacheContainer,
  store: PreviewViteCacheStore,
  plan: PreviewViteCacheSavePlan,
  options: Readonly<{
    wanted(): boolean;
    scratch?: string;
    partBytes?: number;
  }>,
): Promise<PreviewViteCacheSaveResult> {
  const scratch = options.scratch ?? SCRATCH;
  const skipped = (reason: string) => ({ outcome: "skipped" as const, reason });
  if (!options.wanted()) return skipped("no-longer-wanted");
  try {
    const packed = await container.exec(
      packCommand(plan, scratch, options.partBytes ?? PART_BYTES),
      { cwd: "/", timeout: 120_000 },
    );
    if (!(packed.success ?? packed.exitCode === 0)) {
      return skipped((packed.stderr ?? "").trim().slice(-200) || "pack-failed");
    }
    const lines = (packed.stdout ?? "").trim().split("\n");
    if (lines[0] === "unchanged") return { outcome: "unchanged" };
    const parts = lines.map((line) => {
      const [sha256 = "", size = ""] = line.split(" ");
      return { sha256, sizeBytes: Number(size) };
    });
    if (
      parts.length > MAX_PARTS ||
      parts.some(
        (part) => !/^[0-9a-f]{64}$/.test(part.sha256) || !(part.sizeBytes > 0),
      )
    ) {
      return skipped(
        parts.length > MAX_PARTS ? "too-large" : "listing-unreadable",
      );
    }
    const manifest: PreviewViteCacheManifest = {
      format: 1,
      attempt: crypto.randomUUID(),
      sizeBytes: parts.reduce((sum, part) => sum + part.sizeBytes, 0),
      parts,
    };
    for (const [index, part] of parts.entries()) {
      if (!options.wanted()) return skipped("no-longer-wanted");
      const bytes = await readSandboxBytes(
        container,
        `${scratch}/part-${String(index).padStart(5, "0")}`,
      );
      if (
        bytes.byteLength !== part.sizeBytes ||
        (await sha256Hex(bytes)) !== part.sha256
      ) {
        return skipped("part-changed");
      }
      await store.writePart(
        store.partKey(plan.scope, plan.key, manifest, index),
        bytes,
      );
    }
    await store.writeManifest(plan.scope, plan.key, manifest);
    await store.prune(plan.scope);
    return { outcome: "saved", sizeBytes: manifest.sizeBytes };
  } finally {
    if (options.wanted()) {
      await container
        .exec(`find ${quoted(scratch)} -mindepth 1 -delete`, {
          cwd: "/",
          timeout: 30_000,
        })
        .catch(() => undefined);
    }
  }
}
