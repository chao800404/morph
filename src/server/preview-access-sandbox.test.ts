import { describe, expect, it, vi } from "vitest";
import type { ThemePreviewServerSelection } from "@/lib/storefront/service/theme-preview-server.factory";

vi.mock("@/lib/storefront/service/preview-session", () => ({
  previewSession: vi.fn(),
}));

import {
  expectedPreviewAccessOrigin,
  previewAccessOriginFor,
} from "./preview-access-sandbox";

const PREVIEW_ID = "0123456789abcdef0123456789abcdef";
const selection = (kind: "cloudflare-sandbox" | "local-sidecar") =>
  ({
    enabled: true,
    kind,
    previewHostname: "preview.example.test",
  }) as ThemePreviewServerSelection;

describe("where a preview will be framed, before it runs", () => {
  it.each([
    [
      "https://admin.example.test",
      `https://5173-${PREVIEW_ID}-token.preview.example.test/`,
    ],
    [
      "http://localhost:8787",
      `http://5173-${PREVIEW_ID}-token.preview.example.test:8787/`,
    ],
  ])("is the address its start answers with, for %s", (editor, sdkUrl) => {
    expect(
      expectedPreviewAccessOrigin(
        editor,
        PREVIEW_ID,
        selection("cloudflare-sandbox"),
      ),
    ).toBe(previewAccessOriginFor(sdkUrl, PREVIEW_ID, "preview.example.test"));
  });

  it("is not known where no container serves it", () => {
    const editor = "https://admin.example.test";
    expect(
      expectedPreviewAccessOrigin(
        editor,
        PREVIEW_ID,
        selection("local-sidecar"),
      ),
    ).toBeNull();
    expect(
      expectedPreviewAccessOrigin(editor, PREVIEW_ID, {
        enabled: false,
        reason: "x",
        message: "x",
      }),
    ).toBeNull();
  });
});
