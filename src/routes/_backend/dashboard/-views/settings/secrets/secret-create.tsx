import {
  RouteFormPage,
  useRouteModalClose,
} from "@/components/dialog/route-form-modal";
import { storefrontSecretQueries } from "@queries/storefront-secret.queries";
import { useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { secretCreateFormFields } from "./config/secret-form-fields";
import { createSecretAction } from "./secret-actions";

export default function SecretCreate() {
  const client = useQueryClient();
  const close = useRouteModalClose();
  return (
    <RouteFormPage
      title="新增私密金鑰"
      description="值會加密保存，只能寫入、更換或清除，之後畫面上只顯示最後 4 碼。"
      fields={secretCreateFormFields()}
      action={async (state, form) => {
        const value = await createSecretAction(state, form);
        if (value.success) {
          await client.invalidateQueries({
            queryKey: storefrontSecretQueries.all(),
          });
          toast.success(value.message);
          close();
        }
        return value;
      }}
    />
  );
}
