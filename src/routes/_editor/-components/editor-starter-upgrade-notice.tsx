import { useEffect, useRef, useState } from "react";
import { useMutation } from "@tanstack/react-query";
import { ArrowUpCircle, LoaderCircle, Server } from "lucide-react";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import type {
  StarterUpgradeStatusDTO,
  StorefrontThemeEditorDTO,
} from "@/lib/storefront/dto/storefront-theme.dto";
import { themeFrameworkAllowsPreviewRuntime } from "@/lib/storefront/theme-preview-runtime";
import type { ThemeCatalogKeptReason } from "@/lib/storefront/service/theme-catalog-setup";
import type {
  StarterUpgradeChange,
  StarterUpgradeKeptReason,
} from "@/lib/storefront/starter-theme-upgrade-review";
import type {
  StarterCategoryLinkKeptReason,
  StarterContentMigrationPreview,
} from "@/lib/storefront/starter-category-link-migration";
import { diffLines } from "@/lib/text/line-diff";
import { cn } from "@/lib/utils";
import {
  applyStorefrontStarterUpgrade,
  reviewStorefrontStarterUpgrade,
} from "@/server/storefront/storefront-themes.serverFn";
import { usePreviewRuntimeSwitch } from "./editor-preview-runtime-menu";

type Part<Reason extends string> = {
  applies: boolean;
  digest: string;
  changes: StarterUpgradeChange[];
  kept: { path: string; reason: Reason }[];
};

type Review = {
  sourceGeneration: number;
  versionState: StarterUpgradeStatusDTO["versionState"];
  storedVersion: number | null;
  currentVersion: number;
  starter: Part<StarterUpgradeKeptReason> & {
    /** The review with the Starter's new pages selected, under its digest. */
    optional:
      | (Omit<Part<StarterUpgradeKeptReason>, "applies"> & {
          paths: string[];
          pages: { path: string; route: string; purpose: string }[];
        })
      | null;
  };
  catalog: Part<ThemeCatalogKeptReason> & { kind: "install" | "update" | null };
  /** Content the Starter part moves when applied. */
  contentMigration?: StarterContentMigrationPreview;
  /**
   * The Starter files of either plan (with or without the new pages) that
   * need the full Start preview, and whether the Theme records `start`
   * (`starterStartPreviewRequirement`). Applying such a file otherwise is
   * refused with nothing written.
   */
  startPreview?: { paths: readonly string[]; satisfied: boolean; reason: string | null };
};

/**
 * Why the selected Starter upgrade cannot be applied yet, and the editor's
 * own runtime switch (`usePreviewRuntimeSwitch`) to fix it. Switching
 * applies nothing: the author applies afterwards, on a review read again on
 * the new runtime (`onSwitched`).
 */
function StartPreviewRequirement({
  paths,
  reason,
  problem,
  context,
  onRuntimeChanged,
  onSwitched,
  onNotSwitched,
}: {
  paths: string[];
  reason: string;
  problem: string | null;
  context: StorefrontThemeEditorDTO | undefined;
  onRuntimeChanged: () => void;
  onSwitched: () => void;
  onNotSwitched: (message: string) => void;
}) {
  return (
    <Alert role="alert" data-starter-start-preview="required" className="text-xs">
      <Server />
      <AlertTitle>This upgrade needs the full Start Live Preview.</AlertTitle>
      <AlertDescription className="text-xs">
        <p>
          It changes {paths.join(", ")}, which reads content on the server.
          This Theme&apos;s Live Preview does not run the full Start runtime, so
          Apply is not available. {reason}
        </p>
        {problem ? <p>{problem}</p> : null}
        {context &&
        themeFrameworkAllowsPreviewRuntime(context.theme.framework, "start") ? (
          <StartPreviewSwitchButton
            context={context}
            onRuntimeChanged={onRuntimeChanged}
            onSwitched={onSwitched}
            onNotSwitched={onNotSwitched}
          />
        ) : null}
      </AlertDescription>
    </Alert>
  );
}

function StartPreviewSwitchButton({
  context,
  onRuntimeChanged,
  onSwitched,
  onNotSwitched,
}: {
  context: StorefrontThemeEditorDTO;
  onRuntimeChanged: () => void;
  onSwitched: () => void;
  onNotSwitched: (message: string) => void;
}) {
  const runtimeSwitch = usePreviewRuntimeSwitch({ context, onRuntimeChanged });
  return (
    <Button
      type="button"
      size="sm"
      variant="outline"
      className="mt-1"
      disabled={runtimeSwitch.isPending}
      onClick={() =>
        runtimeSwitch.switchTo("start", {
          onSaved: (previewRuntime) => {
            if (previewRuntime === "start") onSwitched();
            else onNotSwitched("The Theme does not record Full Start yet, so nothing was switched.");
          },
          onNotSaved: onNotSwitched,
        })
      }
    >
      {runtimeSwitch.isPending ? (
        <LoaderCircle className="size-3.5 animate-spin" />
      ) : null}
      Switch Live Preview to Full Start
    </Button>
  );
}

const CONTENT_KEPT: Record<StarterCategoryLinkKeptReason, string> = {
  "link-present": "Kept: it already has a destination in its link.",
  "href-not-a-link":
    "Kept: its old destination is not an address the link field accepts.",
  "component-reads-href":
    "Kept: the component showing it still reads its old destination.",
  "component-unconfirmed":
    "Kept: the Theme's source does not say which component shows it.",
};

/** The content an applied upgrade moves, and what it leaves, with why. */
function ContentMigrationList({
  migration,
}: {
  migration: StarterContentMigrationPreview;
}) {
  if (migration.sections.length === 0 && migration.kept.length === 0) {
    return null;
  }
  return (
    <div className="space-y-1" data-starter-content-migration>
      <h3 className="font-medium">
        Content ({migration.sections.length + migration.kept.length})
      </h3>
      <ul className="space-y-1">
        {migration.sections.map((item) => (
          <li
            key={`${item.templateId}:${item.sectionId}:${item.field}`}
            data-content-migrated={item.sectionId}
          >
            {item.templateName}, {item.sectionId}:{" "}
            {item.rows === null
              ? "its action keeps its destination"
              : item.rows === 1
                ? "1 card keeps its destination"
                : `${item.rows} cards keep their destination`}
            , moved to the link field the upgraded section reads.
          </li>
        ))}
        {migration.kept.map((item) => (
          <li
            key={`${item.templateId}:${item.sectionId}:${item.field}:${item.row ?? "all"}`}
            data-content-kept-reason={item.reason}
            className="text-muted-foreground"
          >
            {`${item.sectionId}, ${item.row === null ? item.field : `card ${item.row + 1}`}. `}
            {CONTENT_KEPT[item.reason]}
          </li>
        ))}
      </ul>
    </div>
  );
}

/** The server refused an apply because the reviewed Theme is not the current one. */
class StaleReviewError extends Error {}

type PartName = "starter" | "catalog";
type Choice = PartName | "pages";

const STARTER_KEPT: Record<StarterUpgradeKeptReason, string> = {
  changed:
    "Kept as it is: it differs from every Starter copy Morph knows, so it is yours. That includes formatting-only changes.",
  missing: "Not in this Theme, and not added back.",
  "markers-kept":
    "Kept as it is: you changed it. Its data-* markers keep working; remove them by hand if you like.",
  "needs-missing":
    "Not upgraded: its new version needs a file you removed from this Theme.",
  "origin-unknown":
    "Not added: this Theme does not record which Starter it came from, so Morph cannot tell whether you removed it. Add it yourself if you want it.",
  "new-in-starter":
    'Not added unless you select it: the Starter now has this page and this Theme does not. Select "Add the Starter\'s new pages" above to add it.',
  "needs-route":
    "Not upgraded: its new version links to a page this Theme does not have, so it is kept as it is.",
  "root-not-found-manual":
    'Kept as it is, because this file or src/morph/content.ts is yours, so Starter 33\'s change was not made. Make it by hand. If src/morph/content.ts is yours, add a loadLayoutSlots export to it first: a function that takes the pathname and returns, in the same { slots, hiddenSlots } shape loadContentSlots returns, what a server function reads with morph.layouts.get("default", { path }) from "@morph/sdk/start". The Starter\'s own src/morph/content.ts already exports it. Then in src/routes/__root.tsx: import loadLayoutSlots from that module; in beforeLoad, when matches.some((match) => match._notFound) is true, load loadLayoutSlots(location.pathname) instead of loadContentSlots(location.pathname); and give the root route a notFoundComponent. Until then an address with no page reads a page\'s content that does not exist, and answers an error where that read fails.',
  "page-not-in-theme":
    "Not in this Theme, and not added. Morph cannot tell whether it was removed or never added; add it yourself if you want it.",
};

const CATALOG_KEPT: Record<ThemeCatalogKeptReason, string> = {
  changed:
    "Kept as it is: it differs from the catalog copy Morph wrote, so it is yours.",
  missing: "Not in this Theme any more, and not added back.",
  "products-route-exists":
    "Not installed: this Theme has its own /products route, which is kept.",
  "route-conflict":
    "Not installed: it would conflict with this Theme's routes.",
};

function noticeLine(status: StarterUpgradeStatusDTO): string {
  const starter =
    status.versionState === "pending"
      ? `This Theme does not record which Starter it came from. Review it against Starter ${status.currentVersion} to record one.`
      : status.versionState === "available"
        ? `This Theme is on Starter ${status.storedVersion}; Starter ${status.currentVersion} is available.`
        : null;
  const catalog =
    status.catalogPending === "install"
      ? "This Theme can add a product list page (/products) and a product detail page (/products/<slug>) for this store's products. These pages are not created until you review and apply them."
      : status.catalogPending === "update"
        ? "Product catalog pages Morph added earlier have updates. They stay as they are until you review and apply them."
        : null;
  return [starter, catalog].filter(Boolean).join(" ");
}

function ChangeList({
  part,
  changes,
  shown,
  onShow,
}: {
  part: PartName;
  changes: StarterUpgradeChange[];
  shown: string | null;
  onShow: (key: string) => void;
}) {
  return (
    <ul>
      {changes.map((change) => {
        const key = `${part}:${change.path}`;
        return (
          <li key={key}>
            <button
              type="button"
              className={cn(
                "flex w-full items-center gap-2 rounded px-1.5 py-1 text-left font-mono",
                key === shown && "bg-muted",
              )}
              onClick={() => onShow(key)}
            >
              <span className="w-12 shrink-0 text-[10px] uppercase text-muted-foreground">
                {change.operation}
              </span>
              <span className="truncate">{change.path}</span>
            </button>
          </li>
        );
      })}
    </ul>
  );
}

function KeptList<Reason extends string>({
  kept,
  text,
}: {
  kept: { path: string; reason: Reason }[];
  text: Record<Reason, string>;
}) {
  return (
    <ul className="space-y-1">
      {kept.map((item) => (
        <li key={item.path} data-kept-reason={item.reason}>
          <div className="truncate font-mono">{item.path}</div>
          <div className="text-muted-foreground">{text[item.reason]}</div>
        </li>
      ))}
    </ul>
  );
}

/**
 * A Starter upgrade or a product catalog change the author has not reviewed.
 *
 * Opening the editor writes neither. This says what is waiting and opens one
 * review with two parts kept apart: the Starter upgrade and the product
 * catalog. Each lists every file it would write, with its text before and
 * after, and every file it leaves alone, with why. The author chooses which
 * parts to apply; applying sends the review's generation and each chosen
 * part's digest, so what is written is what was shown, and a Theme that moved
 * on since is refused with nothing written.
 *
 * The notice itself shows only while an upgrade or the catalog is waiting.
 * The same review also opens from the Command Palette (`reviewRequest`), so
 * a Theme on the current Starter can still add the Starter's new pages it
 * did not select before, without a notice reminding it on every open.
 */
export function EditorStarterUpgradeNotice({
  status,
  storefrontId,
  themeId,
  unsavedCount,
  onApplied,
  reviewRequest = 0,
  className,
  context,
  onPreviewRuntimeChanged = () => {},
}: {
  status: StarterUpgradeStatusDTO | null | undefined;
  storefrontId: string;
  themeId: string;
  /** Applying waits until nothing in this tab is unsaved. */
  unsavedCount: number;
  onApplied: () => void | Promise<void>;
  /**
   * Opens the review when it changes: the Command Palette's way in, which
   * does not depend on the notice being shown.
   */
  reviewRequest?: number;
  className?: string;
  /**
   * The editor's context, for the Live Preview runtime switch the review
   * offers when the selected upgrade needs the full Start preview.
   */
  context?: StorefrontThemeEditorDTO;
  /** The editor's preview restart, once the runtime it is served with changed. */
  onPreviewRuntimeChanged?: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [review, setReview] = useState<Review | null>(null);
  const [shownKey, setShownKey] = useState<string | null>(null);
  // The Starter's new pages are never pre-selected: only the author adds them.
  const [chosen, setChosen] = useState<Record<Choice, boolean>>({
    starter: true,
    catalog: true,
    pages: false,
  });
  const [message, setMessage] = useState<string | null>(null);
  /**
   * An apply saved the files but not the version: the notice says so in
   * place of "Nothing changes until you apply it", which is no longer true.
   */
  const [unfinished, setUnfinished] = useState(false);
  /**
   * The server refused the apply because the Theme does not record `start`,
   * though the review said it did (a switch elsewhere): shown in the dialog,
   * which blocks Apply again until the runtime is switched.
   */
  const [lateStartRefusal, setLateStartRefusal] = useState<string | null>(null);
  /** Why the dialog's runtime switch did not switch, shown in the dialog. */
  const [switchProblem, setSwitchProblem] = useState<string | null>(null);
  /**
   * Why an apply (or a review started from the dialog) failed, shown in the
   * dialog: the banner is behind the open modal, so a message there looks
   * like a dead button. `stale` offers the review again.
   */
  const [dialogProblem, setDialogProblem] = useState<{
    message: string;
    stale: boolean;
  } | null>(null);

  const reviewMutation = useMutation({
    mutationFn: async () => {
      const result = await reviewStorefrontStarterUpgrade({
        data: { storefrontId, themeId },
      });
      if (!result.success) throw new Error(result.message);
      return result.data as Review;
    },
    onSuccess: (next) => {
      setReview(next);
      const first =
        next.starter.changes[0] !== undefined
          ? `starter:${next.starter.changes[0].path}`
          : next.catalog.changes[0] !== undefined
            ? `catalog:${next.catalog.changes[0].path}`
            : null;
      setShownKey(first);
      setChosen({ starter: true, catalog: true, pages: false });
      setMessage(null);
      setLateStartRefusal(null);
      setSwitchProblem(null);
      setDialogProblem(null);
      setOpen(true);
    },
    onError: (error) => {
      const message =
        error instanceof Error
          ? error.message
          : "Could not review the upgrade.";
      // From the open dialog the banner is hidden behind it.
      if (open) setDialogProblem({ message, stale: false });
      else setMessage(message);
    },
  });

  const applyMutation = useMutation({
    mutationFn: async (input: {
      reviewed: Review;
      /** The Starter digest the author applies, when they apply it. */
      starterDigest: string | null;
      catalog: boolean;
    }) => {
      const result = await applyStorefrontStarterUpgrade({
        data: {
          storefrontId,
          themeId,
          expectedSourceGeneration: input.reviewed.sourceGeneration,
          ...(input.starterDigest !== null
            ? { starterDigest: input.starterDigest }
            : {}),
          ...(input.catalog
            ? { catalogDigest: input.reviewed.catalog.digest }
            : {}),
        },
      });
      // The files were saved and the version was not recorded: not a plain
      // failure, since the Theme's files did change.
      if (
        !result.success &&
        result.error === "STARTER_UPGRADE_RECORD_INCOMPLETE"
      ) {
        return { kind: "record-incomplete" as const, message: result.message };
      }
      // Refused with nothing written: the Theme does not record `start`.
      // The dialog stays open and says so (and offers the switch).
      if (
        !result.success &&
        result.error === "STARTER_UPGRADE_START_PREVIEW_REQUIRED"
      ) {
        return { kind: "start-required" as const, message: result.message };
      }
      // The Theme moved on since the review (a newer source generation, or a
      // plan that no longer applies): only a new review can go on.
      if (
        !result.success &&
        (result.error === "STARTER_UPGRADE_STALE" ||
          result.error === "STARTER_UPGRADE_NOT_APPLICABLE")
      ) {
        throw new StaleReviewError(result.message);
      }
      if (!result.success) throw new Error(result.message);
      return { kind: "applied" as const, applied: result.data };
    },
    onMutate: () => {
      setDialogProblem(null);
    },
    onSuccess: async (outcome) => {
      if (outcome.kind === "start-required") {
        setLateStartRefusal(outcome.message);
        return;
      }
      setOpen(false);
      setReview(null);
      if (outcome.kind === "record-incomplete") {
        // The reviewed plan is stale now (its files are in), so it is closed
        // rather than offered again; the next review shows what is left.
        setUnfinished(true);
        setMessage(outcome.message);
        await onApplied();
        return;
      }
      const { applied } = outcome;
      setUnfinished(false);
      setMessage(
        applied.starter && !applied.versionRecorded
          ? "Applied what could be applied. This Theme still does not record which Starter it came from, so the files Morph could not place stay as they are and this notice stays. The preview is reloading; publish when you are ready."
          : "Applied. The preview is reloading; publish when you are ready.",
      );
      await onApplied();
    },
    onError: (error) => {
      // The dialog stays open: the problem is shown inside it.
      setDialogProblem({
        message:
          error instanceof Error
            ? error.message
            : "Could not apply the upgrade.",
        stale: error instanceof StaleReviewError,
      });
    },
  });

  const handledRequest = useRef(reviewRequest);
  const startReview = reviewMutation.mutate;
  useEffect(() => {
    if (reviewRequest === handledRequest.current) return;
    handledRequest.current = reviewRequest;
    startReview();
  }, [reviewRequest, startReview]);

  const waiting =
    !!status &&
    (status.versionState !== "current" || status.catalogPending !== null);
  const quiet =
    !status || !waiting ? (
      message ? (
        <div
          role="status"
          className={cn(
            "flex items-center gap-3 border-b bg-muted/40 px-4 py-2 text-xs",
            className,
          )}
          data-editor-starter-upgrade="applied"
        >
          <ArrowUpCircle className="size-4 shrink-0 text-emerald-600" />
          <span className="min-w-0 flex-1">{message}</span>
          <Button size="sm" variant="ghost" onClick={() => setMessage(null)}>
            Dismiss
          </Button>
        </div>
      ) : null
    ) : null;

  // The Starter part is offered while its version is not current, even with
  // no file to change: applying it records the version. The catalog part is
  // offered when it has files to write, and shown when it keeps any.
  // On the current Starter with nothing to change, the part is shown only to
  // offer the Starter's new pages, and applies only once they are selected.
  const starterHasWork =
    !!review &&
    (review.versionState !== "current" || review.starter.changes.length > 0);
  const starterShown =
    !!review && (starterHasWork || !!review.starter.optional);
  const starterOffered = starterShown && review!.starter.applies;
  const catalogShown =
    !!review &&
    review.catalog.applies &&
    (review.catalog.changes.length > 0 || review.catalog.kept.length > 0);
  const catalogOffered = catalogShown && review!.catalog.changes.length > 0;
  const applyCatalog = catalogOffered && chosen.catalog;
  const pagesOffered = starterOffered && !!review!.starter.optional;
  const addPages = pagesOffered && chosen.starter && chosen.pages;
  const applyStarter =
    starterOffered && chosen.starter && (starterHasWork || addPages);
  // What the Starter part writes and keeps: with the new pages once the
  // author selects them, which is a plan of its own with its own digest.
  const starterPart = review
    ? addPages && review.starter.optional
      ? review.starter.optional
      : review.starter
    : null;
  // The files the selected Starter plan writes that need the full Start
  // preview: the review names them for both plans, so they are matched
  // against this plan's own writes. Blocked while the Theme does not record
  // `start`, or after the server said so anyway.
  const startOnlyWrites =
    applyStarter && starterPart && review?.startPreview
      ? starterPart.changes
          .filter(
            (change) =>
              change.operation !== "delete" &&
              review.startPreview!.paths.includes(change.path),
          )
          .map((change) => change.path)
      : [];
  const startRequired =
    startOnlyWrites.length > 0 &&
    (review?.startPreview?.satisfied === false || lateStartRefusal !== null);

  const [shownPart, ...shownRest] = shownKey?.split(":") ?? [];
  const shownPath = shownRest.join(":");
  const shown =
    review &&
    starterPart &&
    (shownPart === "starter" || shownPart === "catalog")
      ? (shownPart === "starter" ? starterPart : review.catalog).changes.find(
          (change) => change.path === shownPath,
        )
      : undefined;
  const rows = shown ? diffLines(shown.before ?? "", shown.after ?? "") : null;

  return (
    <>
      {status && waiting ? (
        <div
          role="status"
          className={cn(
            "flex items-center gap-3 border-b border-sky-500/30 bg-sky-500/10 px-4 py-2 text-xs",
            className,
          )}
          data-editor-starter-upgrade={
            status.versionState === "current" ? "catalog" : status.versionState
          }
          data-catalog-pending={status.catalogPending ?? "none"}
        >
          <ArrowUpCircle className="size-4 shrink-0 text-sky-600" />
          <span className="min-w-0 flex-1">
            {noticeLine(status)}
            {unfinished ? null : " Nothing changes until you apply it."}
            {message ? ` ${message}` : null}
          </span>
          <Button
            size="sm"
            variant="outline"
            disabled={reviewMutation.isPending}
            onClick={() => reviewMutation.mutate()}
          >
            {reviewMutation.isPending ? (
              <LoaderCircle className="size-3.5 animate-spin" />
            ) : null}
            Review upgrade
          </Button>
        </div>
      ) : (
        quiet
      )}
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="max-w-4xl">
          <DialogHeader>
            <DialogTitle>Review the Starter upgrade</DialogTitle>
            <DialogDescription>
              Only files that still match a copy Morph wrote are changed, and
              new files are added only where nothing is in the way. Files you
              changed are kept and listed. Applying saves one new revision; it
              does not publish.
            </DialogDescription>
          </DialogHeader>
          {review ? (
            <div className="grid min-h-0 grid-cols-[16rem_1fr] gap-3 text-xs">
              <div className="max-h-[28rem] space-y-4 overflow-auto">
                {starterShown ? (
                  <section aria-label="Starter upgrade" className="space-y-2">
                    <label className="flex items-center gap-2 font-medium">
                      <Checkbox
                        aria-label="Apply the Starter upgrade"
                        checked={starterOffered && chosen.starter}
                        disabled={!starterOffered}
                        onCheckedChange={(value) =>
                          setChosen((prev) => ({
                            ...prev,
                            starter: value === true,
                          }))
                        }
                      />
                      Starter upgrade
                    </label>
                    {!review.starter.applies || !starterPart ? (
                      <p className="text-muted-foreground">
                        This Theme is not a TanStack Start Theme, so the Starter
                        upgrade does not apply to it.
                      </p>
                    ) : (
                      <>
                        {review.starter.optional ? (
                          <div
                            className="space-y-1 rounded-md border p-2"
                            data-starter-optional-pages=""
                          >
                            <label className="flex items-center gap-2 font-medium">
                              <Checkbox
                                aria-label="Add the Starter's new pages"
                                checked={addPages}
                                disabled={!pagesOffered || !chosen.starter}
                                onCheckedChange={(value) =>
                                  setChosen((prev) => ({
                                    ...prev,
                                    pages: value === true,
                                  }))
                                }
                              />
                              Add the Starter&apos;s new pages
                            </label>
                            <p className="text-muted-foreground">
                              The Starter now has these pages and this Theme
                              does not. They are added only if you select this;
                              if you do not, they stay offered here. Files kept
                              because they link to them are upgraded too.
                            </p>
                            <ul className="space-y-1">
                              {review.starter.optional.pages.map((page) => (
                                <li
                                  key={page.path}
                                  data-starter-optional-page={page.path}
                                >
                                  <div className="truncate font-mono">
                                    {page.path}
                                  </div>
                                  <div className="text-muted-foreground">
                                    {page.purpose}
                                  </div>
                                </li>
                              ))}
                            </ul>
                          </div>
                        ) : null}
                        <h3 className="font-medium">
                          Changes ({starterPart.changes.length})
                        </h3>
                        {starterPart.changes.length === 0 ? (
                          <p className="text-muted-foreground">
                            {review.versionState === "current" ? (
                              "No file needs changing, and this Theme is on the current Starter."
                            ) : (
                              <>
                                No file needs changing. Applying records Starter{" "}
                                {review.currentVersion} for this Theme.
                              </>
                            )}
                          </p>
                        ) : (
                          <ChangeList
                            part="starter"
                            changes={starterPart.changes}
                            shown={shownKey}
                            onShow={setShownKey}
                          />
                        )}
                        <h3 className="font-medium">
                          Kept as they are ({starterPart.kept.length})
                        </h3>
                        <KeptList kept={starterPart.kept} text={STARTER_KEPT} />
                        {review.contentMigration ? (
                          <ContentMigrationList
                            migration={review.contentMigration}
                          />
                        ) : null}
                      </>
                    )}
                  </section>
                ) : null}
                {catalogShown ? (
                  <section aria-label="Product catalog" className="space-y-2">
                    <label className="flex items-center gap-2 font-medium">
                      <Checkbox
                        aria-label="Apply the product catalog changes"
                        checked={applyCatalog}
                        disabled={!catalogOffered}
                        onCheckedChange={(value) =>
                          setChosen((prev) => ({
                            ...prev,
                            catalog: value === true,
                          }))
                        }
                      />
                      Product catalog
                    </label>
                    <p className="text-muted-foreground">
                      {review.catalog.kind === "install"
                        ? "Adds a product list page (/products) and a product detail page (/products/<slug>) for this store's products. They are not created until you apply this part. Product data is not changed."
                        : review.catalog.kind === "update"
                          ? "Updates catalog files Morph wrote earlier. Product data is not changed."
                          : "Nothing to install or update."}{" "}
                      Applying it does not change the Starter version.
                    </p>
                    <h3 className="font-medium">
                      Changes ({review.catalog.changes.length})
                    </h3>
                    <ChangeList
                      part="catalog"
                      changes={review.catalog.changes}
                      shown={shownKey}
                      onShow={setShownKey}
                    />
                    <h3 className="font-medium">
                      Kept as they are ({review.catalog.kept.length})
                    </h3>
                    <KeptList kept={review.catalog.kept} text={CATALOG_KEPT} />
                  </section>
                ) : null}
              </div>
              <div
                className="max-h-[28rem] overflow-auto rounded-md border bg-card font-mono text-[11px]"
                aria-label={
                  shown ? `Changes to ${shown.path}` : "No file selected"
                }
              >
                {shown && rows ? (
                  rows.map((row, index) => (
                    <div
                      key={index}
                      className={cn(
                        "whitespace-pre px-2",
                        row.kind === "added" &&
                          "bg-emerald-500/10 text-emerald-700 dark:text-emerald-300",
                        row.kind === "removed" &&
                          "bg-red-500/10 text-red-700 dark:text-red-300",
                      )}
                    >
                      {row.kind === "added"
                        ? "+ "
                        : row.kind === "removed"
                          ? "- "
                          : "  "}
                      {row.text}
                    </div>
                  ))
                ) : shown ? (
                  <p className="p-3 text-muted-foreground">
                    This file is too long to compare here. Open it in Code mode
                    after applying to see it.
                  </p>
                ) : (
                  <p className="p-3 text-muted-foreground">
                    Select a change to see it.
                  </p>
                )}
              </div>
            </div>
          ) : null}
          {startRequired ? (
            <StartPreviewRequirement
              paths={startOnlyWrites}
              reason={
                lateStartRefusal ??
                review?.startPreview?.reason ??
                "Switch this Theme's preview to Start first; until then nothing of this upgrade is applied."
              }
              problem={switchProblem}
              context={context}
              onRuntimeChanged={onPreviewRuntimeChanged}
              onSwitched={() => {
                setSwitchProblem(null);
                // Read again on the new runtime; applying stays the author's.
                reviewMutation.mutate();
              }}
              onNotSwitched={setSwitchProblem}
            />
          ) : null}
          {dialogProblem ? (
            <div
              role="alert"
              className="flex items-center gap-3 rounded-md border border-red-500/30 bg-red-500/10 px-3 py-2 text-xs text-red-700 dark:text-red-300"
              data-starter-upgrade-problem=""
            >
              <span className="min-w-0 flex-1">{dialogProblem.message}</span>
              {dialogProblem.stale ? (
                <Button
                  size="sm"
                  variant="outline"
                  disabled={reviewMutation.isPending}
                  onClick={() => reviewMutation.mutate()}
                >
                  Review again
                </Button>
              ) : null}
            </div>
          ) : null}
          <DialogFooter>
            {unsavedCount > 0 ? (
              <span className="mr-auto text-xs text-muted-foreground">
                Save or discard your unsaved changes first.
              </span>
            ) : null}
            <Button variant="outline" onClick={() => setOpen(false)}>
              Cancel
            </Button>
            <Button
              disabled={
                !review ||
                (!applyStarter && !applyCatalog) ||
                startRequired ||
                unsavedCount > 0 ||
                applyMutation.isPending
              }
              onClick={() =>
                review &&
                applyMutation.mutate({
                  reviewed: review,
                  starterDigest:
                    applyStarter && starterPart ? starterPart.digest : null,
                  catalog: applyCatalog,
                })
              }
            >
              {applyMutation.isPending ? (
                <LoaderCircle className="size-3.5 animate-spin" />
              ) : null}
              Apply selected
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}
