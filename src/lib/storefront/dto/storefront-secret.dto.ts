import type {
  StorefrontSecretEnvironment,
  StorefrontSecretKind,
} from "@/db/storefront-secret.schema";

/**
 * What the admin may know about a stored secret.
 *
 * Never the value, its ciphertext, its IV or its key version: the vault is
 * write-only from the dashboard. `last4` is null for a value shorter than
 * eight characters, where four characters would be half of it.
 */
export interface StorefrontSecretDTO {
  name: string;
  environment: StorefrontSecretEnvironment;
  kind: StorefrontSecretKind;
  last4: string | null;
  /** Whether previews hand the value itself to the site's code. */
  previewReadable: boolean;
  /** OCC basis for replace and clear. */
  valueVersion: number;
  updatedAt: string;
  updatedBy: { id: string; name: string | null };
}

/** The DTO's keys, stated once so a test can pin that nothing else is added. */
export const STOREFRONT_SECRET_DTO_KEYS = [
  "name",
  "environment",
  "kind",
  "last4",
  "previewReadable",
  "valueVersion",
  "updatedAt",
  "updatedBy",
] as const satisfies ReadonlyArray<keyof StorefrontSecretDTO>;

export const toStorefrontSecretDTO = (row: {
  name: string;
  environment: StorefrontSecretEnvironment;
  kind: StorefrontSecretKind;
  last4: string | null;
  previewReadable: boolean;
  valueVersion: number;
  updatedAt: string;
  updatedBy: string;
  updatedByName: string | null;
}): StorefrontSecretDTO => ({
  name: row.name,
  environment: row.environment,
  kind: row.kind,
  last4: row.last4,
  previewReadable: row.previewReadable,
  valueVersion: row.valueVersion,
  updatedAt: row.updatedAt,
  updatedBy: { id: row.updatedBy, name: row.updatedByName },
});
