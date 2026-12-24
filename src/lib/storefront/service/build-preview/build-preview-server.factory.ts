import { isProductionEnvironment } from "../storefront-domain-provider";
import {
  buildContainersBound,
  buildPreviewContainersBound,
  buildPreviewSession,
} from "../build-session";
import { previewContainersBound } from "../preview-session";
import type { BuildPreviewServer } from "./build-preview-server.types";
import { LocalBuildPreviewServerClient } from "./local-build-preview-client";
import { CloudflareSandboxBuildPreviewServer } from "./cloudflare-sandbox-build-preview-server";

/**
 * Which `BuildPreviewServer` this environment has, chosen the way
 * `theme-preview-server.factory` chooses the Live Preview's: by the bindings
 * present, never by a flag. A Build Preview class bound (build-session.ts)
 * means the container transport. Containers bound but not that is refused by name rather
 * than run under another class's policy or handed to the local transport.
 * Without containers, the operator-started helper process serves, outside
 * production only.
 */
export type BuildPreviewServerSelection =
  | Readonly<{ enabled: true; server: BuildPreviewServer }>
  | Readonly<{ enabled: false; reason: string; message: string }>;

function readString(value: unknown): string | null {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : null;
}

export function createBuildPreviewServer(
  bindings: Record<string, unknown>,
): BuildPreviewServerSelection {
  if (buildPreviewContainersBound(bindings)) {
    return {
      enabled: true,
      server: new CloudflareSandboxBuildPreviewServer({
        provider: {
          getSandbox: (name) => buildPreviewSession(bindings, name),
        },
      }),
    };
  }
  if (previewContainersBound(bindings) || buildContainersBound(bindings)) {
    return {
      enabled: false,
      reason: "BUILD_PREVIEW_SANDBOX_UNBOUND",
      message:
        "Build Preview needs the BuildPreviewContainer binding, which runs previews under their own outbound policy.",
    };
  }
  const origin = readString(bindings.MORPH_LOCAL_THEME_PREVIEW_ORIGIN);
  const token = readString(bindings.MORPH_LOCAL_THEME_PREVIEW_TOKEN);
  if (origin && token && !isProductionEnvironment(bindings)) {
    return {
      enabled: true,
      server: new LocalBuildPreviewServerClient({ origin, token }),
    };
  }
  return {
    enabled: false,
    reason: "BUILD_PREVIEW_UNCONFIGURED",
    message:
      "Build Preview needs the local preview helper (MORPH_LOCAL_THEME_PREVIEW_ORIGIN and _TOKEN) outside production.",
  };
}
