import {
  savePreviewViteCache,
  type PreviewViteCacheSavePlan,
} from "@/lib/storefront/compiler/preview-vite-cache";
import { r2PreviewViteCacheStore } from "@/lib/storefront/compiler/r2-preview-vite-cache-store";

/** After the first page asked for what it needs, and its bundling settled. */
export const PREVIEW_VITE_CACHE_SAVE_DELAY_MS = 25_000;

/**
 * Keeps the Vite cache of the dev server that just started, for this
 * preview's next cold start (preview-vite-cache.ts), for either container
 * class. Kept in memory only: a save this object loses is made by a later
 * start.
 */
export class PreviewViteCacheSaver {
  /** The cache save that is due or running; a newer start replaces it. */
  private due: PreviewViteCacheSavePlan | null = null;

  constructor(
    private readonly session: Parameters<typeof savePreviewViteCache>[0],
    private readonly container: Readonly<{
      bucket: () => R2Bucket | undefined;
      running: () => boolean;
    }>,
  ) {}

  cancel(): void {
    this.due = null;
  }

  async save(plan: PreviewViteCacheSavePlan): Promise<void> {
    this.due = plan;
    await new Promise((resolve) =>
      setTimeout(resolve, PREVIEW_VITE_CACHE_SAVE_DELAY_MS),
    );
    const bucket = this.container.bucket();
    const wanted = () => this.due === plan && this.container.running();
    if (!bucket || !wanted()) return;
    const startedAt = Date.now();
    const result = await savePreviewViteCache(
      this.session,
      r2PreviewViteCacheStore(bucket),
      plan,
      { wanted },
    ).catch((error: unknown) => ({
      outcome: "failed",
      reason: String(error).slice(0, 200),
    }));
    if (this.due === plan) this.due = null;
    console.info(
      JSON.stringify({
        scope: "storefront.theme.preview.vite-cache",
        action: "save",
        ...result,
        ms: Date.now() - startedAt,
      }),
    );
  }
}
