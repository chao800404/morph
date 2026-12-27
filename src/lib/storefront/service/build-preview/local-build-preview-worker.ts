import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Readable } from "node:stream";
import { unstable_startWorker } from "wrangler";
import type {
  BuildPreviewArtifact,
  BuildPreviewArtifactFile,
} from "./build-preview-artifact";
import { isHopHeader } from "./build-preview-wire";
import {
  BUILD_PREVIEW_D1_MIGRATIONS_ENV,
  buildPreviewD1MigrationsArgs,
} from "../../site-bindings/site-binding-preview";

/**
 * Runs one build's Worker for Build Preview, on this machine.
 *
 * The local counterpart of the isolated preview container: one instance per
 * build, never the Live Preview's process, started from the files
 * `readBuildPreviewArtifact` verified and laid out the way the release deployer
 * lays them out (`server/` with the plan's Worker config, `client/` with the
 * assets and the platform `_headers`). Node only — workerd cannot spawn it —
 * so it belongs to a local helper process, never to the deployed Worker.
 *
 * What the Worker gets:
 * - no environment of the process that starts it and no Morph credential: the
 *   Worker's env is only what the plan's config declares, which is no binding
 *   and no variable;
 * - no network, except `allowedOrigins` (the Core origin that answers its
 *   frozen content); everything else is answered with 403
 *   `PREVIEW_EGRESS_DENIED` by the runtime's outbound service;
 * - a lifetime: it stops itself after `idleMs` without `touch()`;
 * - for each binding the site declares, a local stand-in only (no Cloudflare
 *   resource, no account, no secret), with the site's D1 migrations applied
 *   to the empty local database by Wrangler's own
 *   `d1 migrations apply --local` before the Worker starts.
 */

export const BUILD_PREVIEW_EGRESS_DENIED = "PREVIEW_EGRESS_DENIED";
const DEFAULT_IDLE_MS = 10 * 60_000;

export type LocalBuildPreviewWorker = Readonly<{
  buildId: string;
  /** `http://127.0.0.1:<port>`; the Worker answers at the root. */
  origin: string;
  /** Keeps the instance alive for another idle period. */
  touch(): void;
  dispose(): Promise<void>;
  /** Resolves once the instance has stopped, for whatever reason. */
  stopped: Promise<void>;
}>;

type OutboundRequest = {
  url: string;
  method: string;
  headers: Iterable<[string, string]>;
  body: ReadableStream<Uint8Array> | null;
};
type OutboundService = (
  request: OutboundRequest,
) => Response | Promise<Response>;

/**
 * An origin the Worker may reach. With `upstream`, the connection goes there
 * instead, keeping the origin's `Host`: a preview host such as
 * `bp-<token>.preview.localhost` names Core but does not resolve from Node.
 */
export type BuildPreviewAllowedOrigin =
  string | Readonly<{ origin: string; upstream: string }>;

/**
 * Forwards an allowed request. The runtime hands over its own Request class,
 * which this process's `fetch` does not accept, so it is rebuilt from its parts.
 */
function forward(request: OutboundRequest): Promise<Response> {
  const hasBody = request.method !== "GET" && request.method !== "HEAD";
  return fetch(request.url, {
    method: request.method,
    headers: [...request.headers],
    redirect: "manual",
    ...(hasBody && request.body ? { body: request.body, duplex: "half" } : {}),
  } as RequestInit);
}

/**
 * Forwards to `upstream` with the original `Host`. Over `node:http`, because
 * `fetch` does not let a caller set `Host`.
 */
async function forwardVia(
  request: OutboundRequest,
  upstream: URL,
): Promise<Response> {
  const target = new URL(request.url);
  const headers: Record<string, string> = {};
  for (const [name, value] of request.headers) {
    if (!isHopHeader(name)) headers[name] = value;
  }
  headers.host = target.host;
  const hasBody = request.method !== "GET" && request.method !== "HEAD";
  const body =
    hasBody && request.body
      ? Buffer.from(await new Response(request.body).arrayBuffer())
      : null;
  return new Promise<Response>((resolve, reject) => {
    const outgoing = httpRequest(
      {
        host: upstream.hostname,
        port: upstream.port || 80,
        method: request.method,
        path: `${target.pathname}${target.search}`,
        headers,
      },
      (incoming) => {
        const responseHeaders = new Headers();
        for (let i = 0; i < incoming.rawHeaders.length; i += 2) {
          const name = incoming.rawHeaders[i] as string;
          // `node:http` hands the body over undecoded, so its encoding and
          // length still describe it; only the framing is this hop's.
          const lower = name.toLowerCase();
          if (
            isHopHeader(lower) &&
            lower !== "content-encoding" &&
            lower !== "content-length"
          ) {
            continue;
          }
          responseHeaders.append(name, incoming.rawHeaders[i + 1] as string);
        }
        const status = incoming.statusCode ?? 502;
        const nullBody = status === 204 || status === 304;
        resolve(
          new Response(
            nullBody
              ? null
              : (Readable.toWeb(incoming) as ReadableStream<Uint8Array>),
            { status, headers: responseHeaders },
          ),
        );
      },
    );
    outgoing.on("error", reject);
    outgoing.end(body ?? undefined);
  });
}

export function buildPreviewOutboundService(
  allowedOrigins: readonly BuildPreviewAllowedOrigin[],
): OutboundService {
  const allowed = new Map<string, URL | null>(
    allowedOrigins.map((entry) =>
      typeof entry === "string"
        ? [new URL(entry).origin, null]
        : [new URL(entry.origin).origin, new URL(entry.upstream)],
    ),
  );
  return (request) => {
    let origin: string;
    try {
      origin = new URL(request.url).origin;
    } catch {
      origin = "";
    }
    if (allowed.has(origin)) {
      const upstream = allowed.get(origin);
      return upstream ? forwardVia(request, upstream) : forward(request);
    }
    return new Response(
      `${BUILD_PREVIEW_EGRESS_DENIED}: Build Preview does not allow requests to ${origin || "this address"}.`,
      { status: 403, headers: { "content-type": "text/plain; charset=utf-8" } },
    );
  };
}

function targetIn(root: string, path: string): string {
  const target = join(root, path.replace(/^\/+/, ""));
  if (!target.startsWith(`${root}/`) && target !== root) {
    throw new Error(`BUILD_PREVIEW_PATH_ESCAPE: "${path}"`);
  }
  return target;
}

async function writeFiles(
  root: string,
  files: readonly { path: string; bytes: Uint8Array | string }[],
) {
  for (const file of files) {
    const target = targetIn(root, file.path);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, file.bytes);
  }
}

/**
 * The build's own files, one at a time and in order: each is opened, written
 * to disk as its bytes arrive, and checked against the size and SHA-256 it
 * was described with before the next is opened. This process holds a piece
 * of one file, and an instance never starts from a file that arrived as
 * anything but the manifest's.
 */
async function writeStoredFiles(
  root: string,
  files: readonly BuildPreviewArtifactFile[],
) {
  for (const file of files) {
    const target = targetIn(root, file.path);
    await mkdir(dirname(target), { recursive: true });
    const body = await file.open();
    const hash = createHash("sha256");
    let size = 0;
    async function* pieces() {
      if (ArrayBuffer.isView(body)) {
        hash.update(body);
        size = body.byteLength;
        yield body;
        return;
      }
      const reader = body.getReader();
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) return;
          hash.update(value);
          size += value.byteLength;
          yield value;
        }
      } finally {
        reader.releaseLock();
      }
    }
    await writeFile(target, pieces());
    if (size !== file.sizeBytes || hash.digest("hex") !== file.sha256) {
      throw new Error(
        `BUILD_PREVIEW_FILE_INTEGRITY: "${file.path}" did not arrive as the file the build's manifest records.`,
      );
    }
  }
}

/**
 * Wrangler's local migration command, in the Worker's directory, against the
 * state the Worker then opens (`<config dir>/.wrangler/state`). Run with
 * nothing of this process's environment but `PATH` and `HOME`. Its output is
 * returned for the log; a failing file fails the start, naming the file.
 */
async function applyLocalD1Migrations(
  serverDir: string,
  binding: string,
): Promise<string> {
  const wranglerBin = join(
    dirname(createRequire(import.meta.url).resolve("wrangler/package.json")),
    "bin/wrangler.js",
  );
  const args = buildPreviewD1MigrationsArgs(join(serverDir, "wrangler.json"), binding);
  return new Promise<string>((resolve, reject) => {
    execFile(
      process.execPath,
      [wranglerBin, ...args],
      {
        cwd: serverDir,
        timeout: 60_000,
        maxBuffer: 4 * 1024 * 1024,
        env: {
          ...BUILD_PREVIEW_D1_MIGRATIONS_ENV,
          PATH: process.env.PATH ?? "",
          HOME: process.env.HOME ?? serverDir,
        },
      },
      (error, stdout, stderr) => {
        const output = `${stdout}${stderr}`.trim();
        if (error) {
          reject(
            new Error(
              `SITE_D1_MIGRATION_FAILED: ${binding}: ${output.slice(-1_500) || error.message}`,
            ),
          );
        } else {
          resolve(output);
        }
      },
    );
  });
}

export async function startLocalBuildPreviewWorker(
  artifact: BuildPreviewArtifact,
  options: {
    /** Origins the Worker may reach, e.g. Core's, for `/_morph/content`. */
    allowedOrigins?: readonly BuildPreviewAllowedOrigin[];
    idleMs?: number;
  } = {},
): Promise<LocalBuildPreviewWorker> {
  const root = await mkdtemp(
    join(tmpdir(), `build-preview-${artifact.buildId}-`),
  );
  const serverDir = join(root, "server");
  const clientDir = join(root, "client");
  let worker: Awaited<ReturnType<typeof unstable_startWorker>> | null = null;
  try {
    await writeStoredFiles(serverDir, artifact.modules);
    await writeFiles(serverDir, [
      {
        path: "wrangler.json",
        bytes: `${JSON.stringify(artifact.workerConfig, null, 2)}\n`,
      },
    ]);
    await writeStoredFiles(clientDir, artifact.assets);
    await writeFiles(clientDir, [
      { path: "_headers", bytes: artifact.headersFile },
      ...(artifact.redirectsFile
        ? [{ path: "_redirects", bytes: artifact.redirectsFile }]
        : []),
    ]);
    if (artifact.siteD1Migrations) {
      await writeStoredFiles(serverDir, artifact.siteD1Migrations.files);
      await applyLocalD1Migrations(serverDir, artifact.siteD1Migrations.binding);
    }

    worker = await unstable_startWorker({
      config: join(serverDir, "wrangler.json"),
      dev: {
        server: { hostname: "127.0.0.1", port: 0 },
        inspector: false,
        logLevel: "error",
        // Passed through to the runtime; not part of Wrangler's public types.
        outboundService: buildPreviewOutboundService(
          options.allowedOrigins ?? [],
        ),
      },
    } as Parameters<typeof unstable_startWorker>[0]);
    await worker.ready;
  } catch (error) {
    await worker?.dispose().catch(() => undefined);
    await rm(root, { recursive: true, force: true });
    throw error;
  }

  const running = worker;
  const origin = new URL(await running.url).origin;
  let resolveStopped!: () => void;
  const stopped = new Promise<void>((resolve) => (resolveStopped = resolve));
  let disposed = false;
  const dispose = async () => {
    if (disposed) return stopped;
    disposed = true;
    clearTimeout(timer);
    try {
      await running.dispose();
    } finally {
      await rm(root, { recursive: true, force: true });
      resolveStopped();
    }
  };
  const idleMs = options.idleMs ?? DEFAULT_IDLE_MS;
  let timer = setTimeout(() => void dispose(), idleMs);
  timer.unref?.();

  return {
    buildId: artifact.buildId,
    origin,
    touch() {
      if (disposed) return;
      clearTimeout(timer);
      timer = setTimeout(() => void dispose(), idleMs);
      timer.unref?.();
    },
    dispose,
    stopped,
  };
}
