import { LoaderCircle, PackagePlus } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";

/**
 * The code a Live Preview start answers with when the Theme's lockfile names
 * a set of packages no build has installed yet
 * (`THEME_DEPS_NOT_INSTALLED`, compiler/theme-dependency-install.ts; the
 * test beside this file holds the two to the same word).
 */
export const PREVIEW_PACKAGES_NOT_INSTALLED_CODE = "THEME_DEPS_NOT_INSTALLED";

/**
 * The code a Live Preview start answers with when the stored archive of the
 * Theme's packages failed its check (`THEME_DEPS_INTEGRITY_MISMATCH`,
 * compiler/theme-dependency-install.ts). A Live Preview cannot repair it; a
 * build installs the packages again and replaces the archive, so the remedy
 * is the same one button.
 */
export const PREVIEW_PACKAGES_ARCHIVE_DAMAGED_CODE =
  "THEME_DEPS_INTEGRITY_MISMATCH";

/** Why the notice is shown: no build installed the set, or its archive is bad. */
export type PackagesNoticeReason = "not-installed" | "archive-damaged";

/** Which of the two refusals a preview start's answer is, if either. */
export function themePackagesNoticeReason(
  answer: Readonly<{ success: boolean; error?: string }> | null | undefined,
): PackagesNoticeReason | null {
  if (answer?.success !== false) return null;
  if (answer.error === PREVIEW_PACKAGES_NOT_INSTALLED_CODE) {
    return "not-installed";
  }
  if (answer.error === PREVIEW_PACKAGES_ARCHIVE_DAMAGED_CODE) {
    return "archive-damaged";
  }
  return null;
}

/** Whether a preview start's answer is one of the refusals a build repairs. */
export function isThemePackagesNotInstalled(
  answer: Readonly<{ success: boolean; error?: string }> | null | undefined,
): boolean {
  return themePackagesNoticeReason(answer) !== null;
}

/**
 * How the build the notice asked for ended. `failed` is a build that ran and
 * did not succeed; `not-run` one that never started or whose end is not
 * known (refused before it began, abandoned, still running).
 */
export type PackagesBuildOutcome = "succeeded" | "failed" | "not-run";

/** What `getThemePackagesState` answers. */
export type PackagesInstallState = Readonly<{
  state: "ready" | "installing" | "missing";
  installKey: string | null;
}>;

const CHECK_EVERY_MS = 4_000;
const CHECKS_UNANSWERED = 3;
/**
 * The sets a preview was started again for on this page: one that is refused
 * once more with the set stored gets the button, not another start.
 */
const restartedFor = new Set<string>();

/**
 * Why the canvas is empty when a Theme brings a new or changed
 * lockfile: a Live Preview container has no network and installs
 * nothing, so it runs on the set a build installed and archived, and no
 * build has installed this lockfile yet.
 *
 * One action (lead decision, 2026-12-17): the button starts that build
 * (`onBuild`), and once the build has run, the preview is started again
 * without another press (`onRestart`). Also after a build that failed: a
 * build installs and archives the packages before it compiles anything, so
 * one that failed later has still installed them. If it had not, the start
 * is refused the same way and this notice is back. A build that did not run
 * restarts nothing; the reason is shown where builds show theirs, and the
 * button can be pressed again.
 */
export function PreviewPackagesNotInstalledNotice({
  onCheck,
  reason = "not-installed",
  building,
  onBuild,
  onRestart,
}: {
  /**
   * Whether the packages are being installed without a build: they are after
   * every save or import that changes them. Without it, only a build does.
   */
  onCheck?: (installKey?: string) => Promise<PackagesInstallState | null>;
  /** Which refusal the preview start answered with. */
  reason?: PackagesNoticeReason;
  /** A build is running, started here or anywhere else in the editor. */
  building: boolean;
  /** Starts the build that installs the packages, and says how it ended. */
  onBuild: () => Promise<PackagesBuildOutcome>;
  /** Starts the Live Preview again. */
  onRestart: () => void;
}) {
  const [own, setOwn] = useState<"idle" | "building" | "not-run">("idle");
  // A second press before the first render with `building` set.
  const pressedRef = useRef(false);
  const busy = building || own === "building";
  const [ahead, setAhead] = useState<"unknown" | "installing" | "none">(
    onCheck && reason === "not-installed" ? "unknown" : "none",
  );
  const latest = useRef({ onCheck, onRestart });
  latest.current = { onCheck, onRestart };
  const watching = ahead !== "none" && !busy;
  useEffect(() => {
    if (!watching) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let left = false;
    let key: string | undefined;
    let unanswered = 0;
    const ask = async () => {
      const answer = await latest.current.onCheck?.(key).catch(() => null);
      if (left) return;
      if (!answer) {
        unanswered += 1;
        if (unanswered >= CHECKS_UNANSWERED) return setAhead("none");
      } else {
        unanswered = 0;
        key = answer.installKey ?? undefined;
        if (answer.state === "ready" && key && !restartedFor.has(key)) {
          restartedFor.add(key);
          latest.current.onRestart();
          return;
        }
        if (answer.state !== "installing") return setAhead("none");
        setAhead("installing");
      }
      timer = setTimeout(() => void ask(), CHECK_EVERY_MS);
    };
    void ask();
    return () => {
      left = true;
      clearTimeout(timer);
    };
  }, [watching]);

  const install = useCallback(async () => {
    if (pressedRef.current || building) return;
    pressedRef.current = true;
    setOwn("building");
    let outcome: PackagesBuildOutcome = "not-run";
    try {
      outcome = await onBuild();
    } catch {
      outcome = "not-run";
    } finally {
      pressedRef.current = false;
    }
    setOwn(outcome === "not-run" ? "not-run" : "idle");
    if (outcome !== "not-run") onRestart();
  }, [building, onBuild, onRestart]);

  if (watching) {
    // Nothing is said until it is known which of the two it is.
    if (ahead === "unknown") return null;
    return (
      <div
        role="status"
        data-slot="preview-packages-installing"
        className="absolute left-1/2 top-16 z-50 flex w-[min(30rem,calc(100%-2rem))] -translate-x-1/2 items-start gap-3 rounded-lg border bg-background/95 p-3 text-sm shadow-lg backdrop-blur-sm"
      >
        <LoaderCircle className="mt-0.5 size-4 shrink-0 animate-spin text-muted-foreground" />
        <div className="min-w-0 space-y-1">
          <p className="font-medium text-foreground">
            Installing your site&apos;s packages…
          </p>
          <p className="text-xs text-muted-foreground">
            This happens once after an import or a package change and can take
            a few minutes. The preview then starts by itself.
          </p>
        </div>
      </div>
    );
  }

  return (
    <div
      role="alert"
      data-slot="preview-packages-not-installed"
      data-state={busy ? "building" : own}
      data-reason={reason}
      className="absolute left-1/2 top-16 z-50 flex w-[min(30rem,calc(100%-2rem))] -translate-x-1/2 items-start gap-3 rounded-lg border border-amber-500/40 bg-background/95 p-3 text-sm shadow-lg backdrop-blur-sm"
    >
      <PackagePlus className="mt-0.5 size-4 shrink-0 text-amber-500" />
      <div className="min-w-0 space-y-2">
        {reason === "archive-damaged" ? (
          <>
            <p className="font-medium text-foreground">
              This Theme&apos;s stored packages failed their check.
            </p>
            <p className="text-xs text-muted-foreground">
              Live Preview runs on the packages a build installs from the
              project&apos;s lockfile, and the
              stored copy of them is damaged, so nothing was installed from
              it. Build once: the packages are installed again and the stored
              copy replaced, and Live Preview then starts by itself.
            </p>
          </>
        ) : (
          <>
            <p className="font-medium text-foreground">
              This Theme&apos;s packages are not installed yet.
            </p>
            <p className="text-xs text-muted-foreground">
              Live Preview runs on the packages a build installs from the
              project&apos;s lockfile, and no
              build has installed this lockfile yet. Build once: the packages
              are installed and kept, and Live Preview then starts by itself.
            </p>
          </>
        )}
        {own === "not-run" && !busy ? (
          <p className="text-xs text-foreground">
            The build did not run to its end, so the packages are not
            installed. Its message says why; fix that and try again.
          </p>
        ) : null}
        <Button
          type="button"
          variant="outline"
          size="sm"
          className="gap-1.5"
          disabled={busy}
          onClick={() => void install()}
        >
          {busy ? <LoaderCircle className="size-3.5 animate-spin" /> : null}
          {busy
            ? "Installing packages…"
            : "Install packages and start preview"}
        </Button>
      </div>
    </div>
  );
}
