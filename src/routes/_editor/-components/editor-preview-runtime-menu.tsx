import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Server } from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";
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
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import type { ServerResult } from "@/lib/db/server-result";
import type { StorefrontThemeEditorDTO } from "@/lib/storefront/dto/storefront-theme.dto";
import { sendEditorWrite } from "@/lib/storefront/editor/send-editor-write";
import {
  deploymentThemePreviewRuntime,
  isThemePreviewRuntime,
  resolveThemePreviewRuntime,
  themeFrameworkAllowsPreviewRuntime,
  type ThemePreviewRuntime,
} from "@/lib/storefront/theme-preview-runtime";
import {
  setThemeFramework,
  setThemePreviewRuntime,
} from "@/server/storefront/storefront-theme-preview-server.serverFn";
import { storefrontThemeQueries } from "../-queries/storefront-theme.queries";

export const PREVIEW_RUNTIME_LABELS: Record<ThemePreviewRuntime, string> = {
  client: "Client-only",
  start: "Full Start",
};

/** The radio value for "record nothing, inherit the deployment's". */
const INHERIT = "inherit";

const radioItemClassName =
  "h-6 py-0 pr-1.5 pl-6 text-xs leading-none [&>span:first-child]:left-1.5";

type RuntimeWrite = Readonly<{
  /** What to record; null clears the record. */
  previewRuntime: ThemePreviewRuntime | null;
  /** What the editor showed the Theme recording when the author chose. */
  expectedPreviewRuntime: ThemePreviewRuntime | null;
  /** The runtime the preview was started with when the author chose. */
  effectiveBefore: ThemePreviewRuntime;
}>;

type RuntimeWriteOutcome =
  | Readonly<{
      kind: "saved" | "conflict";
      /** What the Theme records now, as the server read it back. */
      previewRuntime: ThemePreviewRuntime | null;
    }>
  /** Refused by the Theme's files (option B); nothing was switched. */
  | Readonly<{ kind: "refused"; message: string }>;

function joinPaths(paths: readonly string[]): string {
  if (paths.length <= 1) return paths.join("");
  return `${paths.slice(0, -1).join(", ")} and ${paths[paths.length - 1]}`;
}

/**
 * The editor's wording for the two refusals a switch off Start can get from
 * the Theme's files, or null for any other answer. Built from the code and
 * what the answer carries, not from the server's text.
 */
export function previewRuntimeRefusalMessage(result: {
  error?: string;
  paths?: unknown;
}): string | null {
  if (result.error === "PREVIEW_RUNTIME_START_REQUIRED") {
    const paths = Array.isArray(result.paths)
      ? result.paths.filter((path): path is string => typeof path === "string")
      : [];
    return paths.length > 0
      ? `This Theme stays on Full Start: ${joinPaths(paths)} ${paths.length === 1 ? "needs" : "need"} the full Start preview to run. Nothing was switched.`
      : "This Theme stays on Full Start: some of its files need the full Start preview to run. Nothing was switched.";
  }
  if (result.error === "PREVIEW_RUNTIME_SOURCE_CHANGED") {
    return "The Theme's code changed while the runtime was being switched, so nothing was switched. Your code was kept as saved. Check it, then switch the runtime again.";
  }
  return null;
}

/**
 * The Live Preview runtime write, shared by the runtime menu and the empty
 * Theme's next step (`editor-starter-init-next-step.tsx`), so there is one
 * way to switch.
 *
 * Each choice is a compare-and-set on what the editor last saw the Theme
 * record. Once saved, the preview is restarted through the editor's own
 * restart (`onRuntimeChanged`) if the runtime it is served with changed.
 * Refused because someone else changed it meanwhile, the editor shows what
 * the Theme records now and restarts nothing. Refused by the Theme's files,
 * the editor says why in its own words (`previewRuntimeRefusalMessage`) and
 * keeps that as `refusal` until the next saved choice. Never sent again on
 * the author's behalf.
 */
export function usePreviewRuntimeSwitch({
  context,
  onRuntimeChanged,
}: {
  context: StorefrontThemeEditorDTO;
  onRuntimeChanged: () => void;
}) {
  const queryClient = useQueryClient();
  const storefrontId = context.storefront.id;
  const themeId = context.theme.id;
  const recorded = context.theme.previewRuntime;
  const resolved = resolveThemePreviewRuntime({
    recorded,
    deploymentEnvValue: context.previewRuntimeDefault,
  });
  const [refusal, setRefusal] = useState<string | null>(null);

  const showRecorded = (previewRuntime: ThemePreviewRuntime | null) => {
    // The editor context says what the Theme records; patched in place
    // rather than read again, which would hand the editor its templates a
    // second time for a change that is not about them.
    queryClient.setQueryData<ServerResult<StorefrontThemeEditorDTO>>(
      storefrontThemeQueries.detail(storefrontId, themeId).queryKey,
      (current) =>
        current?.success
          ? {
              ...current,
              data: {
                ...current.data,
                theme: { ...current.data.theme, previewRuntime },
              },
            }
          : current,
    );
  };

  const mutation = useMutation({
    mutationFn: async (write: RuntimeWrite): Promise<RuntimeWriteOutcome> => {
      const result = await sendEditorWrite(
        { storefrontId, themeId },
        "theme",
        () =>
          setThemePreviewRuntime({
            data: {
              storefrontId,
              themeId,
              previewRuntime: write.previewRuntime,
              expectedPreviewRuntime: write.expectedPreviewRuntime,
            },
          }),
      );
      if (result.success) {
        return { kind: "saved", previewRuntime: result.data.previewRuntime };
      }
      if (
        result.error === "PREVIEW_RUNTIME_CONFLICT" &&
        "previewRuntime" in result
      ) {
        return {
          kind: "conflict",
          previewRuntime: isThemePreviewRuntime(result.previewRuntime)
            ? result.previewRuntime
            : null,
        };
      }
      const refused = previewRuntimeRefusalMessage(result);
      if (refused !== null) return { kind: "refused", message: refused };
      throw new Error(result.message);
    },
    onSuccess: (outcome, write) => {
      if (outcome.kind === "refused") {
        // The Theme records what it did before; nothing to show or restart.
        setRefusal(outcome.message);
        toast.error(outcome.message);
        return;
      }
      setRefusal(null);
      showRecorded(outcome.previewRuntime);
      if (outcome.kind === "conflict") {
        // Never sent again on the author's behalf: what they chose was a
        // choice against a value that is no longer there.
        toast.info(
          "The Live Preview runtime was changed elsewhere. The menu now shows the current one.",
        );
        return;
      }
      const after = resolveThemePreviewRuntime({
        recorded: outcome.previewRuntime,
        deploymentEnvValue: context.previewRuntimeDefault,
      }).runtime;
      if (after === write.effectiveBefore) {
        toast.success(
          `Live Preview runtime saved. It still uses ${PREVIEW_RUNTIME_LABELS[after]}.`,
        );
        return;
      }
      toast.success(
        `Live Preview now uses the ${PREVIEW_RUNTIME_LABELS[after]} runtime. Restarting the preview.`,
      );
      onRuntimeChanged();
    },
    onError: (error: Error) => toast.error(error.message),
  });

  return {
    recorded,
    resolved,
    refusal,
    isPending: mutation.isPending,
    /**
     * Records `next` (null: inherit the deployment's) against what the
     * editor shows the Theme recording. `onSaved` runs only when it was
     * saved, with what the Theme records now; `onNotSaved` otherwise, with
     * why, for a caller that shows it in place.
     */
    switchTo: (
      next: ThemePreviewRuntime | null,
      options?: {
        onSaved?: (previewRuntime: ThemePreviewRuntime | null) => void;
        onNotSaved?: (message: string) => void;
      },
    ) =>
      mutation.mutate(
        {
          previewRuntime: next,
          expectedPreviewRuntime: recorded,
          effectiveBefore: resolved.runtime,
        },
        {
          onSuccess: (outcome) => {
            if (outcome.kind === "saved") {
              options?.onSaved?.(outcome.previewRuntime);
            } else if (outcome.kind === "refused") {
              options?.onNotSaved?.(outcome.message);
            } else {
              options?.onNotSaved?.(
                "The Live Preview runtime was changed elsewhere, so nothing was switched. The editor now shows the one the Theme records; switch again if you still want Full Start.",
              );
            }
          },
          onError: (error) => options?.onNotSaved?.(error.message),
        },
      ),
  };
}

type FrameworkWriteOutcome =
  | Readonly<{ kind: "saved" }>
  /** The Theme already records a framework; nothing was written. */
  | Readonly<{ kind: "conflict"; framework: string | null }>;

/**
 * Records the site's Theme as an Astro project (`setThemeFramework`), from
 * recording no framework: a compare-and-set, one way, never sent again on the
 * author's behalf. Once saved the editor context is read again, since what it
 * holds was read for another framework, and the preview is restarted through
 * the editor's own restart (`onRecorded`). Refused because the Theme already
 * records one, the editor shows that one and restarts nothing.
 *
 * Offered only where the editor context says Astro Themes are available;
 * that is what the editor shows, not the guard. The server refuses the write
 * everywhere else.
 */
export function useRecordSiteAsAstro({
  context,
  onRecorded,
}: {
  context: StorefrontThemeEditorDTO;
  onRecorded: () => void;
}) {
  const queryClient = useQueryClient();
  const storefrontId = context.storefront.id;
  const themeId = context.theme.id;
  const detailKey = storefrontThemeQueries.detail(
    storefrontId,
    themeId,
  ).queryKey;

  const showRecorded = (theme: Partial<StorefrontThemeEditorDTO["theme"]>) => {
    queryClient.setQueryData<ServerResult<StorefrontThemeEditorDTO>>(
      detailKey,
      (current) =>
        current?.success
          ? {
              ...current,
              data: {
                ...current.data,
                theme: { ...current.data.theme, ...theme },
              },
            }
          : current,
    );
  };

  const mutation = useMutation({
    mutationFn: async (): Promise<FrameworkWriteOutcome> => {
      const result = await sendEditorWrite(
        { storefrontId, themeId },
        "theme",
        () =>
          setThemeFramework({
            data: {
              storefrontId,
              themeId,
              framework: "astro",
              expectedFramework: null,
            },
          }),
      );
      if (result.success) return { kind: "saved" };
      if (
        result.error === "THEME_FRAMEWORK_CONFLICT" &&
        "framework" in result
      ) {
        return {
          kind: "conflict",
          framework:
            typeof result.framework === "string" ? result.framework : null,
        };
      }
      throw new Error(result.message);
    },
    onSuccess: (outcome) => {
      if (outcome.kind === "conflict") {
        showRecorded({ framework: outcome.framework });
        toast.info(
          "This site already records a framework, so nothing was changed. The editor now shows the one it records.",
        );
        return;
      }
      showRecorded({ framework: "astro", previewRuntime: null });
      toast.success(
        "This site is now recorded as Astro. Restarting the preview.",
      );
      // The rest of the context (each page's source-derived view) was read
      // for the framework the site recorded before.
      void queryClient.invalidateQueries({ queryKey: detailKey });
      onRecorded();
    },
    onError: (error: Error) => toast.error(error.message),
  });

  return {
    /** Shown only for a Theme recording no framework, where the gate is on. */
    offered:
      context.astroThemesAvailable === true && context.theme.framework === null,
    isPending: mutation.isPending,
    record: () => mutation.mutate(),
  };
}

/**
 * The Live Preview runtime of this Theme (R-0, R1): which one it is
 * previewed with, whether the Theme records it or inherits the deployment's,
 * and a choice of recording either one or inheriting again
 * (`usePreviewRuntimeSwitch`). Not shown for a framework other than TanStack
 * Start, which has only its own preview. Hiding it is not the guard: the
 * server refuses `start` for such a Theme.
 *
 * Where Astro Themes are available (`astroThemesAvailable`), a Theme that
 * records no framework is also offered being recorded as Astro, behind a
 * confirmation that says it cannot be switched back
 * (`useRecordSiteAsAstro`).
 */
export function EditorPreviewRuntimeMenu({
  context,
  onRuntimeChanged,
}: {
  context: StorefrontThemeEditorDTO;
  onRuntimeChanged: () => void;
}) {
  const runtimeSwitch = usePreviewRuntimeSwitch({ context, onRuntimeChanged });
  const { recorded, resolved, refusal } = runtimeSwitch;
  const astro = useRecordSiteAsAstro({
    context,
    onRecorded: onRuntimeChanged,
  });
  const [confirmingAstro, setConfirmingAstro] = useState(false);
  const isPending = runtimeSwitch.isPending || astro.isPending;
  const deploymentRuntime = deploymentThemePreviewRuntime(
    context.previewRuntimeDefault,
  );

  if (!themeFrameworkAllowsPreviewRuntime(context.theme.framework, "start")) {
    return null;
  }

  return (
    <>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button
            variant="ghost"
            size="icon"
            className="size-7 shrink-0"
            aria-label={`Live Preview runtime: ${PREVIEW_RUNTIME_LABELS[resolved.runtime]}`}
            title="Choose the Live Preview runtime"
            disabled={isPending}
          >
            <Server />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent
          side="top"
          align="start"
          sideOffset={6}
          className="w-60 p-1 text-xs"
        >
          <DropdownMenuLabel className="px-1.5 py-1 text-[11px] leading-none text-muted-foreground">
            Preview runtime
          </DropdownMenuLabel>
          <p
            className="px-1.5 pb-1 text-[11px] leading-snug text-muted-foreground"
            data-testid="preview-runtime-source"
          >
            {resolved.source === "theme"
              ? `${PREVIEW_RUNTIME_LABELS[resolved.runtime]}, recorded for this Theme.`
              : `${PREVIEW_RUNTIME_LABELS[resolved.runtime]}, the deployment default. Not recorded for this Theme.`}
          </p>
          {refusal ? (
            <p
              className="px-1.5 pb-1 text-[11px] leading-snug text-destructive"
              data-testid="preview-runtime-refusal"
            >
              {refusal}
            </p>
          ) : null}
          <DropdownMenuSeparator className="my-0.5" />
          <DropdownMenuRadioGroup
            value={recorded ?? INHERIT}
            onValueChange={(value) => {
              const next =
                value === INHERIT
                  ? null
                  : isThemePreviewRuntime(value)
                    ? value
                    : undefined;
              if (next === undefined || next === recorded) return;
              runtimeSwitch.switchTo(next);
            }}
          >
            <DropdownMenuRadioItem
              value={INHERIT}
              className={radioItemClassName}
              disabled={isPending}
            >
              {`Deployment default (${PREVIEW_RUNTIME_LABELS[deploymentRuntime]})`}
            </DropdownMenuRadioItem>
            <DropdownMenuRadioItem
              value="client"
              className={radioItemClassName}
              disabled={isPending}
            >
              {PREVIEW_RUNTIME_LABELS.client}
            </DropdownMenuRadioItem>
            <DropdownMenuRadioItem
              value="start"
              className={radioItemClassName}
              disabled={isPending}
            >
              {PREVIEW_RUNTIME_LABELS.start}
            </DropdownMenuRadioItem>
          </DropdownMenuRadioGroup>
          {astro.offered ? (
            <>
              <DropdownMenuSeparator className="my-0.5" />
              <DropdownMenuItem
                className="h-6 px-1.5 py-0 text-xs leading-none"
                disabled={isPending}
                onSelect={() => setConfirmingAstro(true)}
              >
                Record this site as Astro…
              </DropdownMenuItem>
            </>
          ) : null}
        </DropdownMenuContent>
      </DropdownMenu>
      <AlertDialog
        open={confirmingAstro && astro.offered}
        onOpenChange={setConfirmingAstro}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              Record this site as an Astro project?
            </AlertDialogTitle>
            <AlertDialogDescription>
              Live Preview and new builds will treat this Theme as an Astro
              project. Its files, pages and content stay as they are, and the
              published site keeps serving its current release. Until the
              Theme&apos;s code is replaced with an Astro project in Code mode,
              the preview and new builds will fail. This cannot be switched
              back.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => {
                setConfirmingAstro(false);
                astro.record();
              }}
            >
              Record as Astro
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}
