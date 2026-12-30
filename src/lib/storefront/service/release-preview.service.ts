import {
  RELEASE_PREVIEW_VIEWPORTS,
  releasePreviewKey,
  type ReleasePreview,
  type ReleasePreviewViewport,
} from "@/lib/storefront/release-preview";
import type { ThemeScreenshotter } from "./theme-screenshot.types";

export type CaptureReleasePreviewOutcome =
  | { status: "captured"; desktopKey: string; mobileKey: string }
  | { status: "skipped"; reason: "no-screenshotter" | "not-live" }
  | { status: "failed"; message: string };

export interface CaptureReleasePreviewPorts {
  /** Absent when the deployment has no Browser Run credentials. */
  screenshotter: ThemeScreenshotter | null;
  /** The address serving this release right now, or null when none does. */
  resolveLiveUrl: (releaseId: string) => Promise<string | null>;
  putObject: (key: string, bytes: Uint8Array) => Promise<void>;
  /**
   * Records the capture on the release. Writes that one field only
   * (`storefrontReleaseDal.setReleasePreview`), so the publish note and the
   * deployment record beside it are never replaced by an earlier copy.
   */
  setReleasePreview: (
    releaseId: string,
    preview: ReleasePreview,
  ) => Promise<void>;
  now?: () => Date;
}

/**
 * Captures what a release looks like, in both viewports, and records it.
 *
 * Every absent precondition is a `skipped`, never a throw: the caller runs
 * after a release already exists, so failing here must not undo a publish that
 * succeeded. A storefront with no picture is a cosmetic gap; a publish that
 * reports failure because a screenshot service was slow is a real one.
 *
 * The two images are written before the metadata that points at them. Doing it
 * the other way round would leave a release advertising images that are not
 * there yet, and the page has no way to tell that from a broken upload.
 */
export async function captureReleasePreview(
  releaseId: string,
  ports: CaptureReleasePreviewPorts,
): Promise<CaptureReleasePreviewOutcome> {
  if (!ports.screenshotter) {
    return { status: "skipped", reason: "no-screenshotter" };
  }

  const url = await ports.resolveLiveUrl(releaseId);
  if (!url) return { status: "skipped", reason: "not-live" };

  try {
    const viewports = Object.keys(
      RELEASE_PREVIEW_VIEWPORTS,
    ) as ReleasePreviewViewport[];

    const shots = await ports.screenshotter.capture({
      url,
      viewports: viewports.map((name) => ({
        name,
        ...RELEASE_PREVIEW_VIEWPORTS[name],
      })),
    });
    // Another release may have gone live while the page was open, and the
    // pictures would then be of that one.
    if ((await ports.resolveLiveUrl(releaseId)) !== url) {
      return { status: "skipped", reason: "not-live" };
    }

    const captures = await Promise.all(
      viewports.map(async (viewport) => {
        const key = releasePreviewKey(releaseId, viewport);
        await ports.putObject(key, shots[viewport]);
        return [viewport, key] as const;
      }),
    );

    const keys = Object.fromEntries(captures) as Record<
      ReleasePreviewViewport,
      string
    >;

    await ports.setReleasePreview(releaseId, {
      desktopKey: keys.desktop,
      mobileKey: keys.mobile,
      capturedAt: (ports.now?.() ?? new Date()).toISOString(),
    });

    return {
      status: "captured",
      desktopKey: keys.desktop,
      mobileKey: keys.mobile,
    };
  } catch (error) {
    return {
      status: "failed",
      message: error instanceof Error ? error.message : String(error),
    };
  }
}
