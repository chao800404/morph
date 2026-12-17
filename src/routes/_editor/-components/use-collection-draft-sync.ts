import { useEffect, useRef } from "react";

/**
 * Syncs the Live Preview when the collection drafts changed somewhere this
 * editor did not see: an item saved, deleted or restored in the admin.
 *
 * `fingerprint` is the server's reading of the drafts
 * (`readCollectionPublishState`, asked again whenever the editor's window
 * takes focus); null while there is none. Every reading that differs from
 * the one last synced asks for one content sync, the same one a save in
 * this editor asks for (`createPreviewContentSync`), which refreshes the
 * canvas once the preview confirms it reads the drafts.
 *
 * That includes the first reading: nothing proves the canvas already shows
 * it (a save in the admin can land between the preview's start and this
 * reading), and a sync of drafts the preview already reads changes nothing.
 * A save made in this editor moves the fingerprint too; the sync that
 * follows the next reading then repeats one already made, which is as
 * harmless.
 */
export function useCollectionDraftSync(
  fingerprint: string | null,
  requestSync: () => void,
): void {
  const synced = useRef<string | null>(null);
  useEffect(() => {
    if (fingerprint === null || synced.current === fingerprint) return;
    synced.current = fingerprint;
    requestSync();
  }, [fingerprint, requestSync]);
}
