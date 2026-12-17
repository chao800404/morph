import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { THEME_DEPS_NOT_INSTALLED } from "@/lib/storefront/compiler/theme-dependency-install";
import {
  PREVIEW_PACKAGES_NOT_INSTALLED_CODE,
  PreviewPackagesNotInstalledNotice,
  isThemePackagesNotInstalled,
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
});
