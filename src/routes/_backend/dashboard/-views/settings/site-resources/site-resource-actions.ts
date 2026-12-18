import type { AssetActionResult } from "@/lib/asset/action-result";
import type { FormField } from "@/lib/validations/form";
import {
  adoptSiteBinding,
  removeSiteBinding,
} from "@/server/storefront/storefront-site-bindings.serverFn";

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

export const adoptSiteResourceFormFields = (): FormField[] => [
  {
    type: "input",
    name: "bindingName",
    label: "Binding",
    placeholder: "AUTH_DB",
    description: "The binding name as the site's config declares it.",
    required: true,
    autoFocus: true,
  },
  {
    type: "select",
    name: "type",
    label: "Type",
    value: "d1",
    options: [
      { label: "D1 database", value: "d1" },
      { label: "R2 bucket", value: "r2" },
      { label: "KV namespace", value: "kv" },
    ],
  },
  {
    type: "input",
    name: "identifier",
    label: "Resource",
    placeholder: "Database id or name, bucket name, or namespace id",
    description:
      "An existing resource in this Cloudflare account. Morph's own resources are refused.",
    required: true,
  },
];

export const adoptSiteResourceAction = async ({ data }: { data: FormData }) =>
  result(
    await adoptSiteBinding({
      data: {
        bindingName: String(data.get("bindingName") ?? ""),
        type: String(data.get("type") ?? ""),
        identifier: String(data.get("identifier") ?? ""),
      },
    }),
  );

export const removeSiteBindingAction = async ({ data }: { data: FormData }) =>
  result(await removeSiteBinding({ data: { id: String(data.get("id") ?? "") } }));
