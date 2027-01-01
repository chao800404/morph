import { planThemeDependencyInstall } from "./compiler/theme-dependency-install";
import { isThemeStartConfigPath } from "./compiler/theme-start-toolchain";
import type { ReadyImport } from "./source-import";
import { THEME_PACKAGE_FILE_PATHS } from "./theme-framework/theme-package-files";
import type { ThemeFrameworkId } from "./theme-framework/theme-framework.types";
import { selectThemeToolchain } from "./theme-framework/theme-toolchain-selection";

/**
 * What a preview and a build would refuse the chosen files' packages with, or
 * null: asked before the upload, while the author still has the project open.
 * It runs in the browser, so nothing it imports may need Node.
 */
export async function importPackageRefusal(
  chosen: ReadyImport["files"],
  framework: ThemeFrameworkId,
  ownStartPackages: boolean,
): Promise<string | null> {
  if (
    framework !== "astro" &&
    !(
      ownStartPackages &&
      chosen.some((file) => isThemeStartConfigPath(file.path))
    )
  ) {
    return null;
  }
  const files: { path: string; content: string }[] = [];
  for (const file of chosen) {
    if ("content" in file) {
      files.push({ path: file.path, content: file.content });
    } else if (THEME_PACKAGE_FILE_PATHS.includes(file.path)) {
      const content = new TextDecoder().decode(await file.read());
      files.push({ path: file.path, content });
    }
  }
  const plan = planThemeDependencyInstall(
    files,
    selectThemeToolchain(framework, files),
  );
  return plan.ok ? null : plan.message;
}
