/**
 * The container's side of a file transfer (container-file-transfer.ts): a
 * script that reads the listed files from the Worker and checks each one.
 *
 * A file is written where the plan says, always in a directory the start owns
 * alone, so a failed run leaves nothing another start reads. An archive goes
 * to `tar` as it arrives, each part checked before `tar` sees a byte of it;
 * the caller publishes the unpacked directory only after exit code 0.
 */

import {
  CONTAINER_TRANSFER_GROUP,
  CONTAINER_TRANSFER_ORIGIN,
  type ContainerTransferFile,
} from "@/lib/storefront/service/container-file-transfer";
import type { SandboxFileWriter } from "./sandbox-file-writer";

export type SandboxFilePullPlan = Readonly<{
  origin: string;
  token: string;
  /**
   * Set where the files were read earlier: this directory holds each under
   * its digest, and they are copied from it, not asked for.
   */
  from?: string;
  /**
   * Files the container was started with, each under its digest, checked when
   * they were put there and out of reach of any code since. One that is there
   * is moved into place; the others are asked for.
   */
  kept?: string;
  files?: readonly Readonly<{
    index: number;
    path: string;
    sizeBytes: number;
    sha256: string;
  }>[];
  archive?: Readonly<{
    /** Made by the script, and unpacked into. */
    directory: string;
    /** The same archive, unpacked in the container already: moved instead. */
    kept?: string;
    compression: "gzip" | "zstd";
    /** Of the whole archive, where one is recorded beside its parts'. */
    sha256?: string;
    parts: readonly Readonly<{ index: number; sizeBytes: number; sha256: string }>[];
  }>;
}>;

/**
 * Run as `node <script> <plan.json>`. Both files are removed before the first
 * read: the plan holds the token.
 */
export const SANDBOX_FILE_PULL_SCRIPT = String.raw`"use strict";
const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { spawn } = require("node:child_process");
const { once } = require("node:events");
const { Transform } = require("node:stream");
const zlib = require("node:zlib");
const { pipeline } = require("node:stream/promises");
const plan = JSON.parse(fs.readFileSync(process.argv[2], "utf8"));
fs.rmSync(process.argv[2]);
fs.rmSync(process.argv[1]);
// A read waits on a round trip (the transfer's check, then the store), about
// 0.2 s each on Cloudflare: hundreds of small files need many at once. A file
// is streamed to disk; an archive's parts are held, 10 of 3 MiB at most.
const READS = plan.from ? 8 : 24;
const PARTS_AHEAD = 10;
const agent = new http.Agent({ keepAlive: true, maxSockets: READS });
const read = (named) => new Promise((resolve, reject) => {
  const request = http.get(plan.origin + "/" + named, {
    agent, timeout: 60000, headers: { "x-morph-transfer": plan.token },
  }, (response) => {
    if (response.statusCode === 200) return resolve(response);
    response.resume();
    reject(new Error("MORPH_PULL_STATUS_" + response.statusCode));
  });
  request.on("timeout", () => request.destroy(new Error("MORPH_PULL_TIMEOUT")));
  request.on("error", reject);
});
const open = (file) => plan.from
  ? fs.createReadStream(path.join(plan.from, file.sha256))
  : read(file.index);
const checked = (expected) => {
  const hash = crypto.createHash("sha256");
  let size = 0;
  return new Transform({
    transform(chunk, _encoding, done) {
      size += chunk.length;
      if (size > expected.sizeBytes) return done(new Error("MORPH_PULL_SIZE"));
      hash.update(chunk);
      done(null, chunk);
    },
    flush(done) {
      done(size === expected.sizeBytes && hash.digest("hex") === expected.sha256
        ? null : new Error("MORPH_PULL_DIGEST"));
    },
  });
};
// Files listed one after another that together fit in one request.
const takeGroup = (files, from) => {
  const group = [files[from]];
  let bytes = files[from].sizeBytes;
  while (!plan.from && group.length < ${CONTAINER_TRANSFER_GROUP.files}) {
    const file = files[from + group.length];
    if (!file || file.index !== group[0].index + group.length) break;
    bytes += file.sizeBytes;
    if (bytes > ${CONTAINER_TRANSFER_GROUP.bytes}) break;
    group.push(file);
  }
  return group;
};
const pullGroup = async (group) => {
  const chunks = [];
  const response = await read(group[0].index + "-" + group[group.length - 1].index);
  for await (const chunk of response) chunks.push(chunk);
  const bytes = Buffer.concat(chunks);
  if (bytes.length !== group.reduce((sum, file) => sum + file.sizeBytes, 0)) {
    throw new Error("MORPH_PULL_SIZE");
  }
  let offset = 0;
  for (const file of group) {
    const own = bytes.subarray(offset, offset += file.sizeBytes);
    if (crypto.createHash("sha256").update(own).digest("hex") !== file.sha256) {
      throw new Error("MORPH_PULL_DIGEST");
    }
    await fs.promises.writeFile(file.path, own);
  }
};
const said = {};
// Not read again: what the container was started with is loaded as it is read.
const moveKept = (files) => {
  const startedAt = Date.now();
  const moved = new Map();
  const missing = files.filter((file) => {
    try {
      const first = moved.get(file.sha256);
      if (first) {
        fs.copyFileSync(first, file.path);
        return false;
      }
      const kept = path.join(plan.kept, file.sha256);
      const found = fs.lstatSync(kept);
      if (!found.isFile() || found.size !== file.sizeBytes) return true;
      fs.renameSync(kept, file.path);
      moved.set(file.sha256, file.path);
      return false;
    } catch {
      return true;
    }
  });
  said.keptFiles = files.length - missing.length;
  said.keptMs = Date.now() - startedAt;
  return missing;
};
const pullFiles = async (listed) => {
  for (const directory of new Set(listed.map((file) => path.dirname(file.path)))) {
    fs.mkdirSync(directory, { recursive: true });
  }
  const files = plan.kept ? moveKept(listed) : listed;
  let next = 0;
  await Promise.all(Array.from({ length: READS }, async () => {
    while (next < files.length) {
      const group = takeGroup(files, next);
      next += group.length;
      if (group.length > 1) {
        await pullGroup(group);
        continue;
      }
      const file = group[0];
      await pipeline(await open(file), checked(file), fs.createWriteStream(file.path));
    }
  }));
};
const pullArchive = async (archive) => {
  if (archive.kept && fs.existsSync(archive.kept)) {
    try {
      fs.mkdirSync(path.dirname(archive.directory), { recursive: true });
      try {
        fs.renameSync(archive.kept, archive.directory);
      } catch {
        // An overlay refuses to move a directory of a lower layer.
        fs.cpSync(archive.kept, archive.directory, { recursive: true, preserveTimestamps: true });
      }
      said.keptArchive = 1;
      return;
    } catch {
      fs.rmSync(archive.directory, { recursive: true, force: true });
    }
  }
  fs.mkdirSync(archive.directory, { recursive: true });
  const zstd = archive.compression === "zstd";
  const tar = spawn("tar", [zstd ? "-xf" : "-xzf", "-", "-C", archive.directory], { stdio: ["pipe", "ignore", "pipe"] });
  let failure = null;
  tar.on("error", (error) => { failure = error; });
  tar.stdin.on("error", () => {});
  // The image's tar has no zstd of its own; Node does, several times faster
  // to unpack than gzip.
  const input = zstd ? zlib.createZstdDecompress() : tar.stdin;
  if (zstd) {
    input.on("error", (error) => { failure = error; tar.stdin.destroy(); });
    input.pipe(tar.stdin);
  }
  const closed = once(tar, "close");
  const whole = crypto.createHash("sha256");
  const load = async (part) => {
    const chunks = [];
    await pipeline(await read(part.index), checked(part), async (source) => {
      for await (const chunk of source) chunks.push(chunk);
    });
    return Buffer.concat(chunks);
  };
  const ahead = [];
  let next = 0;
  let readWaitMs = 0;
  let unpackWaitMs = 0;
  try {
    while (next < archive.parts.length || ahead.length > 0) {
      while (ahead.length < PARTS_AHEAD && next < archive.parts.length) {
        const loading = load(archive.parts[next++]);
        loading.catch(() => {});
        ahead.push(loading);
      }
      const asked = Date.now();
      const bytes = await ahead.shift();
      const held = Date.now();
      readWaitMs += held - asked;
      whole.update(bytes);
      if (tar.exitCode || tar.signalCode || failure) break;
      // A tar may be done at the archive's end marker, before its last bytes:
      // those are still read and checked, with nobody left to take them.
      // One that has closed its input is waited for: its exit code decides.
      if (tar.exitCode === null && !input.write(bytes)) {
        await Promise.race([once(input, "drain").catch(() => closed), closed]);
      }
      unpackWaitMs += Date.now() - held;
    }
  } catch (error) {
    // A part was not read or is not the recorded one. Whoever asked may clear
    // the directory next, so the tar that writes there is gone first.
    tar.kill("SIGKILL");
    await closed.catch(() => {});
    throw error;
  }
  const last = Date.now();
  input.end();
  const [code] = await closed;
  unpackWaitMs += Date.now() - last;
  if (failure || code !== 0) throw new Error("MORPH_PULL_TAR_" + code);
  if (archive.sha256 && whole.digest("hex") !== archive.sha256) throw new Error("MORPH_PULL_ARCHIVE_DIGEST");
  Object.assign(said, { readWaitMs, unpackWaitMs });
};
(async () => {
  if (plan.files) await pullFiles(plan.files);
  if (plan.archive) await pullArchive(plan.archive);
  if (Object.keys(said).length > 0) process.stdout.write(JSON.stringify(said));
})().then(() => process.exit(0), (error) => {
  process.stderr.write(String((error && error.message) || error) + "\n");
  process.exit(1);
});
`;

export type SandboxPullSession = SandboxFileWriter & {
  exec(
    command: string,
  ): Promise<{
    success?: boolean;
    exitCode?: number;
    stdout?: string;
    stderr?: string;
  }>;
  /** The container classes'; a session without it never pulls. */
  openFileTransfer?(
    files: readonly ContainerTransferFile[],
  ): Promise<string | null>;
};

type StoredFile = Readonly<{ key: string; sizeBytes: number; sha256: string }>;

export type SandboxPullRequest = Readonly<{
  files?: readonly (StoredFile & Readonly<{ path: string }>)[];
  /**
   * Where the container may hold some of them from its start on
   * (`SandboxFilePullPlan`). Only ever used here, where a transfer opened:
   * none does once Theme code may have run and changed what is there.
   */
  kept?: string;
  archive?: Readonly<{
    directory: string;
    kept?: string;
    compression: "gzip" | "zstd";
    sha256?: string;
    parts: readonly StoredFile[];
  }>;
}>;

/**
 * Has the container read these stored objects itself. True when every one is
 * in place with its digest checked. False when it could not, and the caller
 * writes them as it does anywhere else; what a failed run left is in the
 * caller's own directory. A container that failed is the caller's to see.
 */
export async function pullSandboxFiles(
  session: SandboxPullSession,
  request: SandboxPullRequest,
): Promise<boolean> {
  if (typeof session.openFileTransfer !== "function") return false;
  // By size, so small ones follow each other and are read in groups.
  const files = [...(request.files ?? [])].sort(
    (a, b) => a.sizeBytes - b.sizeBytes,
  );
  const parts = request.archive?.parts ?? [];
  const listed = [...files, ...parts];
  const startedAt = Date.now();
  const token = await session
    .openFileTransfer(
      listed.map(({ key, sizeBytes }) => ({ key, sizeBytes })),
    )
    .catch(() => null);
  if (!token) return false;
  const plan: SandboxFilePullPlan = {
    origin: CONTAINER_TRANSFER_ORIGIN,
    token,
    ...(request.kept ? { kept: request.kept } : {}),
    ...(request.files
      ? {
          files: files.map(({ path, sizeBytes, sha256 }, index) => ({
            index,
            path,
            sizeBytes,
            sha256,
          })),
        }
      : {}),
    ...(request.archive
      ? {
          archive: {
            directory: request.archive.directory,
            ...(request.archive.kept ? { kept: request.archive.kept } : {}),
            compression: request.archive.compression,
            sha256: request.archive.sha256,
            parts: parts.map(({ sizeBytes, sha256 }, index) => ({
              index: files.length + index,
              sizeBytes,
              sha256,
            })),
          },
        }
      : {}),
  };
  return runPlan(session, plan, listed, startedAt);
}

/**
 * Copies files the container read earlier (`from`, each under its digest) to
 * where they are used, each checked again: code ran since. False when it
 * could not, and the caller writes them.
 */
export async function placeSandboxFiles(
  session: SandboxPullSession,
  from: string,
  files: readonly Readonly<{ path: string; sizeBytes: number; sha256: string }>[],
): Promise<boolean> {
  const plan: SandboxFilePullPlan = {
    origin: "",
    token: "",
    from,
    files: files.map((file) => ({ index: 0, ...file })),
  };
  return runPlan(session, plan, files, Date.now());
}

/** What the time went to, and what was there already. Numbers only. */
function pullDetails(stdout = ""): Record<string, number> {
  try {
    const said = JSON.parse(stdout) as Record<string, unknown>;
    return Object.fromEntries(
      [
        "readWaitMs",
        "unpackWaitMs",
        "keptFiles",
        "keptMs",
        "keptArchive",
      ].flatMap((name) =>
        typeof said[name] === "number" ? [[name, said[name]]] : [],
      ),
    );
  } catch {
    return {};
  }
}

async function runPlan(
  session: SandboxPullSession,
  plan: SandboxFilePullPlan,
  listed: readonly Readonly<{ sizeBytes: number }>[],
  startedAt: number,
): Promise<boolean> {
  const base = `/tmp/morph-pull-${crypto.randomUUID()}`;
  await session.writeFile(`${base}.cjs`, SANDBOX_FILE_PULL_SCRIPT);
  await session.writeFile(`${base}.json`, JSON.stringify(plan));
  const ran = await session.exec(`node ${base}.cjs ${base}.json`);
  const ok = ran.success ?? ran.exitCode === 0;
  console.info(
    JSON.stringify({
      scope: "storefront.theme.container.pull",
      action: plan.from ? "place" : "read",
      ok,
      files: plan.files?.length ?? 0,
      archiveParts: plan.archive?.parts.length ?? 0,
      bytes: listed.reduce((sum, file) => sum + file.sizeBytes, 0),
      ms: Date.now() - startedAt,
      ...pullDetails(ran.stdout),
      ...(ok ? {} : { reason: (ran.stderr ?? "").trim().slice(-300) }),
    }),
  );
  return ok;
}

export type WorkspaceBinaryReuseFile = Readonly<{
  from: string;
  path: string;
  sizeBytes: number;
  sha256: string;
}>;

/**
 * Container-side reuse of binary files already on `/workspace` during a warm
 * start when file transfers are sealed. Every reused file must be a regular
 * non-symlink file matching D1's trusted `sizeBytes` and SHA-256 digest.
 */
export const SANDBOX_BINARY_REUSE_SCRIPT = String.raw`"use strict";
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { Transform } = require("node:stream");
const { pipeline } = require("node:stream/promises");
const files = JSON.parse(fs.readFileSync(process.argv[2], "utf8"));
fs.rmSync(process.argv[2]);
fs.rmSync(process.argv[1]);
const CONCURRENCY = 8;
const reused = [];
const verifyAndCopy = async (file) => {
  try {
    const stat = fs.lstatSync(file.from);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size !== file.sizeBytes) {
      return;
    }
    fs.mkdirSync(path.dirname(file.path), { recursive: true });
    const hash = crypto.createHash("sha256");
    let size = 0;
    const check = new Transform({
      transform(chunk, _encoding, done) {
        size += chunk.length;
        if (size > file.sizeBytes) return done(new Error("SIZE"));
        hash.update(chunk);
        done(null, chunk);
      },
      flush(done) {
        done(size === file.sizeBytes && hash.digest("hex") === file.sha256
          ? null : new Error("DIGEST"));
      },
    });
    await pipeline(
      fs.createReadStream(file.from),
      check,
      fs.createWriteStream(file.path),
    );
    reused.push(file.path);
  } catch {
    try { fs.rmSync(file.path, { force: true }); } catch {}
  }
};
let next = 0;
const worker = async () => {
  while (next < files.length) {
    const file = files[next++];
    await verifyAndCopy(file);
  }
};
Promise.all(Array.from({ length: Math.min(CONCURRENCY, files.length) }, worker))
  .then(() => {
    process.stdout.write(JSON.stringify({ reused }));
  })
  .catch(() => {
    process.stdout.write(JSON.stringify({ reused: [] }));
  });
`;

/**
 * Reuses matching binary files already present on disk in the container into
 * `path` (staging) after verifying each file's size and SHA-256 against D1's
 * trusted manifest. Fails closed: any error returns an empty set so the
 * caller falls back to streaming binaries from R2.
 */
export async function reuseWorkspaceBinaries(
  session: Pick<SandboxPullSession, "writeFile" | "exec">,
  files: readonly WorkspaceBinaryReuseFile[],
): Promise<{ reused: ReadonlySet<string> }> {
  if (files.length === 0) return { reused: new Set() };
  const startedAt = Date.now();
  const base = `/tmp/morph-reuse-${crypto.randomUUID()}`;
  const allowedPaths = new Set(files.map((file) => file.path));
  try {
    await session.writeFile(`${base}.cjs`, SANDBOX_BINARY_REUSE_SCRIPT);
    await session.writeFile(`${base}.json`, JSON.stringify(files));
    const ran = await session.exec(`node ${base}.cjs ${base}.json`);
    const ok = ran.success ?? ran.exitCode === 0;
    const reused = new Set<string>();
    if (ok && ran.stdout) {
      const parsed = JSON.parse(ran.stdout) as { reused?: unknown };
      if (Array.isArray(parsed.reused)) {
        for (const item of parsed.reused) {
          if (typeof item === "string" && allowedPaths.has(item)) {
            reused.add(item);
          }
        }
      }
    }
    console.info(
      JSON.stringify({
        scope: "storefront.theme.container.reuse-binaries",
        ok,
        total: files.length,
        reused: reused.size,
        ms: Date.now() - startedAt,
      }),
    );
    return { reused };
  } catch (error) {
    console.info(
      JSON.stringify({
        scope: "storefront.theme.container.reuse-binaries",
        ok: false,
        total: files.length,
        reused: 0,
        ms: Date.now() - startedAt,
        reason: error instanceof Error ? error.message.slice(0, 200) : "error",
      }),
    );
    return { reused: new Set() };
  }
}
