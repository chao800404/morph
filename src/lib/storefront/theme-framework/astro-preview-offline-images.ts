import type { ThemeExternalAssetManifestEntry } from "../external-assets/external-asset-types";

type Image = Pick<
  ThemeExternalAssetManifestEntry,
  "requestUrl" | "finalUrl" | "digest" | "mimeType"
>;

// Embedded in the Node integration. workerd cannot see the Node fetch
// preload, but the adapter can transform a local image via ASSETS.fetch.
export function createOfflineImageHandler(
  images: Image[],
  allowed: (url: string) => boolean,
  read: (source: string, digest: string) => Response,
) {
  const paths = new Map<string, string>();
  const sources = new Map<string, Image>();
  for (const image of images) {
    if (
      ![
        "image/jpeg",
        "image/png",
        "image/webp",
        "image/avif",
        "image/gif",
      ].includes(image.mimeType)
    )
      continue;
    if (!allowed(image.requestUrl) || !allowed(image.finalUrl)) continue;
    const local = "/__morph_preview_image/" + image.digest;
    paths.set(image.requestUrl, local);
    sources.set(local, image);
  }

  return async function offlineImages(
    req: { method?: string; url?: string; originalUrl?: string },
    res: Pick<import("node:http").ServerResponse, "writeHead" | "end">,
    next: () => void,
  ) {
    if (req.method !== "GET" || !req.url) return next();
    if (req.url.startsWith("/_image?")) {
      const url = new URL(req.url, "http://localhost");
      const href = paths.get(url.searchParams.get("href") ?? "");
      if (href) {
        url.searchParams.set("href", href);
        // Cloudflare Vite restores originalUrl before forwarding to workerd.
        req.originalUrl = req.url = url.pathname + url.search;
      }
      return next();
    }
    const image = sources.get(req.url);
    if (!image) return next();
    try {
      const cached = read(image.requestUrl, image.digest);
      const bytes = Buffer.from(await cached.arrayBuffer());
      res.writeHead(200, {
        "Content-Type": image.mimeType,
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
        "Content-Security-Policy": "default-src 'none'; sandbox",
      });
      res.end(bytes);
    } catch {
      res.writeHead(502);
      res.end();
    }
  };
}
