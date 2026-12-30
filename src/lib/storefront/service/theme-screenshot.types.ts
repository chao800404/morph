import type { ReleasePreviewViewport } from "@/lib/storefront/release-preview";

export interface ThemeScreenshotViewport {
  name: ReleasePreviewViewport;
  width: number;
  height: number;
}

export type ThemeScreenshots = Record<ReleasePreviewViewport, Uint8Array>;

/**
 * Captures a rendered page, once per viewport, as WebP bytes.
 *
 * A port rather than a direct call because capture is optional infrastructure:
 * it needs credentials the deployment may not have, and it reaches a network
 * service that costs money and can be slow. Behind an interface the publish
 * path can run with no screenshotter at all, and the tests can exercise the
 * whole flow without one.
 */
export interface ThemeScreenshotter {
  capture(request: {
    /** Fully-qualified, publicly reachable URL. */
    url: string;
    viewports: readonly ThemeScreenshotViewport[];
  }): Promise<ThemeScreenshots>;
}
