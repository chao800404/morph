import { getDb } from "@/db";
import { storefrontThemeRouteManifests } from "@/db/storefront.schema";
import { ROUTE_MANIFEST_MAX_BYTES } from "@/lib/storefront/theme-framework/route-manifest";
import type { ThemeFrameworkId } from "@/lib/storefront/theme-framework/theme-framework.types";

/**
 * Route manifests a Theme's Live Preview recorded (storefront.schema.ts,
 * `storefrontThemeRouteManifests`).
 *
 * Write-only for now: the preview Host stores what it accepted, in shadow
 * mode, and no consumer reads a row. The caller has already judged the
 * manifest against Core's own digest, config and generator version
 * (`judgeStartRouteManifest`); this stores it under that digest.
 */
export const storefrontThemeRouteManifestDal = {
  /**
   * One row per Theme and input digest. A later capture of the same route
   * files replaces the earlier one: both were accepted for the same key, and
   * the later one is the one the running preview produced.
   */
  async upsert(input: {
    themeId: string;
    inputDigest: string;
    framework: ThemeFrameworkId;
    generatorVersion: string;
    manifestJson: string;
  }): Promise<void> {
    if (
      new TextEncoder().encode(input.manifestJson).length >
      ROUTE_MANIFEST_MAX_BYTES
    ) {
      throw new Error(
        `ROUTE_MANIFEST_TOO_LARGE: a route manifest is at most ${ROUTE_MANIFEST_MAX_BYTES} bytes.`,
      );
    }
    const db = await getDb();
    const createdAt = new Date().toISOString();
    await db
      .insert(storefrontThemeRouteManifests)
      .values({
        themeId: input.themeId,
        inputDigest: input.inputDigest,
        framework: input.framework,
        generatorVersion: input.generatorVersion,
        manifestJson: input.manifestJson,
        createdAt,
      })
      .onConflictDoUpdate({
        target: [
          storefrontThemeRouteManifests.themeId,
          storefrontThemeRouteManifests.inputDigest,
        ],
        set: {
          framework: input.framework,
          generatorVersion: input.generatorVersion,
          manifestJson: input.manifestJson,
          createdAt,
        },
      });
  },
};
