import { z } from "zod";

export const inspectThemeCloudflareSetupInputSchema = z.object({
  storefrontId: z.string().min(1).max(128),
  themeId: z.string().min(1).max(128),
});

export const applyThemeCloudflareSetupInputSchema =
  inspectThemeCloudflareSetupInputSchema.extend({
    expectedSourceGeneration: z.number().int().nonnegative(),
    /** The plan the author was shown and said yes to. */
    planDigest: z.string().regex(/^[0-9a-f]{64}$/),
  });
