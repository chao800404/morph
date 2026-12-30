import { beforeEach, describe, expect, it, vi } from "vitest";

const RELEASE_ID = "11111111-1111-4111-8111-111111111111";
const STOREFRONT_ID = "22222222-2222-4222-8222-222222222222";

const { bindings, capture, findActive, setReleasePreview } = vi.hoisted(() => ({
  bindings: { R2_BUCKET: { put: vi.fn() } },
  capture: vi.fn(),
  findActive: vi.fn(),
  setReleasePreview: vi.fn(),
}));

vi.mock("cloudflare:workers", () => ({ env: bindings }));
vi.mock("@/lib/storefront/dal/storefront.dal", () => ({
  storefrontDal: { findActive },
}));
vi.mock("@/lib/storefront/dal/storefront-release.dal", () => ({
  storefrontReleaseDal: { setReleasePreview },
}));
vi.mock("@/lib/storefront/service/browser-run-screenshot.service", () => ({
  createBrowserRunScreenshotter: () => ({ capture }),
}));

const { runReleasePreviewCapture } = await import("./release-preview-capture");

const run = () =>
  runReleasePreviewCapture({
    storefrontId: STOREFRONT_ID,
    releaseId: RELEASE_ID,
  });

describe("runReleasePreviewCapture", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    capture.mockResolvedValue({
      desktop: new Uint8Array([1]),
      mobile: new Uint8Array([2]),
    });
  });

  it("photographs the storefront's own domain and stores both pictures", async () => {
    findActive.mockResolvedValue({
      domain: "shop.example.com",
      activeReleaseId: RELEASE_ID,
    });

    await run();

    expect(capture.mock.calls[0][0].url).toBe("https://shop.example.com/");
    expect(bindings.R2_BUCKET.put.mock.calls.map(([key]) => key)).toEqual([
      `storefront-release-previews/${RELEASE_ID}/desktop.webp`,
      `storefront-release-previews/${RELEASE_ID}/mobile.webp`,
    ]);
    expect(setReleasePreview).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["the storefront has no domain", { domain: null, activeReleaseId: RELEASE_ID }],
    [
      "a newer release has gone live",
      { domain: "shop.example.com", activeReleaseId: "another" },
    ],
  ])("spends no browser time when %s", async (_case, storefront) => {
    findActive.mockResolvedValue(storefront);

    await run();

    expect(capture).not.toHaveBeenCalled();
    expect(setReleasePreview).not.toHaveBeenCalled();
  });
});
