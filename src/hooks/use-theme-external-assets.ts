import { useEffect, useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";

import {
  acquireThemeExternalAssets,
  inspectThemeExternalAssets,
} from "@/server/storefront/storefront-theme-external-assets.serverFn";

export const externalAssetsQueryKey = (storefrontId: string, themeId: string) =>
  ["editor-theme-external-assets", storefrontId, themeId] as const;

/**
 * The external images and fonts a Theme's pages cannot be made without, and
 * the author's confirmation to save them. Only they confirm it.
 */
export function useThemeExternalAssets({
  storefrontId,
  themeId,
  enabled,
  onSaved,
}: {
  storefrontId: string;
  themeId: string;
  enabled: boolean;
  onSaved?: () => void;
}) {
  const queryClient = useQueryClient();
  const [additionalOrigins, setAdditionalOrigins] = useState<string[]>([]);
  const [actionError, setActionError] = useState<string | null>(null);

  useEffect(() => {
    if (!enabled) {
      setAdditionalOrigins([]);
      setActionError(null);
    }
  }, [enabled]);

  const inspectQuery = useQuery({
    queryKey: externalAssetsQueryKey(storefrontId, themeId),
    queryFn: () =>
      inspectThemeExternalAssets({ data: { storefrontId, themeId } }),
    enabled,
    staleTime: 0,
    retry: false,
  });

  const inspection =
    inspectQuery.data?.success && inspectQuery.data.data
      ? inspectQuery.data.data
      : null;

  const approvedOrigins = useMemo(() => {
    const merged = new Set<string>(inspection?.requiredOrigins ?? []);
    for (const o of additionalOrigins) merged.add(o);
    return [...merged].sort();
  }, [inspection?.requiredOrigins, additionalOrigins]);

  const acquireMutation = useMutation({
    mutationFn: async (mode: "confirm_missing" | "refresh_all") => {
      if (!inspection) {
        throw new Error("Please wait for the asset check to finish.");
      }
      return acquireThemeExternalAssets({
        data: {
          storefrontId,
          themeId,
          expectedSourceGeneration: inspection.sourceGeneration,
          approvedOrigins,
          mode,
        },
      });
    },
    onSuccess: (res, mode) => {
      if (!res.success || !res.data) {
        setActionError(res.message || "Could not save external assets.");
        // What was refused may be out of date: show what there is to confirm now.
        void queryClient.invalidateQueries({
          queryKey: externalAssetsQueryKey(storefrontId, themeId),
        });
        return;
      }
      const data = res.data;
      if (data.status === "needs_additional_origins") {
        setAdditionalOrigins((prev) => [
          ...new Set([...prev, ...data.pendingOrigins]),
        ]);
        setActionError(
          `These fonts also load files from ${data.pendingOrigins.join(", ")}. Confirm again to include those files.`,
        );
        return;
      }
      setActionError(null);
      setAdditionalOrigins([]);
      // The version is saved: the lists behind the dialog refresh on their own.
      void queryClient.invalidateQueries({
        queryKey: externalAssetsQueryKey(storefrontId, themeId),
      });
      void queryClient.invalidateQueries({
        queryKey: ["storefront-theme-files", storefrontId, themeId],
      });
      void queryClient.invalidateQueries({
        queryKey: ["storefront-theme-revisions", storefrontId, themeId],
      });
      if (data.status === "updated") {
        const verb = mode === "refresh_all" ? "Refreshed" : "Saved";
        toast.success(
          `${verb} external assets into version #${data.revisionNumber}.`,
        );
      } else {
        toast.success("Cached external assets are already up to date.");
      }
      onSaved?.();
    },
    onError: (err) => {
      setActionError(
        err instanceof Error
          ? err.message
          : "Could not save external assets. Try again.",
      );
    },
  });

  const busy = acquireMutation.isPending;
  const hasNew =
    (inspection?.newCount ?? 0) > 0 || additionalOrigins.length > 0;

  return {
    inspectQuery,
    inspection,
    additionalOrigins,
    approvedOrigins,
    actionError,
    acquireMutation,
    busy,
    hasNew,
  };
}
