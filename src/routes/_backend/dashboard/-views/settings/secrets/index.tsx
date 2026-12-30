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
import { Eye, EyeOff } from "lucide-react";
import { useCallback, useMemo } from "react";
import { useShallow } from "zustand/react/shallow";
import {
  SECRET_KIND_LABELS,
  secretReplaceFormFields,
} from "./config/secret-form-fields";
import {
  clearSecretAction,
  previewReadableSecretAction,
  replaceSecretAction,
} from "./secret-actions";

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
        header: "Name",
        className: "font-medium font-mono",
        cell: (row) => row.name,
      },
      {
        key: "kind",
        header: "Used by",
        cell: (row) => (
          <StatusBadge
            variant="plain"
            color={row.kind === "site" ? "blue" : "purple"}
          >
            {SECRET_KIND_LABELS[row.kind]}
            {row.previewReadable ? " + previews" : ""}
          </StatusBadge>
        ),
      },
      {
        key: "last4",
        header: "Value",
        cell: (row) => (
          <code aria-label={row.last4 ? `Ends in ${row.last4}` : "Set"}>
            {row.last4 ? `••••${row.last4}` : "••••"}
          </code>
        ),
      },
      {
        key: "updatedAt",
        header: "Last updated",
        cell: (row) => new Date(row.updatedAt).toLocaleString(),
      },
      {
        key: "updatedBy",
        header: "Updated by",
        cell: (row) => row.updatedBy.name ?? row.updatedBy.id,
      },
    ],
    [],
  );
  const rows = result?.success ? result.data.secrets : [];
  const replace = useCallback(
    (row: StorefrontSecretDTO) => {
      setInfoData({
        title: "Replace value",
        description: `Set a new value for ${row.name}. The old value is replaced and cannot be recovered.`,
        fields: secretReplaceFormFields(row),
        action: replaceSecretAction,
        confirmLabel: "Replace",
        onSuccess: invalidate,
      });
      setInfoOpen(true);
    },
    [invalidate, setInfoData, setInfoOpen],
  );
  const clear = useCallback(
    (row: StorefrontSecretDTO) => {
      setInfoData({
        title: "Clear secret",
        description: `Clear the value of ${row.name}? This cannot be undone; enter it again if you need it.`,
        fields: [
          { type: "hidden", name: "name", value: row.name },
          {
            type: "hidden",
            name: "expectedValueVersion",
            value: String(row.valueVersion),
          },
        ],
        action: clearSecretAction,
        confirmLabel: "Clear",
        confirmVariant: "destructive",
        onSuccess: invalidate,
      });
      setInfoOpen(true);
    },
    [invalidate, setInfoData, setInfoOpen],
  );
  const previews = useCallback(
    (row: StorefrontSecretDTO) => {
      const readable = !row.previewReadable;
      setInfoData({
        title: readable ? "Let previews read it" : "Hide from previews",
        description: readable
          ? `In Live Preview and Build Preview the site's code, and every package it uses, will be able to read ${row.name}. Needed only when the code signs requests with it or checks its format; otherwise attach it to a host in External hosts.`
          : `Previews started from now on give the site's code a placeholder for ${row.name}.`,
        fields: [
          { type: "hidden", name: "name", value: row.name },
          { type: "hidden", name: "readable", value: String(readable) },
          {
            type: "hidden",
            name: "expectedValueVersion",
            value: String(row.valueVersion),
          },
        ],
        action: previewReadableSecretAction,
        confirmLabel: readable ? "Let previews read it" : "Hide",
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
        label="Saved secrets"
        description="Keys of other services that Morph or the site connects to, such as Google or Cloudflare, stored encrypted. They can only be written, replaced or cleared, and only the last 4 characters are shown. In previews the site's code sees a placeholder for each, unless you let it read the value."
        headerActions={<CollectionCreateButton slug="secrets" scope="settings" />}
        columns={columns}
        rows={rows}
        getRowId={(row) => `${row.environment}:${row.name}`}
        isPending={isPending}
        errorMessage={result && !result.success ? result.message : null}
        onRetry={invalidate}
        emptyTitle="No secrets yet"
        emptyDescription="Add an API key the site or Morph needs, such as OPENAI_API_KEY."
        rowActions={(row) => [
          {
            label: "Replace value",
            icon: editActionIcon,
            onSelect: () => replace(row),
          },
          ...(row.kind === "site"
            ? [
                {
                  label: row.previewReadable
                    ? "Hide from previews"
                    : "Let previews read it",
                  icon: row.previewReadable ? (
                    <EyeOff className="size-4" />
                  ) : (
                    <Eye className="size-4" />
                  ),
                  onSelect: () => previews(row),
                },
              ]
            : []),
          {
            label: "Clear",
            icon: deleteActionIcon,
            destructive: true,
            onSelect: () => clear(row),
          },
        ]}
      />
    </div>
  );
}
