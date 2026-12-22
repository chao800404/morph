/**
 * How a Live Preview container reads the files of its own start directly.
 *
 * A start's binary files and its dependency archive can be hundreds of MB.
 * Written into the container by the Worker, each byte is held by the isolate,
 * again as base64 and again by the SDK. Here the container asks for them, and
 * the Worker answers with the stored object's own stream.
 *
 * The container otherwise reaches nothing (`refusePreviewEgress`), and what
 * is opened is narrow on purpose:
 *
 * - The Worker lists the files; a request names one by its index. No key,
 *   prefix or path comes from the container.
 * - Transfers open only until `seal`, which is called before any Theme code
 *   runs. After it, nothing opens again in that container, so nothing a Theme
 *   left running can ever use one.
 * - State is the Durable Object's memory. An object that reattached to a
 *   running container saw no start, knows nothing of what ran there, and
 *   opens nothing: the start then writes its files as before.
 *
 * The digest of each file is checked in the container, where the bytes end.
 */

export const PREVIEW_TRANSFER_ORIGIN = "http://files.morph.internal";
export const PREVIEW_TRANSFER_TOKEN_HEADER = "x-morph-transfer";
/** Longer than a start may take, so a slow start is never cut off by it. */
export const PREVIEW_TRANSFER_TTL_MS = 5 * 60_000;

export type PreviewTransferFile = Readonly<{ key: string; sizeBytes: number }>;

const TOKEN = /^[0-9a-f]{64}$/;
const FILE_PATH = /^\/(0|[1-9][0-9]{0,5})$/;

function newToken(): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(32)), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
}

export class PreviewFileTransfers {
  /** Until this object sees its container start. */
  private sealed = true;
  private readonly transfers = new Map<
    string,
    Readonly<{ files: readonly PreviewTransferFile[]; expiresAt: number }>
  >();

  /** A new container: nothing has run in it yet. */
  containerStarted(): void {
    this.transfers.clear();
    this.sealed = false;
  }

  /** The transfer's token, or null where the start must write its files. */
  open(files: readonly PreviewTransferFile[], now: number): string | null {
    if (this.sealed) return null;
    const token = newToken();
    this.transfers.set(token, {
      files,
      expiresAt: now + PREVIEW_TRANSFER_TTL_MS,
    });
    return token;
  }

  /** Theme code is about to run: no transfer again until a new container. */
  seal(): void {
    this.sealed = true;
    this.transfers.clear();
  }

  resolve(token: string, index: number, now: number): PreviewTransferFile | null {
    const transfer = this.transfers.get(token);
    if (!transfer || now >= transfer.expiresAt) return null;
    return transfer.files[index] ?? null;
  }
}

export type PreviewTransferDeps = Readonly<{
  /** Asked of the Durable Object of the container that made the request. */
  resolve(token: string, index: number): Promise<PreviewTransferFile | null>;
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

/** The answer to a file read, or null for any other request. */
export async function answerPreviewFileTransfer(
  request: Request,
  deps: PreviewTransferDeps,
): Promise<Response | null> {
  let url: URL;
  try {
    url = new URL(request.url);
  } catch {
    return null;
  }
  if (url.origin !== PREVIEW_TRANSFER_ORIGIN) return null;
  const token = request.headers.get(PREVIEW_TRANSFER_TOKEN_HEADER) ?? "";
  const index = FILE_PATH.exec(url.pathname)?.[1];
  if (
    request.method !== "GET" ||
    url.search !== "" ||
    index === undefined ||
    !TOKEN.test(token)
  ) {
    return refuse(403);
  }
  const file = await deps.resolve(token, Number(index));
  if (!file) return refuse(403);
  const object = await deps.get(file.key);
  if (!object) return refuse(404);
  if (object.size !== file.sizeBytes) {
    await object.body.cancel().catch(() => undefined);
    return refuse(404);
  }
  return new Response(object.body, {
    headers: {
      "cache-control": "no-store",
      "content-length": String(object.size),
      "content-type": "application/octet-stream",
    },
  });
}
