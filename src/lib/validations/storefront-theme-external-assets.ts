import { z } from "zod";

export const inspectThemeExternalAssetsInputSchema = z.object({
  storefrontId: z.string().min(1).max(128),
  themeId: z.string().min(1).max(128),
});

export const acquireThemeExternalAssetsInputSchema = z.object({
  storefrontId: z.string().min(1).max(128),
  themeId: z.string().min(1).max(128),
  expectedSourceGeneration: z.number().int().nonnegative(),
  approvedOrigins: z
    .array(
      z
        .string()
        .min(8)
        .max(256)
        .refine((raw) => {
          try {
            const u = new URL(raw);
            return u.protocol === "https:" && u.origin === raw;
          } catch {
            return false;
          }
        }, "Each approved origin must be an exact https:// origin."),
    )
    .min(1)
    .max(20),
  mode: z.enum(["confirm_missing", "refresh_all"]).default("confirm_missing"),
});

export type InspectThemeExternalAssetsInput = z.infer<
  typeof inspectThemeExternalAssetsInputSchema
>;
export type AcquireThemeExternalAssetsInput = z.infer<
  typeof acquireThemeExternalAssetsInputSchema
>;
