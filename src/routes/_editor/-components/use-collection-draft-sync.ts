import { useEffect, useRef } from "react";

/**
 * Syncs the Live Preview when the collection drafts changed somewhere this
 * editor did not see: an item saved, deleted or restored in the admin.
 *
 * `fingerprint` is the server's reading of the drafts
 * (`readCollectionPublishState`, asked again whenever the editor's window
 * takes focus); null while there is none. The first reading is taken as what
 * the canvas shows, since the preview started from the saved drafts. A later
 * reading that differs asks for one content sync, the same one a save in
 * this editor asks for (`createPreviewContentSync`), which refreshes the
 * canvas once the preview confirms it reads the drafts.
 *
 * A save made in this editor moves the fingerprint too; the sync that
 * follows the next reading then repeats one already made, which changes
 * nothing.
 */
export function useCollectionDraftSync(
  fingerprint: string | null,
  requestSync: () => void,
): void {
  const synced = useRef<string | null>(null);
  useEffect(() => {
    if (fingerprint === null || synced.current === fingerprint) return;
    const first = synced.current === null;
    synced.current = fingerprint;
    if (!first) requestSync();
  }, [fingerprint, requestSync]);
}
