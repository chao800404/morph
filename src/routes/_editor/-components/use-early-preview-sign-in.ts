import { useCallback, useEffect, useRef } from "react";
import {
  startEarlyPreviewSignIn,
  type EarlyPreviewSignIn,
} from "@/lib/storefront/editor/early-preview-sign-in";
import { resolveLivePreviewSecurity } from "@/lib/storefront/editor/live-preview-security";
import { issueThemePreviewAccess } from "@/server/storefront/storefront-theme-preview-access.serverFn";

/**
 * Signs the preview's frame in while its first start is under way
 * (early-preview-sign-in.ts). Returns what hands the finished sign-in to the
 * frame, or null when there is none and the frame signs in by itself.
 */
export function useEarlyPreviewSignIn({
  active,
  previewOrigin,
  editorOrigin,
  previewSession,
  storefrontId,
  themeId,
}: {
  active: boolean;
  previewOrigin: string | null;
  editorOrigin: string;
  previewSession: string;
  storefrontId: string;
  themeId: string;
}): EarlyPreviewSignIn["take"] {
  const signInRef = useRef<EarlyPreviewSignIn | null>(null);
  useEffect(() => {
    if (!active || !previewOrigin || !previewSession) return;
    // The rule the visible frame is admitted by, and its sandbox.
    const security = resolveLivePreviewSecurity({
      editorOrigin,
      configuredPreviewOrigin: previewOrigin,
      executionMode: "user-code",
    });
    if (!security.enabled) return;
    const signIn = startEarlyPreviewSignIn({
      previewOrigin: security.previewOrigin,
      editorOrigin,
      previewSession,
      sandbox: security.sandbox,
      issue: async (flow) => {
        const result = await issueThemePreviewAccess({
          data: { storefrontId, themeId, ...flow },
        });
        return result.success ? result.data.code : null;
      },
    });
    signInRef.current = signIn;
    // Finished or not, it is no longer waited for; finished, it stays here
    // for the frame that opens next.
    return () => signIn.stop();
  }, [
    active,
    previewOrigin,
    editorOrigin,
    previewSession,
    storefrontId,
    themeId,
  ]);
  return useCallback((preview) => signInRef.current?.take(preview) ?? null, []);
}
