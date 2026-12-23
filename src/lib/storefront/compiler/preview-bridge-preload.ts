import { GENERATED_PREVIEW_BRIDGE_SOURCES } from "./preview-bridge-sources.generated";
import { THEME_PREVIEW_BRIDGE_PATH } from "./theme-preview-bridge-entry";
import {
  THEME_PREVIEW_CONTENT_MODULE_PATH,
  THEME_PREVIEW_CONTENT_SNAPSHOT_MODULE_PATH,
} from "./theme-preview-content";

/**
 * Every module the preview's bridge is made of, by its workspace path.
 *
 * A dev server serves them one by one, and the browser learns of each only
 * from the module that imports it: four round trips, one after another,
 * before the editor hears from the page. Named in the page's head instead,
 * they are fetched beside each other. Fetched, not run: when each runs is
 * still decided by the import that asks for it.
 */
export const previewBridgeModulePaths = (): readonly string[] => [
  THEME_PREVIEW_BRIDGE_PATH,
  THEME_PREVIEW_CONTENT_MODULE_PATH,
  THEME_PREVIEW_CONTENT_SNAPSHOT_MODULE_PATH,
  ...GENERATED_PREVIEW_BRIDGE_SOURCES.map((module) => module.path),
];

export const previewBridgePreloadLinks = (): string =>
  previewBridgeModulePaths()
    .map((path) => `<link rel="modulepreload" href="/${path}">`)
    .join("");
