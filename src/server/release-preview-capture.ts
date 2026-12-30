import { env } from "cloudflare:workers";

import { storefrontReleaseDal } from "@/lib/storefront/dal/storefront-release.dal";
import { storefrontDal } from "@/lib/storefront/dal/storefront.dal";
import { createBrowserRunScreenshotter } from "@/lib/storefront/service/browser-run-screenshot.service";
import { captureReleasePreview } from "@/lib/storefront/service/release-preview.service";

type CaptureEnv = {
  R2_BUCKET?: {
    put: (
      key: string,
      bytes: Uint8Array,
      options?: { httpMetadata?: { contentType?: string } },
    ) => Promise<unknown>;
  };
  CLOUDFLARE_ACCOUNT_ID?: unknown;
  BROWSER_RENDERING_API_TOKEN?: unknown;
};

/** Whether this deployment can photograph a release at all. */
export function releasePreviewCaptureConfigured(): boolean {
  return createBrowserRunScreenshotter(env as unknown as CaptureEnv) !== null;
}

/**
 * Captures what a published release looks like.
 *
 * The storefront's own domain is photographed, and only while this release is
 * the one it serves: that is the page visitors get, with its server code, in
 * every framework. A release that has been replaced meanwhile is left without
 * a picture, so publishing several times in a row photographs the last one.
 *
 * Every missing piece resolves to "no capture" rather than an error. This runs
 * after a release is already durable, so nothing here may report failure in a
 * way that suggests the publish did not land.
 */
export async function runReleasePreviewCapture(payload: {
  storefrontId: string;
  releaseId: string;
}): Promise<void> {
  const bindings = env as unknown as CaptureEnv;
  const bucket = bindings.R2_BUCKET;
  if (!bucket) return;

  const result = await captureReleasePreview(payload.releaseId, {
    screenshotter: createBrowserRunScreenshotter(bindings),

    resolveLiveUrl: async (releaseId) => {
      const storefront = await storefrontDal.findActive(payload.storefrontId);
      return storefront?.domain && storefront.activeReleaseId === releaseId
        ? `https://${storefront.domain}/`
        : null;
    },

    putObject: async (key, bytes) => {
      await bucket.put(key, bytes, {
        httpMetadata: { contentType: "image/webp" },
      });
    },

    setReleasePreview: async (releaseId, preview) => {
      await storefrontReleaseDal.setReleasePreview({
        storefrontId: payload.storefrontId,
        releaseId,
        preview,
      });
    },
  });

  if (result.status === "failed") {
    console.error("Release preview capture failed:", result.message);
  }
}
