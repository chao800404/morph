import { FAILSAFE_SCHEMA, load as loadYaml, loadAll } from "js-yaml";
import { parseJsonc } from "../theme-framework/jsonc";

/**
 * What the lockfiles of pnpm, Yarn and Bun install, read into one shape, so
 * that what Morph holds of a Theme's packages (theme-dependency-install.ts)
 * is asked of every lockfile in the same words. npm's own lockfile is read
 * there: it names a place for every copy, which these do not.
 *
 * Reading only. Whether a lockfile agrees with `package.json` is the package
 * manager's own frozen install to say, and it does.
 */
export type ThemeLockfileManager = "pnpm" | "yarn" | "bun";

export { MANAGER_LOCKFILES as THEME_LOCKFILE_PATHS } from "../theme-framework/theme-package-files";

export type LockedThemePackage = Readonly<{
  /** The package installed, and the name it is installed under (an alias). */
  name: string;
  installedAs: string;
  version: string;
  /**
   * Where it comes from: the address the lockfile names, or null for the
   * public registry's own, which a lockfile leaves out.
   */
  source: string | null;
  /** Whether the lockfile holds a digest of it, or a commit it is pinned to. */
  pinned: boolean;
  /**
   * How many copies the lockfile installs of this one version: pnpm makes
   * one for every set of peers it is used with.
   */
  copies: number;
  /** Bun records the exact placement, including nested CLI copies. */
  bunRoot?: boolean;
  /** The versions of `name` this package is given. */
  dependency(name: string): readonly string[];
}>;

export type ReadThemeLockfile =
  | Readonly<{
      ok: true;
      /** The lockfile's own format, as it states it. */
      format: string;
      managerVersion?: string;
      packages: readonly LockedThemePackage[];
    }>
  | Readonly<{
      ok: false;
      reason: "unreadable" | "workspaces" | "local";
      detail: string;
    }>;

type YamlMap = Record<string, unknown>;

const map = (value: unknown): YamlMap =>
  value && typeof value === "object" && !Array.isArray(value)
    ? (value as YamlMap)
    : {};
const text = (value: unknown): string =>
  typeof value === "string" ? value : "";

/** `@s/a@1.0.0` is `@s/a` at `1.0.0`; the scope's `@` is not the separator. */
function splitAt(id: string): readonly [name: string, rest: string] {
  const at = id.indexOf("@", 1);
  return at < 0 ? [id, ""] : [id.slice(0, at), id.slice(at + 1)];
}

/** Every value a string: `1.10` is a version, not the number 1.1. */
function yaml(content: string): YamlMap {
  return map(loadYaml(content, { schema: FAILSAFE_SCHEMA }));
}

const LOCAL = /^(?:link|file|portal|workspace):/;
const COMMIT = /[#/=:][0-9a-f]{40}$/;

const local = (name: string): ReadThemeLockfile => ({
  ok: false,
  reason: "local",
  detail: name,
});

// pnpm 12 can prepend a second graph for the package manager itself.
// Never let an arbitrary YAML document disappear from the dependency checks.
function managerGraph(header: YamlMap): string {
  const reject = (): never => {
    throw new Error("Invalid pnpm manager document");
  };
  const only = (record: YamlMap, keys: string[]) => {
    if (Object.keys(record).some((key) => !keys.includes(key))) reject();
  };
  only(header, ["lockfileVersion", "importers", "packages", "snapshots"]);
  const importers = map(header.importers);
  only(importers, ["."]);
  const root = map(importers["."]);
  only(root, ["packageManagerDependencies", "configDependencies"]);
  if (
    root.configDependencies !== undefined &&
    (!root.configDependencies ||
      typeof root.configDependencies !== "object" ||
      Array.isArray(root.configDependencies) ||
      Object.keys(root.configDependencies).length !== 0)
  )
    reject();
  const managers = map(root.packageManagerDependencies);
  only(managers, ["pnpm"]);
  const manager = map(managers.pnpm);
  only(manager, ["specifier", "version"]);
  const version = text(manager.version);
  if (
    header.lockfileVersion !== "9.0" ||
    !/^12\.\d+\.\d+$/.test(version) ||
    version !== manager.specifier
  )
    reject();
  const packages = map(header.packages);
  const snapshots = map(header.snapshots);
  const id = "pnpm@" + version;
  const optional = map(map(snapshots[id]).optionalDependencies);
  if (!Object.hasOwn(packages, id) || !Object.hasOwn(snapshots, id)) reject();
  if (Object.keys(snapshots).some((key) => !Object.hasOwn(packages, key)))
    reject();
  for (const [key, value] of Object.entries(packages)) {
    if (key !== id) {
      const [name, locked] = splitAt(key);
      if (
        !/^@pnpm\/exe\.[a-z0-9-]+$/.test(name) ||
        locked !== version ||
        optional[name] !== version
      )
        reject();
    }
    const entry = map(value);
    only(entry, ["resolution", "engines", "hasBin", "cpu", "os", "libc"]);
    const resolution = map(entry.resolution);
    only(resolution, ["integrity"]);
    if (!text(resolution.integrity) || !Object.hasOwn(snapshots, key)) reject();
    only(
      map(snapshots[key]),
      key === id ? ["optionalDependencies"] : ["optional"],
    );
  }
  for (const name of Object.keys(optional)) {
    if (!Object.hasOwn(packages, name + "@" + version)) reject();
  }
  return version;
}

function readPnpm(content: string): ReadThemeLockfile {
  const docs = loadAll(content, undefined, { schema: FAILSAFE_SCHEMA });
  if (docs.length !== 1 && docs.length !== 2)
    throw new Error("Unexpected pnpm document count");
  const managerVersion =
    docs.length === 2 ? managerGraph(map(docs[0])) : undefined;
  const lock = map(docs.at(-1));
  const format = text(lock.lockfileVersion);
  if (format !== "9.0" && (format !== "6.0" || managerVersion))
    throw new Error("Unsupported pnpm lockfile format " + format);
  const legacy = format === "6.0";
  const importers =
    legacy && lock.importers === undefined
      ? { ".": lock }
      : map(lock.importers);
  const others = Object.keys(importers).filter((path) => path !== ".");
  if (others.length > 0) {
    return { ok: false, reason: "workspaces", detail: others.join(", ") };
  }
  // v6 stores each peer variant and its dependency edges in one entry.
  // Preserve the original bytes for the frozen install. Normalize only the
  // view used for the same source, alias and multiple-copy checks as v9.
  const snapshots = legacy
    ? (Object.create(null) as YamlMap)
    : map(lock.snapshots);
  const packages = map(lock.packages);
  const withoutSlash = (id: string) => (legacy ? id.replace(/^\//, "") : id);
  const packageEntries = new Map<string, unknown>();
  const withoutPeers = (id: string) => id.split("(")[0]!;
  for (const [key, value] of Object.entries(packages)) {
    const full = withoutSlash(key);
    if (legacy && (!key.startsWith("/") || !splitAt(full)[1]))
      return local(key);
    const id = legacy ? withoutPeers(full) : full;
    if (legacy) {
      snapshots[full] = value;
      if (packageEntries.has(id)) {
        const previous = map(map(packageEntries.get(id)).resolution);
        const next = map(map(value).resolution);
        if (
          Object.keys(previous).length !== Object.keys(next).length ||
          Object.keys(previous).some((key) => previous[key] !== next[key])
        )
          throw new Error("Inconsistent resolutions for " + id);
      }
    }
    packageEntries.set(id, value);
  }
  const byId = new Map<string, YamlMap[]>();
  for (const [key, value] of Object.entries(snapshots)) {
    const id = withoutPeers(key);
    byId.set(id, [...(byId.get(id) ?? []), map(value)]);
  }
  const versionOf = (locked: string) => {
    // An alias is given as `real@1.0.0`, any other package as `1.0.0`.
    const bare = withoutPeers(withoutSlash(locked));
    return /^\d/.test(bare) ? bare : splitAt(bare)[1];
  };

  const root = map(importers["."]);
  const aliases = new Map<string, string[]>();
  const noteAliases = (dependencies: YamlMap, read: (v: unknown) => string) => {
    for (const [as, value] of Object.entries(dependencies)) {
      const locked = withoutPeers(withoutSlash(read(value)));
      const [name] = splitAt(locked);
      if (/^\d/.test(locked) || name === as || !packageEntries.has(locked))
        continue;
      aliases.set(locked, [...(aliases.get(locked) ?? []), as]);
    }
  };
  for (const field of [
    "dependencies",
    "devDependencies",
    "optionalDependencies",
  ]) {
    for (const [name, value] of Object.entries(map(root[field]))) {
      if (LOCAL.test(text(map(value).version))) return local(name);
    }
    noteAliases(map(root[field]), (value) => text(map(value).version));
  }
  for (const snapshot of Object.values(snapshots)) {
    noteAliases(map(map(snapshot).dependencies), text);
    noteAliases(map(map(snapshot).optionalDependencies), text);
  }

  const found: LockedThemePackage[] = [];
  for (const [id, value] of packageEntries) {
    const entry = map(value);
    const [name, rest] = splitAt(id);
    const resolution = map(entry.resolution);
    if (LOCAL.test(rest) || resolution.type === "directory") return local(name);
    const tarball = text(resolution.tarball);
    const repository = text(resolution.repo);
    const source = repository
      ? `git+${repository}#${text(resolution.commit)}`
      : tarball || (/^\d/.test(rest) ? null : rest);
    const instances = byId.get(id) ?? [];
    for (const installedAs of [name, ...new Set(aliases.get(id) ?? [])]) {
      found.push({
        name,
        installedAs,
        version: text(entry.version) || rest,
        source,
        pinned: text(resolution.integrity) !== "" || COMMIT.test(source ?? ""),
        copies: Math.max(1, instances.length),
        dependency: (wanted) =>
          instances.flatMap((instance) => {
            const locked =
              text(map(instance.dependencies)[wanted]) ||
              text(map(instance.optionalDependencies)[wanted]);
            return locked ? [versionOf(locked)] : [];
          }),
      });
    }
  }
  return {
    ok: true,
    format,
    packages: found,
    ...(managerVersion ? { managerVersion } : {}),
  };
}

type YarnEntry = {
  descriptors: string[];
  version: string;
  resolution: string;
  integrity: string;
  dependencies: Record<string, string>;
};

/** Yarn 1's own format: one block per package, two spaces to a level. */
function yarnClassicEntries(content: string): YarnEntry[] | null {
  const entries: YarnEntry[] = [];
  const unquote = (value: string) => value.replace(/^"|"$/g, "");
  let entry: YarnEntry | null = null;
  let inDependencies = false;
  for (const line of content.split(/\r?\n/)) {
    if (line.trim() === "" || line.startsWith("#")) continue;
    if (!line.startsWith(" ")) {
      if (!line.endsWith(":")) return null;
      entry = {
        descriptors: line.slice(0, -1).split(/,\s*/).map(unquote),
        version: "",
        resolution: "",
        integrity: "",
        dependencies: {},
      };
      entries.push(entry);
      inDependencies = false;
      continue;
    }
    const field = /^( +)("[^"]+"|[^\s:]+)(?::|\s+(.*))?$/.exec(line);
    if (!entry || !field) return null;
    const key = unquote(field[2]!);
    const value = unquote((field[3] ?? "").trim());
    if (field[1]!.length > 2) {
      if (inDependencies) entry.dependencies[key] = value;
      continue;
    }
    inDependencies = key === "dependencies" || key === "optionalDependencies";
    if (key === "version") entry.version = value;
    else if (key === "resolved") entry.resolution = value;
    else if (key === "integrity") entry.integrity = value;
  }
  return entries;
}

/**
 * What a range no entry has is given: `resolutions` in package.json answered
 * it, and the lockfile does not say with which entry. So: any of that name.
 */
const resolvedElsewhere = (
  wanted: string,
  packages: readonly LockedThemePackage[],
): readonly string[] => [
  ...new Set(
    packages
      .filter(({ installedAs }) => installedAs === wanted)
      .map(({ version }) => version),
  ),
];

function readYarnClassic(content: string): ReadThemeLockfile {
  const entries = yarnClassicEntries(content);
  if (!entries) {
    return { ok: false, reason: "unreadable", detail: "not Yarn's format" };
  }
  const byDescriptor = new Map(
    entries.flatMap((entry) => entry.descriptors.map((d) => [d, entry] as const)),
  );
  const found: LockedThemePackage[] = [];
  for (const entry of entries) {
    const [address, fragment = ""] = entry.resolution.split("#");
    const registry = /^https:\/\/registry\.(?:yarnpkg\.com|npmjs\.org)\/(.+?)\/-\//.exec(address!);
    for (const installedAs of new Set(entry.descriptors.map((d) => splitAt(d)[0]))) {
      if (entry.resolution === "") return local(installedAs);
      found.push({
        name: registry ? decodeURIComponent(registry[1]!) : installedAs,
        installedAs,
        version: entry.version,
        source: registry ? null : entry.resolution,
        pinned:
          entry.integrity !== "" ||
          /^[0-9a-f]{40}$/.test(fragment) ||
          COMMIT.test(entry.resolution),
        copies: 1,
        dependency: (wanted) => {
          const range = entry.dependencies[wanted];
          if (!range) return [];
          const locked = byDescriptor.get(`${wanted}@${range}`);
          return locked ? [locked.version] : resolvedElsewhere(wanted, found);
        },
      });
    }
  }
  return { ok: true, format: "1", packages: found };
}

function readYarn(content: string): ReadThemeLockfile {
  if (/^# yarn lockfile v1\s*$/m.test(content)) return readYarnClassic(content);
  const { __metadata: metadata, ...rest } = yaml(content);
  const format = text(map(metadata).version);
  if (!format) {
    return { ok: false, reason: "unreadable", detail: "it states no version" };
  }
  const entries = Object.entries(rest).map(([key, value]) => ({
    descriptors: key.split(/,\s*/),
    entry: map(value),
  }));
  const byDescriptor = new Map(
    entries.flatMap(({ descriptors, entry }) =>
      descriptors.map((descriptor) => [descriptor, entry] as const),
    ),
  );
  const found: LockedThemePackage[] = [];
  for (const { descriptors, entry } of entries) {
    const [name, reference] = splitAt(text(entry.resolution));
    if (reference === "workspace:.") continue;
    if (reference.startsWith("workspace:")) {
      return { ok: false, reason: "workspaces", detail: name };
    }
    if (LOCAL.test(reference)) return local(name);
    // A patched package is the one it patches, from where that one is.
    const patched = /^patch:(.+?)#/.exec(reference);
    const origin = patched ? splitAt(decodeURIComponent(patched[1]!))[1] : reference;
    const archive = /::.*?__archiveUrl=([^&]+)/.exec(origin);
    const source = archive
      ? decodeURIComponent(archive[1]!)
      : /^npm:/.test(origin)
        ? null
        : origin;
    for (const installedAs of new Set([name, ...descriptors.map((d) => splitAt(d)[0])])) {
      found.push({
        name,
        installedAs,
        version: text(entry.version),
        source,
        // Yarn leaves the digest out of a package for another platform.
        pinned: source === null || text(entry.checksum) !== "" || COMMIT.test(source),
        copies: 1,
        dependency: (wanted) => {
          const range = text(map(entry.dependencies)[wanted]);
          if (!range) return [];
          const locked = byDescriptor.get(`${wanted}@${range}`);
          return locked
            ? [text(locked.version)]
            : resolvedElsewhere(wanted, found);
        },
      });
    }
  }
  return { ok: true, format, packages: found };
}

function readBun(content: string): ReadThemeLockfile {
  const lock = map(parseJsonc(content));
  const others = Object.keys(map(lock.workspaces)).filter((path) => path !== "");
  if (others.length > 0) {
    return { ok: false, reason: "workspaces", detail: others.join(", ") };
  }
  const packages = map(lock.packages);
  const identity = (place: string) => {
    const entry = packages[place];
    return Array.isArray(entry) ? splitAt(text(entry[0])) : null;
  };
  const found: LockedThemePackage[] = [];
  for (const [place, value] of Object.entries(packages)) {
    const id = identity(place);
    if (!id || !Array.isArray(value)) {
      return { ok: false, reason: "unreadable", detail: `"${place}"` };
    }
    const [name, rest] = id;
    if (LOCAL.test(rest)) return local(name);
    const fromRegistry = /^\d/.test(rest);
    found.push({
      name,
      // `astro/vite` is Vite inside Astro; `a/@s/b` is `@s/b` inside `a`.
      installedAs: /(?:^|\/)((?:@[^/]+\/)?[^/]+)$/.exec(place)![1]!,
      bunRoot: place === name,
      version: rest,
      source: fromRegistry ? text(value[1]) || null : rest,
      pinned:
        /^sha\d+-/.test(text(value.at(-1))) || /#[0-9a-f]{7,40}$/.test(rest),
      copies: 1,
      dependency: (wanted) => {
        // Its own copy, else the one above it, up to the top.
        const above = place.split(/\/(?=@|[^/]+(?:\/|$))/);
        for (let depth = above.length; depth >= 0; depth -= 1) {
          const found = identity([...above.slice(0, depth), wanted].join("/"));
          if (found) return [found[1]];
        }
        return [];
      },
    });
  }
  return { ok: true, format: String(lock.lockfileVersion ?? ""), packages: found };
}

const READERS: Readonly<
  Record<ThemeLockfileManager, (content: string) => ReadThemeLockfile>
> = { pnpm: readPnpm, yarn: readYarn, bun: readBun };

export function readThemeLockfile(
  manager: ThemeLockfileManager,
  content: string,
): ReadThemeLockfile {
  try {
    return READERS[manager](content);
  } catch (error) {
    return {
      ok: false,
      reason: "unreadable",
      detail: error instanceof Error ? error.message.split("\n")[0]! : "",
    };
  }
}

/**
 * What the lockfile gives the project itself for each package it declares.
 * A package whose entry cannot be told from another's is left out.
 */
export function readDirectVersions(
  manager: ThemeLockfileManager,
  content: string,
  manifest: Readonly<Record<string, unknown>>,
): ReadonlyMap<string, string> {
  const groups = ["dependencies", "devDependencies", "optionalDependencies"];
  const found = new Map<string, string>();
  if (manager === "pnpm") {
    const lock = map(loadAll(content, undefined, { schema: FAILSAFE_SCHEMA }).at(-1));
    const root = map(map(lock.importers)["."] ?? lock);
    for (const group of groups) {
      for (const [name, value] of Object.entries(map(root[group]))) {
        const version = text(map(value).version).split("(")[0]!;
        if (version) found.set(name, version);
      }
    }
    return found;
  }
  if (manager === "bun") {
    const packages = map(map(parseJsonc(content)).packages);
    for (const group of groups) {
      for (const name of Object.keys(map(manifest[group]))) {
        const entry = packages[name];
        const id = Array.isArray(entry) ? text(entry[0]) : "";
        if (id) found.set(name, splitAt(id)[1]);
      }
    }
    return found;
  }
  if (/^# yarn lockfile v1\s*$/m.test(content)) return found;
  const versions = new Map(
    Object.entries(yaml(content)).flatMap(([key, value]) =>
      key.split(/,\s*/).map((id) => [id, text(map(value).version)] as const),
    ),
  );
  for (const group of groups) {
    for (const [name, spec] of Object.entries(map(manifest[group]))) {
      const version =
        versions.get(`${name}@npm:${text(spec)}`) ??
        versions.get(`${name}@${text(spec)}`);
      if (version) found.set(name, version);
    }
  }
  return found;
}
