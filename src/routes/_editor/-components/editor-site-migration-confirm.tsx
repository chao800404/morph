import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";

/** What a publish refused with SITE_MIGRATION_CONFIRM_REQUIRED carries. */
export type SiteMigrationConfirmRequest = Readonly<{
  message: string;
  confirmToken: string;
  destructive: readonly {
    bindingName: string;
    file: string;
    statements: readonly { statement: string; keyword: string }[];
  }[];
}>;

/**
 * Reads a failed publish result as a request for the owner's confirmation of
 * destructive site migrations, or null when it is anything else.
 */
export function siteMigrationConfirmRequest(result: {
  success: boolean;
  error?: unknown;
  message?: unknown;
  details?: unknown;
}): SiteMigrationConfirmRequest | null {
  if (result.success || result.error !== "SITE_MIGRATION_CONFIRM_REQUIRED") {
    return null;
  }
  const details = result.details as
    | {
        kind?: unknown;
        confirmToken?: unknown;
        destructive?: unknown;
      }
    | undefined;
  if (
    details?.kind !== "site-migration" ||
    typeof details.confirmToken !== "string" ||
    !Array.isArray(details.destructive)
  ) {
    return null;
  }
  return {
    message: typeof result.message === "string" ? result.message : "",
    confirmToken: details.confirmToken,
    destructive: details.destructive as SiteMigrationConfirmRequest["destructive"],
  };
}

/**
 * Asks the owner to confirm site migrations that drop or rename data, each
 * statement listed. Nothing was applied or published when this opens; the
 * confirmation publishes again with the token for exactly these files.
 */
export function EditorSiteMigrationConfirm({
  request,
  onOpenChange,
  onConfirm,
}: {
  request: SiteMigrationConfirmRequest | null;
  onOpenChange: (open: boolean) => void;
  onConfirm: (token: string) => void;
}) {
  return (
    <AlertDialog open={request !== null} onOpenChange={onOpenChange}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>Apply migrations that remove data?</AlertDialogTitle>
          <AlertDialogDescription asChild>
            <div className="space-y-2">
              <p>
                This publish runs database migrations that drop or rename
                tables or columns in the site&apos;s own database. Data they
                remove is not restored by rolling back the release. Nothing
                has been applied or published yet.
              </p>
              <ul className="space-y-2" aria-label="Destructive migrations">
                {request?.destructive.map((entry) => (
                  <li key={`${entry.bindingName}:${entry.file}`}>
                    <p className="font-medium">
                      {entry.file} ({entry.bindingName})
                    </p>
                    <ul className="list-disc pl-5">
                      {entry.statements.map((statement, index) => (
                        <li key={index}>
                          <code className="break-all text-xs">
                            {statement.statement}
                          </code>
                        </li>
                      ))}
                    </ul>
                  </li>
                ))}
              </ul>
            </div>
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>Cancel</AlertDialogCancel>
          <AlertDialogAction
            onClick={() => {
              if (request) onConfirm(request.confirmToken);
            }}
          >
            Apply and publish
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
