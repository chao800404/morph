import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  THEME_DEPS_INTEGRITY_MISMATCH,
  THEME_DEPS_NOT_INSTALLED,
} from "@/lib/storefront/compiler/theme-dependency-install";
import {
  PREVIEW_PACKAGES_ARCHIVE_DAMAGED_CODE,
  PREVIEW_PACKAGES_NOT_INSTALLED_CODE,
  PreviewPackagesNotInstalledNotice,
  isThemePackagesNotInstalled,
  themePackagesNoticeReason,
  type PackagesBuildOutcome,
} from "./preview-packages-not-installed-notice";

/**
 * A Theme with a new or changed lockfile: Live Preview installs nothing, so
 * its start is refused (THEME_DEPS_NOT_INSTALLED) until a build has installed
 * and archived the packages. The editor says so and offers one button: it
 * builds, and once the build has run the preview is started again without
 * another press.
 */
afterEach(cleanup);

describe("which answer of a preview start this is", () => {
  it("reads the code the preview server answers with", () => {
    expect(PREVIEW_PACKAGES_NOT_INSTALLED_CODE).toBe(THEME_DEPS_NOT_INSTALLED);
  });

  it("is the refusal that carries the packages' code, and nothing else", () => {
    expect(
      isThemePackagesNotInstalled({
        success: false,
        error: "THEME_DEPS_NOT_INSTALLED",
      }),
    ).toBe(true);
    expect(
      isThemePackagesNotInstalled({ success: false, error: "preview-server-start" }),
    ).toBe(false);
    expect(
      isThemePackagesNotInstalled({
        success: false,
        error: "UNSUPPORTED_THEME_TOOLCHAIN",
      }),
    ).toBe(false);
    expect(
      isThemePackagesNotInstalled({ success: true, error: "THEME_DEPS_NOT_INSTALLED" }),
    ).toBe(false);
    expect(isThemePackagesNotInstalled(undefined)).toBe(false);
    expect(isThemePackagesNotInstalled(null)).toBe(false);
  });

  // A build installs the set again and replaces an archive that failed its
  // check, so that refusal gets the same one button.
  it("is also the refusal of a stored archive that failed its check", () => {
    expect(PREVIEW_PACKAGES_ARCHIVE_DAMAGED_CODE).toBe(
      THEME_DEPS_INTEGRITY_MISMATCH,
    );
    const damaged = { success: false, error: "THEME_DEPS_INTEGRITY_MISMATCH" };
    expect(isThemePackagesNotInstalled(damaged)).toBe(true);
    expect(themePackagesNoticeReason(damaged)).toBe("archive-damaged");
    expect(
      themePackagesNoticeReason({
        success: false,
        error: "THEME_DEPS_NOT_INSTALLED",
      }),
    ).toBe("not-installed");
    // Other refusals of the packages are not repaired by a build.
    for (const error of [
      "THEME_DEPS_ARCHIVE_FAILED",
      "THEME_DEPS_RESTORE_FAILED",
      "preview-dependencies",
    ]) {
      expect(themePackagesNoticeReason({ success: false, error })).toBeNull();
    }
    expect(
      themePackagesNoticeReason({
        success: true,
        error: "THEME_DEPS_INTEGRITY_MISMATCH",
      }),
    ).toBeNull();
  });
});

describe("the notice", () => {
  const button = () => screen.getByRole("button");

  it("says what is missing and offers exactly one action", () => {
    render(
      <PreviewPackagesNotInstalledNotice
        building={false}
        onBuild={async () => "succeeded"}
        onRestart={() => {}}
      />,
    );
    expect(screen.getByRole("alert").textContent).toContain(
      "packages are not installed yet",
    );
    expect(screen.getAllByRole("button")).toHaveLength(1);
    expect(button().textContent).toContain("Install packages and start preview");
    expect((button() as HTMLButtonElement).disabled).toBe(false);
  });

  it("says the stored packages are damaged, with the same one action that rebuilds and restarts", async () => {
    const onBuild = vi.fn(async (): Promise<PackagesBuildOutcome> => "succeeded");
    const onRestart = vi.fn();
    render(
      <PreviewPackagesNotInstalledNotice
        reason="archive-damaged"
        building={false}
        onBuild={onBuild}
        onRestart={onRestart}
      />,
    );
    const alert = screen.getByRole("alert");
    expect(alert.getAttribute("data-reason")).toBe("archive-damaged");
    expect(alert.textContent).toContain("stored packages failed their check");
    expect(alert.textContent).not.toContain("not installed yet");
    expect(screen.getAllByRole("button")).toHaveLength(1);
    fireEvent.click(button());
    expect(onBuild).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(onRestart).toHaveBeenCalledTimes(1));
  });

  it("builds on the press, and starts the preview again by itself once the build succeeded", async () => {
    let finish!: (outcome: PackagesBuildOutcome) => void;
    const onBuild = vi.fn(
      () => new Promise<PackagesBuildOutcome>((resolve) => (finish = resolve)),
    );
    const onInstalled = vi.fn();
    render(
      <PreviewPackagesNotInstalledNotice
        building={false}
        onBuild={onBuild}
        onRestart={onInstalled}
      />,
    );
    fireEvent.click(button());
    expect(onBuild).toHaveBeenCalledTimes(1);
    // Nothing restarts while the build runs, and a second press builds nothing.
    await waitFor(() =>
      expect((button() as HTMLButtonElement).disabled).toBe(true),
    );
    expect(button().textContent).toContain("Installing packages");
    fireEvent.click(button());
    expect(onBuild).toHaveBeenCalledTimes(1);
    expect(onInstalled).not.toHaveBeenCalled();

    finish("succeeded");
    await waitFor(() => expect(onInstalled).toHaveBeenCalledTimes(1));
  });

  // The install and its archive come before anything of the Theme is
  // compiled, so a build that failed afterwards has installed the packages.
  it("starts the preview again after a build that ran and failed, too", async () => {
    const onRestart = vi.fn();
    render(
      <PreviewPackagesNotInstalledNotice
        building={false}
        onBuild={async () => "failed"}
        onRestart={onRestart}
      />,
    );
    fireEvent.click(button());
    await waitFor(() => expect(onRestart).toHaveBeenCalledTimes(1));
    expect(screen.getByRole("alert").textContent).not.toContain(
      "did not run to its end",
    );
  });

  it("does not start the preview when the build did not run, says so, and can be pressed again", async () => {
    const onBuild = vi.fn(async (): Promise<PackagesBuildOutcome> => "not-run");
    const onInstalled = vi.fn();
    render(
      <PreviewPackagesNotInstalledNotice
        building={false}
        onBuild={onBuild}
        onRestart={onInstalled}
      />,
    );
    fireEvent.click(button());
    await waitFor(() =>
      expect(screen.getByRole("alert").textContent).toContain(
        "The build did not run to its end",
      ),
    );
    expect(onInstalled).not.toHaveBeenCalled();
    expect((button() as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(button());
    await waitFor(() => expect(onBuild).toHaveBeenCalledTimes(2));
  });

  it("waits, without offering a second build, while a build started elsewhere is running", () => {
    const onBuild = vi.fn(async (): Promise<PackagesBuildOutcome> => "succeeded");
    render(
      <PreviewPackagesNotInstalledNotice
        building
        onBuild={onBuild}
        onRestart={() => {}}
      />,
    );
    expect((button() as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(button());
    expect(onBuild).not.toHaveBeenCalled();
  });

  describe("while the packages are installed without a build", () => {
    const show = (states: string[], key: string) => {
      const onCheck = vi.fn(async (_key?: string) => ({
        state: (states.length > 1 ? states.shift() : states[0]) as "ready",
        installKey: key,
      }));
      const onRestart = vi.fn();
      const view = () =>
        render(
          <PreviewPackagesNotInstalledNotice
            building={false}
            onCheck={onCheck}
            onBuild={async () => "succeeded"}
            onRestart={onRestart}
          />,
        );
      return { onCheck, onRestart, view, ...view() };
    };
    const pass = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
    beforeEach(() => void vi.useFakeTimers());
    afterEach(() => void vi.useRealTimers());

    it("says so, asks for nothing, and starts the preview when they are there", async () => {
      const { onCheck, onRestart } = show(["installing", "installing", "ready"], "k1");
      await pass(0);
      expect(screen.getByRole("status").textContent).toContain("Installing your site");
      expect(screen.queryByRole("button")).toBeNull();
      expect(onRestart).not.toHaveBeenCalled();
      await pass(8_000);
      expect(onRestart).toHaveBeenCalledTimes(1);
      // Later questions name the set, so no source is read again.
      expect(onCheck.mock.calls.map(([key]) => key)).toEqual([undefined, "k1", "k1"]);
      await pass(60_000);
      expect(onRestart).toHaveBeenCalledTimes(1);
    });

    it("offers the button when nobody is installing them", async () => {
      show(["installing", "missing"], "k2");
      await pass(4_000);
      expect(button().textContent).toContain("Install packages and start preview");
    });

    it("does not start a preview over and over for a set it already started for", async () => {
      const first = show(["ready"], "k3");
      await pass(0);
      expect(first.onRestart).toHaveBeenCalledTimes(1);
      first.unmount();
      first.view();
      await pass(0);
      expect(first.onRestart).toHaveBeenCalledTimes(1);
      expect(button().textContent).toContain("Install packages");
    });
  });
});
