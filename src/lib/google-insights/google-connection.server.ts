import {
  listStorefrontSecrets,
  readSecretForPlatform,
  setStorefrontSecretValue,
} from "@/lib/storefront/secrets/storefront-secrets.server";
import { z } from "zod";
import { feedSettingsSchema } from "../google-ads/google-merchant";
import { GOOGLE_CONNECTION_NAME } from "./google-insights";

/**
 * The merchant's OAuth client and the connected account's permission, kept as
 * one value of the secrets vault: a permission belongs to the client it was
 * given to, so the two are never saved apart.
 */
const connectionSchema = z.object({
  account: z
    .object({
      refreshToken: z.string().min(1),
      email: z.string(),
      subject: z.string().optional(),
      /** Whether it may create properties and key events. */
      canEdit: z.boolean().optional(),
      /** Whether it may manage Google Ads. */
      canAdvertise: z.boolean().optional(),
      /** Whether it may manage Merchant Center. */
      canSell: z.boolean().optional(),
      /** Whether it may add the site to Search Console. */
      canAddSite: z.boolean().optional(),
    })
    .nullable(),
  /** The Google Ads account to advertise with. */
  ads: z
    .object({
      customerId: z.string(),
      managerId: z.string().nullable(),
      name: z.string(),
      currency: z.string(),
    })
    .optional(),
  /** Where the shop's products are sent. */
  feed: feedSettingsSchema.extend({ dataSource: z.string() }).optional(),
  clientSecret: z.string().min(1),
  // Last, so the four characters the vault shows are of nothing secret.
  clientId: z.string().min(1),
});
export type GoogleConnection = z.infer<typeof connectionSchema>;

const ENVIRONMENT = "publish";

export async function readGoogleConnection(
  storefrontId: string,
): Promise<GoogleConnection | null> {
  const text = await readSecretForPlatform(
    storefrontId,
    ENVIRONMENT,
    GOOGLE_CONNECTION_NAME,
  );
  if (!text) return null;
  try {
    return connectionSchema.parse(JSON.parse(text));
  } catch {
    // Replaced by hand in the vault: set up again.
    return null;
  }
}

/**
 * Changes the connection. The version is read before the value, so a change
 * someone else makes meanwhile refuses this one instead of being lost.
 */
export async function changeGoogleConnection(
  args: { storefrontId: string; actorId: string },
  change: (
    current: GoogleConnection | null,
  ) => GoogleConnection | Promise<GoogleConnection>,
): Promise<void> {
  const secrets = await listStorefrontSecrets(args.storefrontId, ENVIRONMENT);
  const saved = secrets.find((entry) => entry.name === GOOGLE_CONNECTION_NAME);
  const { account, ads, feed, clientSecret, clientId } = await change(
    await readGoogleConnection(args.storefrontId),
  );
  await setStorefrontSecretValue({
    ...args,
    input: {
      name: GOOGLE_CONNECTION_NAME,
      environment: ENVIRONMENT,
      kind: "platform",
      value: JSON.stringify({ account, ads, feed, clientSecret, clientId }),
      expectedValueVersion: saved?.valueVersion ?? null,
    },
  });
}
