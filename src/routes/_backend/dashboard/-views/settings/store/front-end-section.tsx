import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  EditCard,
  type EditCardField,
} from "@/routes/_backend/dashboard/-components/edit-card/edit-card";
import {
  deleteFrontEnd,
  restoreFrontEnd,
} from "@/server/storefront/front-end.serverFn";
import { storeSetupQueries } from "@queries/store-setup.queries";
import { storefrontQueries } from "@queries/storefront.queries";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { RotateCcw, Trash2 } from "lucide-react";
import { useState, type FormEvent } from "react";
import { toast } from "sonner";

const FRAMEWORKS: Record<string, string> = { astro: "Astro" };
const frameworkName = (framework: string | null) =>
  FRAMEWORKS[framework ?? ""] ?? "TanStack Start";

type Asked = { kind: "delete" } | { kind: "restore"; themeId: string };

/** Settings > Store, for the administrator only: the site's front end. */
export function FrontEndSection() {
  const site = useQuery(storefrontQueries.detail()).data;
  const storefront = site?.success ? site.data : null;
  const deleted = useQuery({
    ...storefrontQueries.deletedFrontEnds(storefront?.id ?? ""),
    enabled: Boolean(storefront),
  });
  const [asked, setAsked] = useState<Asked | null>(null);
  if (!storefront?.activeThemeId) return null;

  const backups = deleted.data?.success ? deleted.data.data : [];
  const fields: EditCardField[] = [
    {
      key: "delete",
      label: "Delete front end",
      displayValue: (
        <Button
          type="button"
          variant="destructive"
          size="sm"
          onClick={() => setAsked({ kind: "delete" })}
        >
          <Trash2 />
          Delete
        </Button>
      ),
    },
    ...backups.map((backup) => ({
      key: backup.themeId,
      label: `Deleted ${new Date(backup.deletedAt).toLocaleString()} · ${frameworkName(backup.framework)}`,
      displayValue: (
        <Button
          type="button"
          variant="outline"
          size="sm"
          onClick={() => setAsked({ kind: "restore", themeId: backup.themeId })}
        >
          <RotateCcw />
          Restore
        </Button>
      ),
    })),
  ];

  return (
    <>
      <EditCard
        id="store-front-end"
        title="Front end"
        description="Your site's code, pages and styles. Delete it to start again from a template or from other code."
        fields={fields}
      />
      <AlertDialog
        open={asked !== null}
        onOpenChange={(open) => {
          if (!open) setAsked(null);
        }}
      >
        {asked ? (
          <ConfirmDialog
            asked={asked}
            storefrontId={storefront.id}
            themeId={storefront.activeThemeId}
            onDone={() => setAsked(null)}
          />
        ) : null}
      </AlertDialog>
    </>
  );
}

function ConfirmDialog({
  asked,
  storefrontId,
  themeId,
  onDone,
}: {
  asked: Asked;
  storefrontId: string;
  themeId: string;
  onDone: () => void;
}) {
  const queryClient = useQueryClient();
  const [password, setPassword] = useState("");
  const [problem, setProblem] = useState<string | null>(null);
  const deletes = asked.kind === "delete";
  const change = useMutation({
    mutationFn: () =>
      asked.kind === "delete"
        ? deleteFrontEnd({ data: { storefrontId, themeId, password } })
        : restoreFrontEnd({
            data: {
              storefrontId,
              themeId,
              restoreThemeId: asked.themeId,
              password,
            },
          }),
    onSuccess: async (result) => {
      if (!result.success) {
        setPassword("");
        setProblem(result.message);
        return;
      }
      toast.success(result.message);
      onDone();
      // After a delete, the dashboard opens with where the new site comes from.
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: storefrontQueries.all() }),
        queryClient.invalidateQueries({ queryKey: storeSetupQueries.all() }),
      ]);
    },
    onError: () => setProblem("This did not work. Try again."),
  });
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (!password || change.isPending) return;
    setProblem(null);
    change.mutate();
  };

  return (
    <AlertDialogContent>
      <AlertDialogHeader>
        <AlertDialogTitle>
          {deletes ? "Delete the front end?" : "Restore this front end?"}
        </AlertDialogTitle>
        <AlertDialogDescription>
          {deletes
            ? "This removes the code, pages, styles, site files, drafts, comments and site content entries."
            : "This front end takes the place of the one you have now, which is kept as a deleted one."}
        </AlertDialogDescription>
      </AlertDialogHeader>
      <ul className="list-disc space-y-1 pl-5 text-sm text-muted-foreground">
        {deletes ? (
          <li>
            Products, orders, customers, media, domains, secrets and connected
            databases stay.
          </li>
        ) : null}
        <li>The site that is live stays online until you publish.</li>
        {deletes ? <li>You can restore it here later.</li> : null}
      </ul>
      <form onSubmit={submit} className="space-y-2">
        <Label htmlFor="front-end-password">Your password</Label>
        <Input
          id="front-end-password"
          type="password"
          required
          autoFocus
          autoComplete="current-password"
          value={password}
          disabled={change.isPending}
          aria-invalid={problem ? true : undefined}
          aria-describedby={problem ? "front-end-problem" : undefined}
          onChange={(event) => setPassword(event.target.value)}
        />
        {problem ? (
          <p
            id="front-end-problem"
            role="alert"
            className="text-sm text-destructive"
          >
            {problem}
          </p>
        ) : null}
        <AlertDialogFooter className="mt-6">
          <AlertDialogCancel disabled={change.isPending}>
            Cancel
          </AlertDialogCancel>
          <Button
            type="submit"
            variant={deletes ? "destructive" : "default"}
            disabled={!password || change.isPending}
          >
            {change.isPending ? "Working…" : deletes ? "Delete" : "Restore"}
          </Button>
        </AlertDialogFooter>
      </form>
    </AlertDialogContent>
  );
}
