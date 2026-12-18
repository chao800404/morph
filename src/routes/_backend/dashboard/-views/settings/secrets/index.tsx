import { SiteSecretRedeployNotice } from "@/components/storefront/site-secret-redeploy-notice";
import { StatusBadge } from "@/components/ui/status-badge";
import type { StorefrontSecretDTO } from "@/lib/storefront/dto/storefront-secret.dto";
import {
  CollectionCreateButton,
  DataTableCard,
  deleteActionIcon,
  editActionIcon,
  type DataTableColumn,
} from "@/routes/_backend/dashboard/-components/data-table-card";
import { useInfoStore } from "@/routes/_backend/dashboard/-views/features/global-info/use-info-store";
import { storefrontSecretQueries } from "@queries/storefront-secret.queries";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useMemo } from "react";
import { useShallow } from "zustand/react/shallow";
import {
  SECRET_KIND_LABELS,
  secretReplaceFormFields,
} from "./config/secret-form-fields";
import { clearSecretAction, replaceSecretAction } from "./secret-actions";

/**
 * Settings > 私密金鑰. Write-only: the list shows a name, its last four
 * characters, when and by whom it was last changed — never the value.
 */
export default function Secrets() {
  const client = useQueryClient();
  const { data: result, isPending } = useQuery(storefrontSecretQueries.list());
  const { setInfoData, setInfoOpen } = useInfoStore(
    useShallow((state) => ({
      setInfoData: state.setInfoData,
      setInfoOpen: state.setOpen,
    })),
  );
  const invalidate = useCallback(
    () =>
      void client.invalidateQueries({
        queryKey: storefrontSecretQueries.all(),
      }),
    [client],
  );
  const columns = useMemo<DataTableColumn<StorefrontSecretDTO>[]>(
    () => [
      {
        key: "name",
        header: "名稱",
        className: "font-medium font-mono",
        cell: (row) => row.name,
      },
      {
        key: "kind",
        header: "用途",
        cell: (row) => (
          <StatusBadge
            variant="plain"
            color={row.kind === "site" ? "blue" : "purple"}
          >
            {SECRET_KIND_LABELS[row.kind]}
          </StatusBadge>
        ),
      },
      {
        key: "last4",
        header: "值",
        cell: (row) => (
          <code aria-label={row.last4 ? `結尾為 ${row.last4}` : "已設定"}>
            {row.last4 ? `••••${row.last4}` : "••••"}
          </code>
        ),
      },
      {
        key: "updatedAt",
        header: "最後更新",
        cell: (row) => new Date(row.updatedAt).toLocaleString(),
      },
      {
        key: "updatedBy",
        header: "更新者",
        cell: (row) => row.updatedBy.name ?? row.updatedBy.id,
      },
    ],
    [],
  );
  const rows = result?.success ? result.data.secrets : [];
  const replace = useCallback(
    (row: StorefrontSecretDTO) => {
      setInfoData({
        title: "更換值",
        description: `替 ${row.name} 設定新的值。舊的值會被取代，無法復原。`,
        fields: secretReplaceFormFields(row),
        action: replaceSecretAction,
        confirmLabel: "更換",
        onSuccess: invalidate,
      });
      setInfoOpen(true);
    },
    [invalidate, setInfoData, setInfoOpen],
  );
  const clear = useCallback(
    (row: StorefrontSecretDTO) => {
      setInfoData({
        title: "清除私密金鑰",
        description: `清除 ${row.name} 的值？清除後無法復原，需要時請重新輸入。`,
        fields: [
          { type: "hidden", name: "name", value: row.name },
          {
            type: "hidden",
            name: "expectedValueVersion",
            value: String(row.valueVersion),
          },
        ],
        action: clearSecretAction,
        confirmLabel: "清除",
        confirmVariant: "destructive",
        onSuccess: invalidate,
      });
      setInfoOpen(true);
    },
    [invalidate, setInfoData, setInfoOpen],
  );
  return (
    <div className="space-y-4">
      {/* The live site still runs older values of secrets it declares. */}
      <SiteSecretRedeployNotice />
      <DataTableCard
        label="私密金鑰"
        description="API 金鑰等私密值加密保存在這裡，只能寫入、更換或清除，畫面上只顯示最後 4 碼。預覽不會取得任何私密金鑰。"
        headerActions={<CollectionCreateButton slug="secrets" scope="settings" />}
        columns={columns}
        rows={rows}
        getRowId={(row) => `${row.environment}:${row.name}`}
        isPending={isPending}
        errorMessage={result && !result.success ? result.message : null}
        onRetry={invalidate}
        emptyTitle="尚未設定私密金鑰"
        emptyDescription="新增網站或 Morph 需要的 API 金鑰，例如 OPENAI_API_KEY。"
        rowActions={(row) => [
          {
            label: "更換值",
            icon: editActionIcon,
            onSelect: () => replace(row),
          },
          {
            label: "清除",
            icon: deleteActionIcon,
            destructive: true,
            onSelect: () => clear(row),
          },
        ]}
      />
    </div>
  );
}
