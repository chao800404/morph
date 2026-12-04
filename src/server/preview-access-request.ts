import { env } from "cloudflare:workers";
import { storefrontPreviewAccessDal } from "@/lib/storefront/dal/storefront-preview-access.dal";
import { handlePreviewAccessRequest } from "@/lib/storefront/service/preview-access/preview-access-request";
import { isMorphAppOrigin } from "@/lib/storefront/service/preview-access/preview-access-app-origin";
import { forwardThroughCachedSdkUrl } from "@/lib/storefront/service/preview-access/preview-sdk-url-cache";
import { previewRequestFor } from "@/lib/storefront/service/preview-proxy-credentials";
import {
  currentPreviewSdkUrl,
  previewSdkUrlCache,
} from "./preview-access-sandbox";

// STAGING MEASUREMENT ONLY (branch stg/f5-measure, never merged): per-request
// timing of the pv- path, one log line per request.
type PvTiming = {
  dal: number;
  dalCalls: string[];
  resolve: number;
  resolved: boolean;
  send: number;
};

function timedDal(timing: PvTiming): typeof storefrontPreviewAccessDal {
  return new Proxy(storefrontPreviewAccessDal, {
    get(target, key, receiver) {
      const value = Reflect.get(target, key, receiver);
      if (typeof value !== "function") return value;
      return async (...args: unknown[]) => {
        const t = Date.now();
        try {
          return await (value as (...a: unknown[]) => unknown).apply(target, args);
        } finally {
          timing.dal += Date.now() - t;
          timing.dalCalls.push(String(key));
        }
      };
    },
  });
}

/**
 * The `pv-` preview host's composition root: the handler with this Worker's
 * bindings. Null when the request is not for one.
 *
 * A verified request reaches the container the way every Live Preview
 * request does today: through the Sandbox SDK's own preview proxy, so its
 * running-state and activity bookkeeping are unchanged. The SDK address with
 * its port token is read from the preview's own Durable Object, kept briefly
 * in this isolate (preview-sdk-url-cache.ts), and used only inside this
 * Worker; the browser is never given it.
 */
export async function servePreviewAccessRequest(
  request: Request,
  /** Sends a request addressed to the SDK host into its container. */
  forwardToSandbox: (request: Request) => Promise<Response | null>,
): Promise<Response | null> {
  const bindings = env as unknown as Record<string, unknown>;
  const previewParentHostname =
    typeof bindings.THEME_PREVIEW_HOSTNAME === "string"
      ? bindings.THEME_PREVIEW_HOSTNAME
      : null;
  const started = Date.now();
  const timing: PvTiming = {
    dal: 0,
    dalCalls: [],
    resolve: 0,
    resolved: false,
    send: 0,
  };
  const response = await handlePreviewAccessRequest(request, {
    previewParentHostname,
    dal: timedDal(timing),
    stripCredentials: previewRequestFor,
    isAppOrigin: (origin) =>
      isMorphAppOrigin(origin, bindings, import.meta.env.DEV),
    // Called only after the grant verified for this request; the cache
    // holds the SDK address, never the decision.
    forward: async (previewId, verified) => {
      if (!previewParentHostname) return null;
      return forwardThroughCachedSdkUrl({
        cache: previewSdkUrlCache,
        previewId,
        previewParentHostname,
        request: verified,
        resolve: async () => {
          const t = Date.now();
          try {
            return await currentPreviewSdkUrl(
              bindings,
              previewId,
              previewParentHostname,
            );
          } finally {
            timing.resolve += Date.now() - t;
            timing.resolved = true;
          }
        },
        send: async (outgoing) => {
          const t = Date.now();
          try {
            return await forwardToSandbox(outgoing);
          } finally {
            timing.send += Date.now() - t;
          }
        },
      });
    },
  });
  console.log(
    JSON.stringify({
      kind: "pv-timing",
      path: new URL(request.url).pathname.slice(0, 120),
      status: response?.status ?? null,
      total: Date.now() - started,
      dal: timing.dal,
      dalCalls: timing.dalCalls,
      resolve: timing.resolve,
      resolved: timing.resolved,
      send: timing.send,
    }),
  );
  return response;
}
