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
      title="New secret"
      description="The value is stored encrypted. It can only be written, replaced or cleared, and only the last 4 characters are shown afterwards."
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
