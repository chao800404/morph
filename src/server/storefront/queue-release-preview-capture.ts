import { env } from "cloudflare:workers";

import {
  createReleasePreviewQueueMessage,
  type ThemeBuildQueue,
} from "@/lib/storefront/service/theme-build-queue";

/**
 * Long enough for a deployed Theme Worker to answer everywhere, and for a
 * second publish right after this one to make this capture unnecessary.
 */
const CAPTURE_DELAY_SECONDS = 10;

/**
 * Asks for a picture of a release that has just gone live. Answers whether
 * the request was queued.
 *
 * Never throws: a capture reaches an external rendering service, and the
 * release is already durable and deployed by the time this runs. A queue that
 * is unreachable must not turn a publish that succeeded into one that reports
 * failure.
 */
export async function queueReleasePreviewCapture(
  storefrontId: string,
  releaseId: string,
): Promise<boolean> {
  try {
    const queue = (env as unknown as { THEME_BUILD_QUEUE?: ThemeBuildQueue })
      .THEME_BUILD_QUEUE;
    if (!queue) return false;
    await queue.send(
      createReleasePreviewQueueMessage({ storefrontId, releaseId }),
      { delaySeconds: CAPTURE_DELAY_SECONDS },
    );
    return true;
  } catch (error) {
    console.error("Failed to queue release preview capture:", error);
    return false;
  }
}
