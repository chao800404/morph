import { storefrontSecretNameSchema } from "@/lib/validations/storefront-secret";
import { z } from "zod";

/** Client-safe input rules of Settings > External hosts. */
export const changeExternalHostInputSchema = z.object({
  /** A host or origin as typed; the server turns it into an exact origin. */
  host: z.string().trim().min(1, "Enter a host").max(2_048),
  /** `secrets` sets the ones an allowed host receives. */
  action: z.enum(["allow", "remove", "secrets"]),
  secretNames: z.array(storefrontSecretNameSchema).max(20).default([]),
  /** The version shown; null allows a host that was typed. */
  expectedVersion: z.number().int().positive().nullable(),
});
