import type { FormField } from "@/lib/validations/form";

/** What each kind is for, as the admin reads it. */
export const SECRET_KIND_LABELS = {
  site: "Used by the site",
  platform: "Used by Morph",
  "morph-server-key": "Morph server key",
} as const;

const valueField = (label: string): FormField => ({
  type: "input",
  inputType: "password",
  name: "value",
  label,
  description:
    "It cannot be read again after saving; only the last 4 characters are shown. Previews (Live Preview, Build Preview) never receive any secret.",
  required: true,
  placeholder: "Paste the key",
});

/** The add form: a new name, who it is for, and the value. */
export const secretCreateFormFields = (): FormField[] => [
  {
    type: "input",
    name: "name",
    label: "Name",
    description:
      "Uppercase letters, digits and underscores, such as OPENAI_API_KEY. Names starting with MORPH_ are reserved for Morph.",
    required: true,
    autoFocus: true,
    placeholder: "OPENAI_API_KEY",
    inputClassName: "font-mono",
    defaultValue: "",
  },
  {
    type: "select",
    name: "kind",
    label: "Used by",
    value: "site",
    options: [
      { value: "site", label: SECRET_KIND_LABELS.site },
      { value: "platform", label: SECRET_KIND_LABELS.platform },
    ],
  },
  valueField("Value"),
];

/** Replacing a value: the name and kind stay, the version is the OCC basis. */
export const secretReplaceFormFields = (row: {
  name: string;
  kind: string;
  valueVersion: number;
}): FormField[] => [
  { type: "hidden", name: "name", value: row.name },
  { type: "hidden", name: "kind", value: row.kind },
  {
    type: "hidden",
    name: "expectedValueVersion",
    value: String(row.valueVersion),
  },
  valueField("New value"),
];
