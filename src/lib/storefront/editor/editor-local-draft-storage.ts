/**
 * Fail-soft IndexedDB draft persistence for Code edits.
 *
 * Keeps unsaved edits across refreshes or unexpected tab closures without ever
 * silently overwriting a newer server copy: `reconcileLocalCodeDrafts` compares
 * each stored draft against the server file's content and version/generation.
 */

export type LocalCodeDraft = {
  storefrontId: string;
  themeId: string;
  path: string;
  content: string;
  baseGeneration: number | null;
  savedAt: number;
};

export type ServerFileSnapshot = {
  path: string;
  content: string;
  sourceGeneration?: number | null;
  version?: number | null;
};

export type ReconciledLocalCodeDrafts = {
  toRestore: LocalCodeDraft[];
  toConflict: Array<{ draft: LocalCodeDraft; server: ServerFileSnapshot }>;
  toDiscard: LocalCodeDraft[];
};

export function reconcileLocalCodeDrafts(
  serverFiles: readonly ServerFileSnapshot[],
  drafts: readonly LocalCodeDraft[],
): ReconciledLocalCodeDrafts {
  const byPath = new Map(serverFiles.map((file) => [file.path, file]));
  const toRestore: LocalCodeDraft[] = [];
  const toConflict: Array<{
    draft: LocalCodeDraft;
    server: ServerFileSnapshot;
  }> = [];
  const toDiscard: LocalCodeDraft[] = [];

  for (const draft of drafts) {
    const server = byPath.get(draft.path);
    if (!server) {
      // File no longer exists on server; discard stale draft rather than
      // silently recreating a deleted file.
      toDiscard.push(draft);
      continue;
    }
    if (draft.content === server.content) {
      toDiscard.push(draft);
      continue;
    }
    const serverGen = server.sourceGeneration ?? server.version ?? null;
    if (
      serverGen !== null &&
      draft.baseGeneration !== null &&
      serverGen > draft.baseGeneration
    ) {
      toConflict.push({ draft, server });
      continue;
    }
    toRestore.push(draft);
  }

  return { toRestore, toConflict, toDiscard };
}

const DB_NAME = "morph-editor-drafts-v1";
const STORE_NAME = "code-drafts";
const DB_VERSION = 1;

function draftKey(storefrontId: string, themeId: string, path: string): string {
  return `${storefrontId}:${themeId}:${path}`;
}

function openDraftDb(): Promise<IDBDatabase | null> {
  if (typeof indexedDB === "undefined") return Promise.resolve(null);
  return new Promise((resolve) => {
    try {
      const request = indexedDB.open(DB_NAME, DB_VERSION);
      request.onupgradeneeded = () => {
        const db = request.result;
        if (!db.objectStoreNames.contains(STORE_NAME)) {
          const store = db.createObjectStore(STORE_NAME, { keyPath: "key" });
          store.createIndex("scope", "scope", { unique: false });
        }
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

function scopeOf(storefrontId: string, themeId: string): string {
  return `${storefrontId}:${themeId}`;
}

export async function saveLocalCodeDraft(draft: LocalCodeDraft): Promise<void> {
  const db = await openDraftDb();
  if (!db) return;
  try {
    await new Promise<void>((resolve) => {
      const tx = db.transaction(STORE_NAME, "readwrite");
      const store = tx.objectStore(STORE_NAME);
      store.put({
        key: draftKey(draft.storefrontId, draft.themeId, draft.path),
        scope: scopeOf(draft.storefrontId, draft.themeId),
        ...draft,
      });
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
      tx.onabort = () => resolve();
    });
  } catch {
    // IndexedDB persistence is strictly best-effort.
  } finally {
    db.close();
  }
}

export async function clearLocalCodeDraft(
  storefrontId: string,
  themeId: string,
  path: string,
): Promise<void> {
  const db = await openDraftDb();
  if (!db) return;
  try {
    await new Promise<void>((resolve) => {
      const tx = db.transaction(STORE_NAME, "readwrite");
      tx.objectStore(STORE_NAME).delete(draftKey(storefrontId, themeId, path));
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
      tx.onabort = () => resolve();
    });
  } catch {
    // Best-effort cleanup.
  } finally {
    db.close();
  }
}

export async function loadLocalCodeDrafts(
  storefrontId: string,
  themeId: string,
): Promise<LocalCodeDraft[]> {
  const db = await openDraftDb();
  if (!db) return [];
  try {
    return await new Promise<LocalCodeDraft[]>((resolve) => {
      const tx = db.transaction(STORE_NAME, "readonly");
      const index = tx.objectStore(STORE_NAME).index("scope");
      const request = index.getAll(scopeOf(storefrontId, themeId));
      request.onsuccess = () => {
        const rows = Array.isArray(request.result) ? request.result : [];
        resolve(
          rows.map((row) => ({
            storefrontId: String(row.storefrontId),
            themeId: String(row.themeId),
            path: String(row.path),
            content: String(row.content),
            baseGeneration:
              typeof row.baseGeneration === "number"
                ? row.baseGeneration
                : null,
            savedAt: typeof row.savedAt === "number" ? row.savedAt : 0,
          })),
        );
      };
      request.onerror = () => resolve([]);
    });
  } catch {
    return [];
  } finally {
    db.close();
  }
}

export async function clearStorefrontLocalCodeDrafts(
  storefrontId: string,
  themeId: string,
): Promise<void> {
  const db = await openDraftDb();
  if (!db) return;
  try {
    await new Promise<void>((resolve) => {
      const tx = db.transaction(STORE_NAME, "readwrite");
      const store = tx.objectStore(STORE_NAME);
      const index = store.index("scope");
      const request = index.getAllKeys(scopeOf(storefrontId, themeId));
      request.onsuccess = () => {
        const keys = Array.isArray(request.result) ? request.result : [];
        for (const key of keys) store.delete(key);
      };
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
      tx.onabort = () => resolve();
    });
  } catch {
    // Best-effort cleanup.
  } finally {
    db.close();
  }
}
