import { THEME_PREVIEW_SERVER_PORT } from "@/lib/storefront/compiler/cloudflare-sandbox-vite-preview-server";
import {
  parsePreviewAccessHost,
  previewAccessHostname,
} from "@/lib/storefront/service/preview-access/preview-access-request";
import { PreviewSdkUrlCache } from "@/lib/storefront/service/preview-access/preview-sdk-url-cache";
import { previewSession } from "@/lib/storefront/service/preview-session";
import type { ThemePreviewServerSelection } from "@/lib/storefront/service/theme-preview-server.factory";

/**
 * The one place a `pv-` preview host and the Sandbox SDK's own address for
 * the same preview meet.
 *
 * The SDK address carries its port token and changes whenever the port is
 * exposed again; the `pv-` address is stable and carries nothing. The editor
 * frames the `pv-` one. Inside the Worker, a verified request, or a check of
 * whether the framed preview still answers, is translated to the current SDK
 * address here, and that address never leaves the Worker.
 */

/**
 * This isolate's copy of each preview's SDK address, for the `pv-` proxy
 * only (preview-sdk-url-cache.ts). The checks below that ask whether an
 * address still answers always read the Durable Object instead.
 */
export const previewSdkUrlCache = new PreviewSdkUrlCache();

/**
 * Drops this isolate's copy of a preview's SDK address once it was started,
 * stopped or re-exposed here. Best effort: other isolates find out from the
 * SDK's refusal of the old address.
 */
export function forgetPreviewSdkUrl(previewId: string): void {
  previewSdkUrlCache.forgetPreview(previewId);
}

/** The preview's current SDK address for the Live Preview port, or null. */
export async function currentPreviewSdkUrl(
  bindings: Record<string, unknown>,
  previewId: string,
  previewParentHostname: string,
): Promise<string | null> {
  const session = await previewSession(bindings, previewId);
  const exposed = (await session.getExposedPorts(previewParentHostname)).find(
    (entry) => entry.port === THEME_PREVIEW_SERVER_PORT,
  );
  return exposed?.url ?? null;
}

/** The `pv-` origin the editor frames for an SDK address, same scheme and port. */
export function previewAccessOriginFor(
  sdkUrl: string,
  previewId: string,
  previewParentHostname: string,
): string {
  const url = new URL(sdkUrl);
  url.hostname = previewAccessHostname(previewId, previewParentHostname);
  return url.origin;
}

/**
 * The `pv-` origin an editor on this address will frame its preview on,
 * before that preview runs: the host is the preview's own, the scheme and
 * port the editor's. Null where no container serves previews here.
 */
export function expectedPreviewAccessOrigin(
  editorUrl: string,
  previewId: string,
  selection: ThemePreviewServerSelection,
): string | null {
  return selection.enabled && selection.kind === "cloudflare-sandbox"
    ? previewAccessOriginFor(editorUrl, previewId, selection.previewHostname)
    : null;
}

/**
 * The SDK origin a framed `pv-` origin stands for, for the server-side checks
 * that compare against the SDK's address. Any other origin is returned as it
 * is; a `pv-` origin for another preview, or one whose port is not exposed,
 * is null, and answers as not serving.
 */
export async function sdkOriginForFramed(
  bindings: Record<string, unknown>,
  framedOrigin: string,
  previewId: string,
  previewParentHostname: string,
): Promise<string | null> {
  let hostname: string;
  try {
    hostname = new URL(framedOrigin).hostname;
  } catch {
    return framedOrigin;
  }
  const named = parsePreviewAccessHost(hostname, previewParentHostname);
  if (named === null) return framedOrigin;
  if (named !== previewId) return null;
  const sdkUrl = await currentPreviewSdkUrl(
    bindings,
    previewId,
    previewParentHostname,
  );
  if (!sdkUrl) return null;
  // The framed scheme and port are the editor's (loopback rewrites them);
  // only the host is the SDK's.
  const framed = new URL(framedOrigin);
  framed.hostname = new URL(sdkUrl).hostname;
  return framed.origin;
}
