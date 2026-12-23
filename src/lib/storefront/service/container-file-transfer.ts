/**
 * How a container reads the stored files of its own start or build directly:
 * a Live Preview's (`PreviewSandbox`) and a Theme build's (`Sandbox`).
 *
 * A start's binary files and its dependency archive can be hundreds of MB.
 * Written into the container by the Worker, each byte is held by the isolate,
 * again as base64 and again by the SDK. Here the container asks for them, and
 * the Worker answers with the stored object's own stream.
 *
 * A Live Preview container otherwise reaches nothing (`refusePreviewEgress`);
 * a build container has its network besides. What is opened is narrow on
 * purpose:
 *
 * - The Worker lists the files; a request names one by its index, or small
 *   ones that follow each other by the first and the last. No key, prefix or
 *   path comes from the container.
 * - Transfers open only until `seal`, which is called before any Theme code
 *   runs. After it, nothing opens again in that container, so nothing a Theme
 *   left running can ever use one.
 * - State is the Durable Object's memory. An object that reattached to a
 *   running container saw no start, knows nothing of what ran there, and
 *   opens nothing: the start then writes its files as before.
 *
 * The digest of each file is checked in the container, where the bytes end.
 */

import { runWithConcurrency } from "../compiler/run-with-concurrency";

export const CONTAINER_TRANSFER_ORIGIN = "http://files.morph.internal";
export const CONTAINER_TRANSFER_TOKEN_HEADER = "x-morph-transfer";
/** Longer than a start may take, so a slow start is never cut off by it. */
export const CONTAINER_TRANSFER_TTL_MS = 5 * 60_000;

export type ContainerTransferFile = Readonly<{ key: string; sizeBytes: number }>;

const TOKEN = /^[0-9a-f]{64}$/;
const FILE_PATH = /^\/(0|[1-9][0-9]{0,5})(?:-([1-9][0-9]{0,5}))?$/;

/**
 * Files one request may name. A read waits about 0.2 s for its answer
 * whatever its size, so a site's hundreds of small files are read in groups.
 * A group is held whole while it is answered, and a container has up to 24
 * requests waiting, so its bytes are few beside a Worker's 128 MB.
 */
export const CONTAINER_TRANSFER_GROUP = {
  files: 32,
  bytes: 1024 * 1024,
} as const;
/** What one invocation may have waiting for an answer at once. */
const GROUP_READS = 6;

function newToken(): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(32)), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
}

export class ContainerFileTransfers {
  /** Until this object sees its container start. */
  private sealed = true;
  private readonly transfers = new Map<
    string,
    Readonly<{ files: readonly ContainerTransferFile[]; expiresAt: number }>
  >();

  /** A new container: nothing has run in it yet. */
  containerStarted(): void {
    this.transfers.clear();
    this.sealed = false;
  }

  /** The transfer's token, or null where the start must write its files. */
  open(files: readonly ContainerTransferFile[], now: number): string | null {
    if (this.sealed) return null;
    const token = newToken();
    this.transfers.set(token, {
      files,
      expiresAt: now + CONTAINER_TRANSFER_TTL_MS,
    });
    return token;
  }

  /** Theme code is about to run: no transfer again until a new container. */
  seal(): void {
    this.sealed = true;
    this.transfers.clear();
  }

  /** The files from `first` to `last`, or null unless each of them is listed. */
  resolve(
    token: string,
    first: number,
    last: number,
    now: number,
  ): readonly ContainerTransferFile[] | null {
    const transfer = this.transfers.get(token);
    if (!transfer || now >= transfer.expiresAt) return null;
    const files = transfer.files.slice(first, last + 1);
    return Number.isInteger(first) && first >= 0 && last >= first &&
      files.length === last - first + 1
      ? files
      : null;
  }
}

export type ContainerTransferDeps = Readonly<{
  /** Asked of the Durable Object of the container that made the request. */
  resolve(
    token: string,
    first: number,
    last: number,
  ): Promise<readonly ContainerTransferFile[] | null>;
  get(
    key: string,
  ): Promise<{ size: number; body: ReadableStream<Uint8Array> } | null>;
}>;

function refuse(status: 403 | 404): Response {
  return new Response(null, {
    status,
    headers: { "cache-control": "no-store" },
  });
}

const answer = (body: BodyInit, sizeBytes: number) =>
  new Response(body, {
    headers: {
      "cache-control": "no-store",
      "content-length": String(sizeBytes),
      "content-type": "application/octet-stream",
    },
  });

/** The files one after another, or null where one is not as it was listed. */
async function readGroup(
  files: readonly ContainerTransferFile[],
  get: ContainerTransferDeps["get"],
): Promise<Uint8Array<ArrayBuffer> | null> {
  const offsets: number[] = [];
  let total = 0;
  for (const file of files) {
    offsets.push(total);
    total += file.sizeBytes;
  }
  const group = new Uint8Array(total);
  let complete = true;
  await runWithConcurrency([...files.keys()], GROUP_READS, async (index) => {
    if (!complete) return;
    const { key, sizeBytes } = files[index]!;
    const object = await get(key);
    if (!object || object.size !== sizeBytes) {
      complete = false;
      await object?.body.cancel().catch(() => undefined);
      return;
    }
    group.set(
      new Uint8Array(await new Response(object.body).arrayBuffer()),
      offsets[index]!,
    );
  });
  return complete ? group : null;
}

/** The answer to a file read, or null for any other request. */
export async function answerContainerFileTransfer(
  request: Request,
  deps: ContainerTransferDeps,
): Promise<Response | null> {
  let url: URL;
  try {
    url = new URL(request.url);
  } catch {
    return null;
  }
  if (url.origin !== CONTAINER_TRANSFER_ORIGIN) return null;
  const token = request.headers.get(CONTAINER_TRANSFER_TOKEN_HEADER) ?? "";
  const named = FILE_PATH.exec(url.pathname);
  if (
    request.method !== "GET" ||
    url.search !== "" ||
    !named ||
    !TOKEN.test(token)
  ) {
    return refuse(403);
  }
  const first = Number(named[1]);
  const last = Number(named[2] ?? named[1]);
  if (last < first || last - first >= CONTAINER_TRANSFER_GROUP.files) {
    return refuse(403);
  }
  const files = await deps.resolve(token, first, last);
  const file = files?.[0];
  if (!files || !file) return refuse(403);
  if (named[2] !== undefined) {
    const bytes = files.reduce((sum, { sizeBytes }) => sum + sizeBytes, 0);
    if (bytes > CONTAINER_TRANSFER_GROUP.bytes) return refuse(403);
    const group = await readGroup(files, deps.get);
    return group ? answer(group, bytes) : refuse(404);
  }
  const object = await deps.get(file.key);
  if (!object) return refuse(404);
  if (object.size !== file.sizeBytes) {
    await object.body.cancel().catch(() => undefined);
    return refuse(404);
  }
  return answer(object.body, object.size);
}
