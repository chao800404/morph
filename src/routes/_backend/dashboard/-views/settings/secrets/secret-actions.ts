import type { AssetActionResult } from "@/lib/asset/action-result";
import {
  clearStorefrontSecretFn,
  setSecretPreviewReadableFn,
  setStorefrontSecretFn,
} from "@/server/storefront/storefront-secrets.serverFn";

const result = (value: {
  success: boolean;
  message: string;
  errors?: Partial<Record<string, string[]>>;
}): AssetActionResult => ({
  success: value.success,
  message: value.message,
  errors: value.errors
    ? Object.fromEntries(
        Object.entries(value.errors).filter(
          (entry): entry is [string, string[]] => Boolean(entry[1]),
        ),
      )
    : undefined,
});

/** The OCC basis a form carries: empty when adding, the version when replacing. */
const expectedVersionOf = (data: FormData): number | null => {
  const raw = String(data.get("expectedValueVersion") ?? "");
  // A malformed value becomes NaN, which the server's validation refuses.
  return raw === "" ? null : Number(raw);
};

const kindOf = (data: FormData) =>
  String(data.get("kind") ?? "site") === "platform" ? "platform" : "site";

export const createSecretAction = async (_: unknown, data: FormData) =>
  result(
    await setStorefrontSecretFn({
      data: {
        name: String(data.get("name") ?? "").trim(),
        kind: kindOf(data),
        value: String(data.get("value") ?? ""),
        environment: "publish",
        expectedValueVersion: null,
      },
    }),
  );

export const replaceSecretAction = async ({ data }: { data: FormData }) =>
  result(
    await setStorefrontSecretFn({
      data: {
        name: String(data.get("name") ?? ""),
        kind: kindOf(data),
        value: String(data.get("value") ?? ""),
        environment: "publish",
        expectedValueVersion: expectedVersionOf(data),
      },
    }),
  );

export const clearSecretAction = async ({ data }: { data: FormData }) =>
  result(
    await clearStorefrontSecretFn({
      data: {
        name: String(data.get("name") ?? ""),
        environment: "publish",
        expectedValueVersion: Number(data.get("expectedValueVersion") ?? ""),
      },
    }),
  );

export const previewReadableSecretAction = async ({
  data,
}: {
  data: FormData;
}) =>
  result(
    await setSecretPreviewReadableFn({
      data: {
        name: String(data.get("name") ?? ""),
        readable: data.get("readable") === "true",
        expectedValueVersion: Number(data.get("expectedValueVersion") ?? ""),
      },
    }),
  );
