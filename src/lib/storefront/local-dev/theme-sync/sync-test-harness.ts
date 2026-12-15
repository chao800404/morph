import { createHash } from "node:crypto";
import { vi } from "vitest";
import type { StorefrontThemeSyncCapabilityDAL } from "../../dal/storefront-theme-sync-capability.dal";
import type { StorefrontThemeWorkspaceEntryDTO } from "../../dto/storefront-theme-file.dto";
import { hashThemeSyncToken } from "../../service/theme-sync/theme-sync-capability";
import type {
  SaveThemeSourceFilesBatchItem,
  SaveThemeSourceFilesBatchOptions,
} from "../../storage/theme-storage.types";
import { handleThemeSyncRequest, type ThemeSyncApiDeps } from "@/server/storefront/theme-sync-api";
import { createThemeSyncClient } from "./sync-client";
import { syncContentHash } from "./sync-content";
import { resolveIgnoreRules } from "./sync-local-fs";
import type { LocalScanEntry, SyncLocalFolder } from "./sync-session";

/**
 * A workspace that keeps the store's preconditions the way the D1 store
 * does: a save names the generation it was planned at, and each file its id
 * and version (or that it must not exist); one stale precondition refuses
 * the whole batch and nothing is written.
 */
export function createFakeWorkspace(initial: Record<string, string> = {}) {
  let generation = 1;
  let nextId = 1;
  const newId = () =>
    `00000000-0000-4000-8000-${String(nextId++).padStart(12, "0")}`;
  const files = new Map<
    string,
    { id: string; version: number; content: string; binary?: boolean; digest?: string; size?: number }
  >();
  /** Staged bytes by digest, as the blob store holds them. */
  const blobs = new Map<string, number>();
  const stagedPaths: string[] = [];
  /** Paths the file contract refuses, so a test can have one bad file. */
  const refusedBinaryPaths = new Set<string>();
  for (const [path, content] of Object.entries(initial)) {
    files.set(path, { id: newId(), version: 1, content });
  }
  const saves: Array<{ items: SaveThemeSourceFilesBatchItem[]; options: SaveThemeSourceFilesBatchOptions }> = [];

  const snapshot = (): StorefrontThemeWorkspaceEntryDTO[] =>
    [...files].map(([path, file]) =>
      file.binary
        ? ({
            id: file.id,
            path,
            version: file.version,
            encoding: "binary",
            blobDigest: file.digest ?? "0".repeat(64),
            sizeBytes: file.size ?? 0,
          } as unknown as StorefrontThemeWorkspaceEntryDTO)
        : ({
            id: file.id,
            storefrontId: "store-a",
            themeId: "theme-a",
            path,
            content: file.content,
            mimeType: "text/plain",
            isEntry: false,
            version: file.version,
            createdAt: "",
            updatedAt: "",
          } as StorefrontThemeWorkspaceEntryDTO),
    );

  /** An edit made in Morph — the Code tab or Design — while sync runs. */
  function editInMorph(path: string, content: string | null) {
    const existing = files.get(path);
    if (content === null) files.delete(path);
    else if (existing) files.set(path, { ...existing, version: existing.version + 1, content });
    else files.set(path, { id: newId(), version: 1, content });
    generation += 1;
  }

  async function saveFilesBatch(
    _storefrontId: string,
    _themeId: string,
    items: SaveThemeSourceFilesBatchItem[],
    options: SaveThemeSourceFilesBatchOptions,
  ) {
    saves.push({ items, options });
    if (options.expectedSourceGeneration !== generation) {
      throw new Error("CONFLICT_SOURCE_GENERATION_MISMATCH: stale");
    }
    // The staged binary set: every file judged first, nothing applied unless
    // all pass, one generation bump for the lot.
    if (options.binaryFiles?.length) {
      for (const file of options.binaryFiles) {
        const current = files.get(file.path);
        const ok = file.expectMissing
          ? !current
          : current?.binary && current.id === file.expectedFileId && current.version === file.expectedVersion;
        if (!ok) throw new Error("CONFLICT_VERSION_MISMATCH: batch precondition failed");
        if (!blobs.has(file.digest)) {
          throw new Error(`BINARY_NOT_STAGED: "${file.path}" has no staged bytes.`);
        }
        if (refusedBinaryPaths.has(file.path)) {
          throw new Error(`THEME_PUBLIC_FILE_REFUSED: ${file.path}: refused by the file contract.`);
        }
      }
      const written = options.binaryFiles.map((file) => {
        const current = files.get(file.path);
        const next = {
          id: current?.id ?? newId(),
          version: (current?.version ?? 0) + 1,
          content: "",
          binary: true,
          digest: file.digest,
          size: blobs.get(file.digest),
        };
        files.set(file.path, next);
        return { path: file.path, id: next.id, version: next.version };
      });
      generation += 1;
      return Object.assign([], { sourceGeneration: generation, binaryFiles: written }) as never;
    }
    for (const item of items) {
      const current = files.get(item.path);
      const ok = item.expectMissing
        ? !current
        : current?.id === item.expectedFileId && current?.version === item.expectedVersion;
      if (!ok) throw new Error("CONFLICT_VERSION_MISMATCH: batch precondition failed");
    }
    for (const deletion of options.deletions ?? []) {
      const current = files.get(deletion.path);
      if (current?.id !== deletion.expectedFileId || current?.version !== deletion.expectedVersion) {
        throw new Error("CONFLICT_VERSION_MISMATCH: batch precondition failed");
      }
    }
    const saved = items.map((item) => {
      const current = files.get(item.path);
      const next = current
        ? { ...current, version: current.version + 1, content: item.content }
        : { id: newId(), version: 1, content: item.content };
      files.set(item.path, next);
      return { ...snapshot().find((entry) => entry.path === item.path)! };
    });
    for (const deletion of options.deletions ?? []) files.delete(deletion.path);
    generation += 1;
    return Object.assign(saved, { sourceGeneration: generation }) as never;
  }

  async function stageBinaryFile(file: { path: string; bytes: Uint8Array }) {
    if (refusedBinaryPaths.has(file.path) && file.bytes.byteLength === 0) {
      throw new Error(`THEME_PUBLIC_FILE_REFUSED: ${file.path}: empty.`);
    }
    const digest = createHash("sha256").update(file.bytes).digest("hex");
    const stored = !blobs.has(digest);
    blobs.set(digest, file.bytes.byteLength);
    stagedPaths.push(file.path);
    return { path: file.path, digest, sizeBytes: file.bytes.byteLength, mimeType: "image/png", stored };
  }

  return {
    files,
    saves,
    blobs,
    stagedPaths,
    refusedBinaryPaths,
    editInMorph,
    get generation() {
      return generation;
    },
    addBinary(path: string, bytes?: Uint8Array) {
      const digest = bytes ? createHash("sha256").update(bytes).digest("hex") : undefined;
      if (digest) blobs.set(digest, bytes!.byteLength);
      files.set(path, { id: newId(), version: 1, content: "", binary: true, digest, size: bytes?.byteLength });
      generation += 1;
    },
    deps: {
      getSourceGeneration: async () => generation,
      getWorkspaceSnapshot: async () => snapshot(),
      saveFilesBatch: vi.fn(saveFilesBatch),
      stageBinaryFile: vi.fn(stageBinaryFile),
      missingBinaryDigests: vi.fn(async (digests: readonly string[]) => [
        ...new Set(digests.filter((digest) => !blobs.has(digest))),
      ]),
    },
  };
}

export const TEST_TOKEN = `mts_${"a".repeat(40)}`;

/** A capability store holding one live token for theme-a. */
export function createFakeCapabilities(): StorefrontThemeSyncCapabilityDAL & { revoked: boolean } {
  const state = { revoked: false };
  return Object.assign(state, {
    issue: vi.fn(),
    revoke: vi.fn(async () => {
      state.revoked = true;
      return true;
    }),
    findByTokenHash: vi.fn(async (hash: string) =>
      hash === (await hashThemeSyncToken(TEST_TOKEN))
        ? {
            id: "cap-1",
            storefrontId: "store-a",
            themeId: "theme-a",
            userId: "admin-1",
            expiresAt: "2999-01-01T00:00:00.000Z",
            revokedAt: state.revoked ? "x" : null,
            themeLive: true,
            user: { role: "admin", banned: false },
          }
        : null,
    ),
  }) as never;
}

/** The real client, talking to the real handler, without a network. */
export function createHarnessClient(
  workspace: ReturnType<typeof createFakeWorkspace>,
  options: {
    /** Runs before the server sees the request; throwing = it never arrived. */
    beforeRequest?: (url: URL, init: RequestInit) => void;
    /** Runs after the server answered; throwing = the answer was lost. */
    afterResponse?: (url: URL) => void;
  } = {},
) {
  const deps: ThemeSyncApiDeps = { dal: createFakeCapabilities(), ...workspace.deps };
  return createThemeSyncClient({
    origin: "http://morph.test",
    token: TEST_TOKEN,
    fetch: (async (input: URL, init: RequestInit) => {
      options.beforeRequest?.(new URL(input), init);
      const response = await handleThemeSyncRequest(new Request(input, init), deps);
      options.afterResponse?.(new URL(input));
      return response;
    }) as typeof fetch,
  });
}

/**
 * A local folder in memory, with the same contract as the one on disk,
 * including a `.morphignore` among its files.
 */
export function createMemoryFolder(
  initial: Record<string, string> = {},
  initialBinaries: Record<string, Uint8Array> = {},
) {
  const files = new Map(Object.entries(initial));
  /** The folder's `public/` files, as bytes. */
  const binaries = new Map(Object.entries(initialBinaries));
  const conflictCopies = new Map<string, string>();
  const trash: string[] = [];
  const backups: Array<{ path: string; text: string }> = [];
  const folder: SyncLocalFolder = {
    async scan(options = {}) {
      const ignore = resolveIgnoreRules(files.get(".morphignore") ?? null, options.whenAbsent);
      const scanned = new Map<string, LocalScanEntry>();
      for (const [path, text] of files) {
        if (ignore.ignored(path)) continue;
        scanned.set(path, { text, hash: await syncContentHash(text) });
      }
      return {
        files: scanned,
        skipped: [],
        ignored: ignore.ignored,
        ignoreKey: ignore.key,
        ignoreSource: ignore.source,
        ignoreText: ignore.text,
      };
    },
    async scanBinaries({ ignored }) {
      const scanned = new Map<string, { digest: string; sizeBytes: number }>();
      for (const [path, bytes] of binaries) {
        if (ignored(path)) continue;
        scanned.set(path, {
          digest: createHash("sha256").update(bytes).digest("hex"),
          sizeBytes: bytes.byteLength,
        });
      }
      return { files: scanned, skipped: [] };
    },
    readBinary: async (path) => binaries.get(path) ?? null,
    read: async (path) => files.get(path) ?? null,
    async write(path, text) {
      const existing = files.get(path);
      const crlf = existing !== undefined && /\r\n/.test(existing) && !/[^\r]\n/.test(existing);
      files.set(path, crlf ? text.replace(/\r?\n/g, "\r\n") : text);
    },
    async remove(path) {
      trash.push(path);
      files.delete(path);
    },
    async backup(path) {
      const text = files.get(path);
      if (text !== undefined) backups.push({ path, text });
    },
    async writeConflictCopy(path, text) {
      conflictCopies.set(path, text);
    },
    async removeConflictCopy(path) {
      conflictCopies.delete(path);
    },
  };
  return { files, binaries, conflictCopies, trash, backups, folder };
}
