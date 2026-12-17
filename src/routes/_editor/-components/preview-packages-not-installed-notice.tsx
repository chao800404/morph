import { LoaderCircle, PackagePlus } from "lucide-react";
import { useCallback, useRef, useState } from "react";
import { Button } from "@/components/ui/button";

/**
 * The code a Live Preview start answers with when the Theme's lockfile names
 * a set of packages no build has installed yet
 * (`THEME_DEPS_NOT_INSTALLED`, compiler/theme-dependency-install.ts; the
 * test beside this file holds the two to the same word).
 */
export const PREVIEW_PACKAGES_NOT_INSTALLED_CODE = "THEME_DEPS_NOT_INSTALLED";

/** Whether a preview start's answer is that refusal. */
export function isThemePackagesNotInstalled(
  answer: Readonly<{ success: boolean; error?: string }> | null | undefined,
): boolean {
  return (
    answer?.success === false &&
    answer.error === PREVIEW_PACKAGES_NOT_INSTALLED_CODE
  );
}

/**
 * How the build the notice asked for ended. `failed` is a build that ran and
 * did not succeed; `not-run` one that never started or whose end is not
 * known (refused before it began, abandoned, still running).
 */
export type PackagesBuildOutcome = "succeeded" | "failed" | "not-run";

/**
 * Why the canvas is empty when a Theme brings a new or changed
 * `package-lock.json`: a Live Preview container has no network and installs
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
  building,
  onBuild,
  onRestart,
}: {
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

  return (
    <div
      role="alert"
      data-slot="preview-packages-not-installed"
      data-state={busy ? "building" : own}
      className="absolute left-1/2 top-16 z-50 flex w-[min(30rem,calc(100%-2rem))] -translate-x-1/2 items-start gap-3 rounded-lg border border-amber-500/40 bg-background/95 p-3 text-sm shadow-lg backdrop-blur-sm"
    >
      <PackagePlus className="mt-0.5 size-4 shrink-0 text-amber-500" />
      <div className="min-w-0 space-y-2">
        <p className="font-medium text-foreground">
          This Theme&apos;s packages are not installed yet.
        </p>
        <p className="text-xs text-muted-foreground">
          Live Preview runs on the packages a build installs from{" "}
          <span className="font-mono">package-lock.json</span>, and no build
          has installed this lockfile yet. Build once: the packages are
          installed and kept, and Live Preview then starts by itself.
        </p>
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
