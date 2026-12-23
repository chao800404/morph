import {
  parsePreviewToEditorEnvelope,
  type PreviewMessageEventSecurity,
} from "@/lib/storefront/editor/preview-protocol";
import type { LivePreviewLifecyclePhase } from "./live-preview-lifecycle";

/**
 * The page an idle pause leaves on screen.
 *
 * A pause stops the preview's container, and waking it takes tens of seconds.
 * The page already loaded needs no container to be looked at: it asks for
 * nothing by itself (its hot updates are read over HTTP, and only when the
 * editor writes). So its frame stays where it is, as a picture, until the
 * next one is ready behind it.
 *
 * It is not the editor's frame any more. No edit is sent to it and nothing it
 * says is taken for the state of the preview; `readHeldFrameMessage` names
 * the three things it is still heard on. Edits made meanwhile are kept as
 * they are while any preview starts, and show in the new page.
 */
export type HeldPreviewFrame<Layout> = Readonly<{
  /** The frame's React key and address: the same element, never loaded again. */
  key: string;
  src: string;
  sandbox: string | undefined;
  /** Where its messages come from. */
  origin: string;
  /** The canvas as the frame was shown in it, so nothing around it moves. */
  layout: Layout;
  frameHeight: number;
  /** What it is a picture of; of anything else it would be a false one. */
  scope: string;
}>;

/** How long a ready page may take to say where it is scrolled to. */
export const HELD_FRAME_LAYOUT_WAIT_MS = 2_000;
/** For the new page to paint at the place the old one was scrolled to. */
export const HELD_FRAME_PAINT_MS = 150;

/** Whether the held page may still be shown. */
export function heldFrameStays(
  held: Pick<HeldPreviewFrame<unknown>, "scope">,
  now: Readonly<{ scope: string; phase: LivePreviewLifecyclePhase }>,
): boolean {
  return (
    held.scope === now.scope &&
    // Both have something of their own to say about the page.
    now.phase !== "failed" &&
    now.phase !== "theme-error"
  );
}

export type HeldFrameMessage =
  | Readonly<{ kind: "activity" }>
  | Readonly<{ kind: "select-section"; sectionId: string }>
  | Readonly<{ kind: "inline-edit-opened" }>
  | null;

/**
 * What the held page's author did in it, under the checks every frame message
 * passes. A selection is taken as the section alone: which element it was is
 * the new page's to say.
 */
export function readHeldFrameMessage(
  event: MessageEvent<unknown>,
  security: PreviewMessageEventSecurity,
): HeldFrameMessage {
  if (security.expectedSource === null) return null;
  const message = parsePreviewToEditorEnvelope(event, security)?.message;
  switch (message?.type) {
    case "morph:storefront-preview-user-activity":
      return { kind: "activity" };
    case "morph:storefront-preview-select-section":
      return { kind: "select-section", sectionId: message.sectionId };
    case "morph:storefront-preview-inline-text-editing":
      return message.editing ? { kind: "inline-edit-opened" } : null;
    default:
      return null;
  }
}

/** What an author back at the editor does first. */
export const PREVIEW_WAKE_EVENTS = [
  "pointermove",
  "pointerdown",
  "keydown",
  "touchstart",
  "wheel",
] as const;
