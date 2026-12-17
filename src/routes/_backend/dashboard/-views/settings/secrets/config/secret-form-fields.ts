import type { FormField } from "@/lib/validations/form";

/** What each kind is for, as the admin reads it. */
export const SECRET_KIND_LABELS = {
  site: "網站使用",
  platform: "Morph 平台使用",
  "morph-server-key": "Morph 伺服器金鑰",
} as const;

const valueField = (label: string): FormField => ({
  type: "input",
  inputType: "password",
  name: "value",
  label,
  description:
    "儲存後無法再查看，只會顯示最後 4 碼。預覽（Live Preview、Build Preview）不會取得任何私密金鑰。",
  required: true,
  placeholder: "貼上金鑰",
});

/** The add form: a new name, who it is for, and the value. */
export const secretCreateFormFields = (): FormField[] => [
  {
    type: "input",
    name: "name",
    label: "名稱",
    description:
      "大寫英文字母、數字與底線，例如 OPENAI_API_KEY。MORPH_ 開頭的名稱保留給 Morph。",
    required: true,
    autoFocus: true,
    placeholder: "OPENAI_API_KEY",
    inputClassName: "font-mono",
    defaultValue: "",
  },
  {
    type: "select",
    name: "kind",
    label: "用途",
    value: "site",
    options: [
      { value: "site", label: SECRET_KIND_LABELS.site },
      { value: "platform", label: SECRET_KIND_LABELS.platform },
    ],
  },
  valueField("值"),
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
  valueField("新的值"),
];
