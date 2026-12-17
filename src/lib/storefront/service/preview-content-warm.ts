/**
 * Carries an admin save into the author's own running Live Preview
 * (collections v1 polish, owner decision 5).
 *
 * A collection item saved in the admin changes the drafts a preview reads,
 * but the editor that syncs them (`createPreviewContentSync`) is in another
 * tab. So the save's server function asks for the same write the editor's
 * sync makes (`syncThemePreviewContent`): a new ticket, the saved drafts,
 * written into the preview this storefront, Theme and user derive. The
 * editor refreshes its canvas when it next asks (on focus); this only makes
 * what the preview's server reads current.
 *
 * Best-effort in every step: it never throws, and nothing the save answers
 * depends on it.
 *
 * It targets the preview of the storefront's active Theme only: the Theme
 * the admin's collections belong to. A preview of another Theme is left to
 * its editor.
 *
 * It must not start anything. A write into a container preview that is
 * asleep would wake the container, so it is sent only to a preview the
 * editor itself took a content ticket for recently (a start or a sync;
 * `lastEditorSyncAt`), and never to one stopped since. The ticket a warm
 * takes does not count as such use: otherwise one warm after another would
 * keep a preview nobody looks at "recent", and awake. A preview the editor
 * has not used for longer is left to the editor, which syncs when it is
 * opened or focused again.
 */

/**
 * How recently the editor must have taken a content ticket for an admin
 * save to write into the preview. Below the container preview's
 * `sleepAfter` (10 minutes, cloudflare-sandbox-vite-preview-server.ts), so
 * the preview the editor synced last is still awake.
 */
export const WARM_PREVIEW_CONTENT_RECENT_MS = 8 * 60_000;

export type WarmPreviewContentResult =
  | Readonly<{ status: "applied"; previewId: string; ticket: number }>
  | Readonly<{ status: "skipped"; reason: string }>
  | Readonly<{ status: "failed"; reason: string }>;

export type WarmPreviewContentPorts = Readonly<{
  /** Whether this deployment has a preview transport at all. */
  previewAvailable: () =>
    | Readonly<{ available: true }>
    | Readonly<{ available: false; reason: string }>;
  /** The Theme the admin's collections belong to: the storefront's active one. */
  activeThemeId: (storefrontId: string) => Promise<string | null>;
  previewId: (input: {
    storefrontId: string;
    themeId: string;
    userId: string;
  }) => Promise<string>;
  /**
   * When the editor last took a content ticket for this preview; null when
   * it never did, or the preview was stopped since.
   */
  lastEditorSyncAt: (previewId: string) => Promise<string | null>;
  now: () => number;
  /**
   * The next content ticket, taken as the warm's (it does not move
   * `lastEditorSyncAt`), or null when the storefront has no such Theme.
   */
  takeTicket: (input: {
    storefrontId: string;
    themeId: string;
    previewId: string;
  }) => Promise<number | null>;
  /** The content sync's own write, under `contentTicket`. */
  write: (input: {
    storefrontId: string;
    themeId: string;
    previewId: string;
    contentTicket: number;
  }) => Promise<
    Readonly<{ applied: true }> | Readonly<{ applied: false; reason: string }>
  >;
}>;

export async function warmPreviewContent(
  input: Readonly<{ storefrontId: string; userId: string }>,
  ports: WarmPreviewContentPorts,
): Promise<WarmPreviewContentResult> {
  try {
    const transport = ports.previewAvailable();
    if (!transport.available) {
      return { status: "skipped", reason: transport.reason };
    }
    const themeId = await ports.activeThemeId(input.storefrontId);
    if (!themeId) return { status: "skipped", reason: "no-active-theme" };
    const previewId = await ports.previewId({
      storefrontId: input.storefrontId,
      themeId,
      userId: input.userId,
    });
    const lastEditorSyncAt = await ports.lastEditorSyncAt(previewId);
    const age =
      lastEditorSyncAt === null
        ? null
        : ports.now() - Date.parse(lastEditorSyncAt);
    if (
      age === null ||
      !Number.isFinite(age) ||
      age > WARM_PREVIEW_CONTENT_RECENT_MS
    ) {
      return { status: "skipped", reason: "no-recent-preview" };
    }
    const scope = { storefrontId: input.storefrontId, themeId, previewId };
    const contentTicket = await ports.takeTicket(scope);
    if (contentTicket === null)
      return { status: "skipped", reason: "NOT_FOUND" };
    const written = await ports.write({ ...scope, contentTicket });
    return written.applied
      ? { status: "applied", previewId, ticket: contentTicket }
      : { status: "failed", reason: written.reason };
  } catch (error) {
    return {
      status: "failed",
      reason: error instanceof Error ? error.message : String(error),
    };
  }
}
