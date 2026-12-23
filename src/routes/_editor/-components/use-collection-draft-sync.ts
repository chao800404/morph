import { useEffect, useRef } from "react";

/**
 * Syncs the Live Preview when the collection drafts changed somewhere this
 * editor did not see: an item saved, deleted or restored in the admin.
 *
 * `fingerprint` is the server's reading of the drafts
 * (`readCollectionPublishState`, asked again whenever the editor's window
 * takes focus); null while there is none. Every reading that differs from
 * the one the preview holds asks for one content sync, the same one a save
 * in this editor asks for (`createPreviewContentSync`), which refreshes the
 * canvas once the preview confirms it reads the drafts.
 *
 * `started` is the reading the preview's last start made just before it read
 * the drafts; undefined until a start has answered, and nothing is synced
 * before then: there is no preview to sync, and the start's answer says
 * whether one is needed. A sync that is not needed is not harmless on a page
 * shown only by reload (Astro): it replaces the document the author just got.
 * Null when the start could not make it: nothing proves the canvas shows the
 * first reading then, so it is synced.
 *
 * A save made in this editor moves the fingerprint too; the sync that
 * follows the next reading then repeats one already made.
 */
export function useCollectionDraftSync(
  fingerprint: string | null,
  started: string | null | undefined,
  requestSync: () => void,
): void {
  const synced = useRef<string | null>(null);
  const lastStarted = useRef<string | null | undefined>(undefined);
  useEffect(() => {
    if (started === undefined) return;
    if (lastStarted.current !== started) {
      lastStarted.current = started;
      const settled = synced.current;
      if (started !== null) synced.current = started;
      // A later start: what was settled before it was read before it too, so
      // it is behind what this start holds, never ahead.
      if (settled !== null && settled === fingerprint) return;
    }
    if (fingerprint === null || synced.current === fingerprint) return;
    synced.current = fingerprint;
    requestSync();
  }, [fingerprint, started, requestSync]);
}
