import { chmodSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

/**
 * The private, verified copy Wrangler deploys from (design 2, round 5/6).
 *
 * Wrangler must read nothing from the checkout: not the config, not the
 * Worker bundle, not the container image inputs. So the snapshot holds every
 * path the built config references, at the same root-relative place:
 *
 * - the build output (`dist/`: the Worker, its assets, the config itself);
 * - the D1 `migrations_dir`;
 * - each container's Dockerfile, and everything its `COPY`/`ADD` instructions
 *   and `RUN --mount=type=bind` mounts take from the build context.
 *
 * The config written into the snapshot is the checked artifact with exactly
 * one change: the paths of container image builds (`image` and
 * `image_build_context`, or `dockerfile` and `build_context` of each entry
 * of `images`), which can be absolute checkout paths, are moved to the same
 * root-relative place in the snapshot. Anything the snapshot cannot hold
 * faithfully — a referenced path outside the checkout, a Dockerfile source
 * with a wildcard, a remote `ADD`, a source outside the build context — is a
 * refusal, not a copy of something else.
 */

export class SnapshotRefusal extends Error {
  override readonly name = "SnapshotRefusal";
}

export type Snapshot = Readonly<{
  dir: string;
  /** `<dir>/dist/server/wrangler.json`. */
  configPath: string;
  /** What was written there: the checked artifact with container paths moved into the snapshot. */
  configText: string;
  /** Every root-relative path copied (files and directories). */
  copied: readonly string[];
}>;

type Json = Record<string, unknown>;

/** `..` or below it; a name that only starts with two dots (`..icons`) is not. */
function leaves(relative: string): boolean {
  return relative === ".." || /^\.\.[\\/]/.test(relative) || path.isAbsolute(relative);
}

function inside(root: string, file: string, what: string): string {
  const rel = path.relative(root, file);
  if (!rel || leaves(rel)) {
    throw new SnapshotRefusal(`${what} (${file}) is not inside the checkout ${root}; the snapshot cannot hold it.`);
  }
  return rel;
}

/** A container `image` that is a Dockerfile path, not a registry reference. */
function isDockerfilePath(image: string): boolean {
  return image.startsWith("/") || image.startsWith("./") || image.startsWith("../") || /dockerfile/i.test(path.basename(image));
}

/** One Dockerfile build the config asks for, and the fields that name its paths. */
type ImageBuild = Readonly<{ holder: Json; label: string; file: "image" | "dockerfile"; context: "image_build_context" | "build_context" }>;

/**
 * Every Dockerfile build of the config's containers: a container's own
 * `image`, or for a container its Durable Object schedules, each named entry
 * of `images`. A registry image has no paths, so it is not listed.
 */
function imageBuilds(config: Json): ImageBuild[] {
  const builds: ImageBuild[] = [];
  for (const [index, container] of ((config.containers as Json[] | undefined) ?? []).entries()) {
    if (typeof container.image === "string" && isDockerfilePath(container.image)) {
      builds.push({ holder: container, label: `containers[${index}].image`, file: "image", context: "image_build_context" });
    }
    for (const [name, image] of Object.entries((container.images as Record<string, Json> | undefined) ?? {})) {
      if (typeof image.dockerfile !== "string") continue;
      builds.push({ holder: image, label: `containers[${index}].images.${name}.dockerfile`, file: "dockerfile", context: "build_context" });
    }
  }
  return builds;
}

/** Where a build's Dockerfile and context are; the context defaults to the Dockerfile's directory, as Wrangler's does. */
function buildPaths({ holder, file, context }: ImageBuild, configDir: string): { dockerfile: string; context: string } {
  const dockerfile = path.resolve(configDir, holder[file] as string);
  const named = holder[context];
  return { dockerfile, context: typeof named === "string" ? path.resolve(configDir, named) : path.dirname(dockerfile) };
}

/** Points every image build at the same root-relative place in `dir`; false when there is none. */
function moveImageBuilds(config: Json, root: string, configDir: string, dir: string): boolean {
  const builds = imageBuilds(config);
  for (const build of builds) {
    const from = buildPaths(build, configDir);
    build.holder[build.file] = path.join(dir, path.relative(root, from.dockerfile));
    build.holder[build.context] = path.join(dir, path.relative(root, from.context));
  }
  return builds.length > 0;
}

/** A context path as the snapshot can hold it, or a refusal. */
function contextSource(source: string, line: string): string {
  if (/[*?[\]]/.test(source)) throw new SnapshotRefusal(`Dockerfile: "${line}" uses a wildcard source; list the files.`);
  const normalized = path.posix.normalize(source);
  if (leaves(normalized) || path.posix.isAbsolute(normalized)) {
    throw new SnapshotRefusal(`Dockerfile: "${line}" copies from outside the build context.`);
  }
  return normalized;
}

/**
 * The context path one `RUN --mount=` reads, or null for a mount that does not
 * read the context (cache, tmpfs, secret, ssh, or a bind `from` another
 * stage). `type` defaults to bind, as in BuildKit.
 */
function bindMountSource(mount: string, line: string): string | null {
  const unreadable = () => new SnapshotRefusal(`Dockerfile: cannot parse the mount in "${line}".`);
  if (/["']/.test(mount)) throw unreadable();
  const options = new Map(
    mount.split(",").map((option): [string, string] => {
      const equals = option.indexOf("=");
      return equals < 0 ? [option.toLowerCase(), ""] : [option.slice(0, equals).toLowerCase(), option.slice(equals + 1)];
    }),
  );
  // A variable matters only where it decides what is read from the context.
  const type = options.get("type") ?? "bind";
  if (type.includes("$") || [...options.keys()].some((key) => key.includes("$"))) throw unreadable();
  if (type !== "bind" || options.get("from")) return null;
  const source = options.get("source") ?? options.get("src");
  if (source?.includes("$")) throw unreadable();
  if (!source || path.posix.normalize(source).replace(/\/$/, "") === ".") {
    throw new SnapshotRefusal(`Dockerfile: "${line}" mounts the whole build context; name what it reads.`);
  }
  return contextSource(source, line);
}

/**
 * The Dockerfile's instructions, one per entry, as the builder joins them:
 * a comment line is removed first, also between continued lines, and an empty
 * line does not end a continuation.
 */
function dockerfileInstructions(dockerfile: string): string[] {
  if (/^#\s*escape\s*=\s*[^\\\s]/im.test(dockerfile)) {
    throw new SnapshotRefusal("Dockerfile: an escape directive other than a backslash is not read.");
  }
  const instructions: string[] = [];
  let open: string | null = null;
  for (const line of dockerfile.split(/\r?\n/)) {
    if (/^\s*#/.test(line) || (open !== null && !line.trim())) continue;
    const continued = /\\[ \t]*$/.test(line);
    const text: string = `${open ?? ""}${continued ? line.replace(/\\[ \t]*$/, " ") : line}`;
    if (continued) {
      open = text;
    } else {
      instructions.push(text);
      open = null;
    }
  }
  if (open !== null) instructions.push(open);
  return instructions;
}

/**
 * The context paths a Dockerfile copies in or bind-mounts. Only plain sources
 * are accepted:
 * `COPY --from=` reads another stage or image (not the context) and is
 * skipped; a wildcard, a remote URL or a path leaving the context is refused.
 */
export function dockerfileSources(dockerfile: string): string[] {
  const sources: string[] = [];
  for (const raw of dockerfileInstructions(dockerfile)) {
    const line = raw.trim();
    const run = /^RUN\s+(.*)$/i.exec(line);
    if (run) {
      // Flags come before the command; a later `--mount=` belongs to the command.
      for (const word of run[1]!.split(/\s+/)) {
        if (!word.startsWith("--")) break;
        if (!word.toLowerCase().startsWith("--mount=")) continue;
        const source = bindMountSource(word.slice("--mount=".length), line);
        if (source !== null) sources.push(source);
      }
      continue;
    }
    const match = /^(COPY|ADD)\s+(.*)$/i.exec(line);
    if (!match) continue;
    const instruction = match[1]!.toUpperCase();
    let rest = match[2]!.trim();
    let args: string[];
    const flags: string[] = [];
    while (rest.startsWith("--")) {
      const space = rest.search(/\s/);
      flags.push(space < 0 ? rest : rest.slice(0, space));
      rest = space < 0 ? "" : rest.slice(space).trim();
    }
    if (flags.some((flag) => flag.startsWith("--from="))) continue;
    if (rest.startsWith("[")) {
      try {
        args = JSON.parse(rest) as string[];
      } catch {
        throw new SnapshotRefusal(`Dockerfile: cannot parse "${line}".`);
      }
    } else {
      args = rest.split(/\s+/).filter(Boolean);
    }
    if (args.length < 2) throw new SnapshotRefusal(`Dockerfile: "${line}" has no source.`);
    for (const source of args.slice(0, -1)) {
      if (instruction === "ADD" && /^[a-z]+:\/\//i.test(source)) {
        throw new SnapshotRefusal(`Dockerfile: "${line}" adds a remote URL; the snapshot cannot verify it.`);
      }
      sources.push(contextSource(source, line));
    }
  }
  return sources;
}

export function createSnapshot(input: {
  root: string;
  /** `<root>/dist/server/wrangler.json`. */
  artifactPath: string;
  /** The artifact text the guard checked. */
  artifactText: string;
  /** Where to create the private directory (default: the OS temp dir). */
  parent?: string;
}): Snapshot {
  const root = path.resolve(input.root);
  const artifactDir = path.dirname(input.artifactPath);
  const artifactRel = inside(root, input.artifactPath, "The artifact");
  const config = JSON.parse(input.artifactText) as Json;
  const copies = new Set<string>(["dist"]);
  if (!artifactRel.startsWith(`dist${path.sep}`)) throw new SnapshotRefusal(`The artifact is not under dist/.`);

  // Paths the config resolves relative to its own directory must stay in dist/.
  const main = typeof config.main === "string" ? config.main : null;
  if (main) inside(path.join(root, "dist"), path.resolve(artifactDir, main), "main");
  const assets = config.assets as Json | undefined;
  if (assets && typeof assets.directory === "string") {
    inside(path.join(root, "dist"), path.resolve(artifactDir, assets.directory), "assets.directory");
  }

  for (const database of (config.d1_databases as Json[] | undefined) ?? []) {
    if (typeof database.migrations_dir === "string") {
      copies.add(inside(root, path.resolve(artifactDir, database.migrations_dir), "migrations_dir"));
    }
  }

  for (const build of imageBuilds(config)) {
    const { dockerfile, context } = buildPaths(build, artifactDir);
    const dockerfileRel = inside(root, dockerfile, build.label);
    const contextRel = path.relative(root, context);
    if (leaves(contextRel)) {
      throw new SnapshotRefusal(`${build.label}: its ${build.context} (${context}) is not inside the checkout.`);
    }
    if (!existsSync(dockerfile)) throw new SnapshotRefusal(`${build.label}: ${dockerfile} does not exist.`);
    copies.add(dockerfileRel);
    for (const source of dockerfileSources(readFileSync(dockerfile, "utf8"))) {
      const file = path.join(context, source);
      const rel = inside(root, file, `a COPY source of ${dockerfileRel}`);
      if (!existsSync(file)) throw new SnapshotRefusal(`${dockerfileRel} copies ${source}, which does not exist.`);
      copies.add(rel);
    }
  }

  const realRoot = realpathSync(root);
  const dir = mkdtempSync(path.join(input.parent ?? tmpdir(), "morph-core-deploy-"));
  chmodSync(dir, 0o700);
  // Longest paths last never matters for cpSync; sorted so the copy is deterministic.
  for (const rel of [...copies].sort()) {
    const from = path.join(root, rel);
    const to = path.join(dir, rel);
    mkdirSync(path.dirname(to), { recursive: true });
    if (existsSync(to) && statSync(to).isDirectory() && statSync(from).isDirectory()) continue;
    cpSync(from, to, {
      recursive: true,
      dereference: true,
      force: false,
      errorOnExist: false,
      // A link is copied as what it points at, which must be the checkout's.
      filter: (file) => {
        if (lstatSync(file).isSymbolicLink()) inside(realRoot, realpathSync(file), `The link ${path.relative(root, file)}`);
        return true;
      },
    });
  }

  const configText = moveImageBuilds(config, root, artifactDir, dir) ? JSON.stringify(config) : input.artifactText;
  const configPath = path.join(dir, artifactRel);
  writeFileSync(configPath, configText);
  return { dir, configPath, configText, copied: [...copies].sort() };
}

/**
 * The checked artifact as the snapshot must hold it: identical, except that
 * container paths point into `dir`. The runner compares the snapshot's config
 * with this, byte for byte.
 */
export function expectedSnapshotConfig(artifactText: string, root: string, artifactPath: string, dir: string): string {
  const config = JSON.parse(artifactText) as Json;
  return moveImageBuilds(config, root, path.dirname(artifactPath), dir) ? JSON.stringify(config) : artifactText;
}

/** Every path Wrangler's normalized config resolves must be inside the snapshot. */
export function pathsOutsideSnapshot(normalized: unknown, dir: string, configPath: string): string[] {
  const config = (normalized ?? {}) as Json;
  const configDir = path.dirname(configPath);
  const out: string[] = [];
  const check = (label: string, value: unknown) => {
    if (typeof value !== "string" || value === "") return;
    const resolved = path.resolve(configDir, value);
    const rel = path.relative(dir, resolved);
    if (rel.startsWith("..") || path.isAbsolute(rel)) out.push(`${label} resolves to ${resolved}, outside the snapshot ${dir}`);
  };
  check("main", config.main);
  check("assets.directory", (config.assets as Json | undefined)?.directory);
  for (const [index, database] of ((config.d1_databases as Json[] | undefined) ?? []).entries()) {
    check(`d1_databases[${index}].migrations_dir`, database.migrations_dir);
  }
  for (const { holder, label, file, context } of imageBuilds(config)) {
    check(label, holder[file]);
    check(`${label.slice(0, -file.length)}${context}`, holder[context]);
  }
  return out;
}
