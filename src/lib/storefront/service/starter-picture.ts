import { env } from "cloudflare:workers";

import { themeSourceStore } from "../storage/theme-storage.server";

/**
 * The picture the Starter's Documents and components show until the author
 * chooses one. They name it by address, so the site has to hold it: Morph's
 * own copy answers on the admin's hostname only.
 */
export const STARTER_PICTURE_URL =
  "/static/storefront/theme-preview-default.png";

type AssetsBinding = { fetch(request: Request): Promise<Response> };

/**
 * Puts that picture into a Theme whose workspace was just created, as a file
 * of its own `public/`, through the one binary write. The author may replace
 * or delete it like any other.
 *
 * Never fails the creation: without it a site works and shows no picture, so
 * a deployment without Morph's static files, or a write that is refused, is
 * only reported.
 */
export async function addStarterPicture(theme: {
  storefrontId: string;
  themeId: string;
  createdBy?: string;
}): Promise<void> {
  try {
    const assets = (env as { ASSETS?: AssetsBinding }).ASSETS;
    if (!assets) return;
    // The binding reads the path only; the host names nothing.
    const response = await assets.fetch(
      new Request(new URL(STARTER_PICTURE_URL, "https://assets.invalid")),
    );
    if (!response.ok)
      throw new Error(`Morph's copy answered ${response.status}`);
    const bytes = new Uint8Array(await response.arrayBuffer());
    const generation = await themeSourceStore.getSourceGeneration(
      theme.storefrontId,
      theme.themeId,
    );
    if (generation === null) return;
    await themeSourceStore.saveBinaryFile(
      theme.storefrontId,
      theme.themeId,
      { path: `public${STARTER_PICTURE_URL}`, bytes, expectMissing: true },
      {
        expectedSourceGeneration: generation,
        ...(theme.createdBy ? { createdBy: theme.createdBy } : {}),
      },
    );
  } catch (error) {
    console.warn("The Starter's picture was not added to a new site:", error);
  }
}
