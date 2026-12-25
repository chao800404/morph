import { hoistColocatedContentFieldsForPreview } from "../ast/hoist-colocated-content-fields";
import { injectPreviewBindings } from "../ast/inject-preview-bindings";
import { COLOCATED_CONTENT_FIELDS_EXPORT } from "../ast/theme-content-fields-source";
import { stripEditorMarkers } from "../ast/strip-editor-markers";
import { applyHideGuards } from "../ast/theme-hide-guard";
import { isHideGuardedModule } from "../ast/theme-hide-capability";
import { normalizeThemeSourcePath } from "../ast/theme-content-binding";
import { deriveThemeDocumentLayoutPath } from "../compiler/theme-route-sections";

/**
 * The TSX/JSX file-language layer: what Morph does to a Theme's source files,
 * independent of which framework serves or builds them.
 *
 * docs/multi-runtime-theme-plan.md keeps two layers apart: a framework adapter
 * (`src/lib/storefront/theme-framework/`) decides how a project is previewed,
 * built and shipped; a file-language adapter decides how a file is parsed,
 * located and rewritten. This module is the second kind, for `.tsx`/`.jsx`.
 * Another file language (`.astro`, `.vue`) gets its own module of this shape.
 *
 * The functions are the same passes Morph already ran, gathered so the
 * workspace planner and the Live Preview file sync call one place.
 */

type SourceFile = Readonly<{ path: string; content: string }>;

/**
 * Editor identity and Fast Refresh preparation, for files served by a Live
 * Preview.
 *
 * Identity is written before the declaration is lifted, and the lift moves no
 * byte: injection reads `contentFields` to know which names are really fields,
 * and that reading only works while the module still exports it. Run the other
 * way round, every row field would be judged undeclared and nothing repeated
 * would be editable.
 */
export function prepareSourcesForLivePreview(
  files: readonly SourceFile[],
  options: Readonly<{
    hideGuards?: boolean;
    targetPaths?: ReadonlySet<string>;
  }> = {},
) {
  const bindings = injectPreviewBindings(files, options);
  const hoist = hoistColocatedContentFieldsForPreview(bindings.files, {
    targetPaths: options.targetPaths,
  });
  return { bindings, hoist, files: hoist.files };
}

/**
 * An incremental Code save still needs the whole saved source graph so the
 * binding analyser can resolve imports and component declarations. The
 * edited files override that same-generation snapshot for analysis.
 *
 * Returned for writing: the edited paths, and every module Morph's hide
 * guard can be written into (the route modules and the document layout,
 * `isHideGuardedModule`), prepared from the same snapshot. Whether a
 * section can be hidden is decided over the whole Theme, so an edit to one
 * module can add a guard to a route, or take one away, without touching it;
 * the running preview must carry that route as a full layout of the same
 * source would. A module whose prepared output did not change is reported
 * unchanged by the write and not rewritten.
 *
 * When no pass can change what is written, the files are returned as sent.
 * `src/pages/` counts too: the route manifest is judged against `snapshot`,
 * so what it holds there must be what the preview holds.
 */
export function prepareChangedSourcesForLivePreview(
  changedFiles: readonly SourceFile[],
  sourceFiles: readonly SourceFile[],
  options: Readonly<{ includeSnapshot?: boolean }> = {},
) {
  const changedPaths = new Set(changedFiles.map((file) => file.path));
  // Short-lived `{ path, content }` copies let the passes share parsed ASTs
  // within this call without pinning them in `theme-source-ast`'s WeakMap onto
  // caller `sourceFiles` or `changedFiles` objects that stay alive during I/O.
  const analysisFiles = new Map(
    sourceFiles.map((file) => [
      file.path,
      { path: file.path, content: file.content },
    ]),
  );
  for (const file of changedFiles) {
    analysisFiles.set(file.path, { path: file.path, content: file.content });
  }

  const snapshot = [...analysisFiles.values()];
  const guardable = guardableModules(snapshot);
  const touchesRoutes = (path: string) =>
    path.startsWith("src/routes/") || path.startsWith("src/pages/");
  const needsPagesRewrite = snapshot.some(
    (file) => file.path.startsWith("src/pages/") && passesRewrite(file),
  );
  if (
    guardable.length === 0 &&
    !changedFiles.some(passesRewrite) &&
    !needsPagesRewrite
  ) {
    return { files: [...changedFiles], snapshot };
  }

  const needsFullSnapshot =
    options.includeSnapshot !== false ||
    needsPagesRewrite ||
    changedFiles.some((file) => touchesRoutes(file.path)) ||
    guardable.some(touchesRoutes);
  const targetPaths = needsFullSnapshot
    ? undefined
    : new Set([...changedPaths, ...guardable]);

  const prepared = prepareSourcesForLivePreview(
    snapshot,
    targetPaths ? { targetPaths } : {},
  );
  // Detach returned entries from the short-lived analysis objects so unmodified
  // pass-through files cannot keep WeakMap-cached ASTs alive after returning.
  const detachedSnapshot = prepared.files.map((file) => ({
    path: file.path,
    content: file.content,
  }));
  const preparedByPath = new Map(
    detachedSnapshot.map((file) => [file.path, file]),
  );

  return {
    /** Every file of the snapshot, as the running preview now holds it. */
    snapshot: detachedSnapshot,
    files: [
      ...changedFiles.flatMap((file) => {
        const output = preparedByPath.get(file.path);
        return output && changedPaths.has(output.path) ? [output] : [];
      }),
      ...guardable.flatMap((path) => {
        if (changedPaths.has(path)) return [];
        const output = preparedByPath.get(path);
        return output ? [output] : [];
      }),
    ],
  };
}

/**
 * Whether the preview passes can write this file differently from its source.
 *
 * Identity is written into JSX modules only, and the lift touches only a
 * module that exports `contentFields`; an `.astro` file with frontmatter is
 * not one it can read. So a save of a page, a stylesheet or plain logic on a
 * Theme without guardable modules (an Astro site) needs none of the work.
 */
function passesRewrite(file: SourceFile): boolean {
  if (/\.(tsx|jsx)$/.test(file.path)) return true;
  if (!file.content.includes(COLOCATED_CONTENT_FIELDS_EXPORT)) return false;
  return !(
    file.path.endsWith(".astro") && file.content.trimStart().startsWith("---")
  );
}

/** The paths of the modules Morph's hide guard can be written into. */
function guardableModules(files: readonly SourceFile[]): string[] {
  const normalized = files.map((file) => ({
    path: normalizeThemeSourcePath(file.path),
    content: file.content,
  }));
  const layoutPath = deriveThemeDocumentLayoutPath(normalized);
  return files
    .filter((file) =>
      isHideGuardedModule(normalizeThemeSourcePath(file.path), layoutPath),
    )
    .map((file) => file.path);
}

/**
 * A build ships none of the editor's attributes. The Theme's stored source
 * keeps them — that is where a hand-written marker is doing its job — but a
 * shopper has no use for them.
 *
 * It does ship Morph's hide guard (M3 Hide, `theme-hide-guard.ts`), the same
 * one the Live Preview runs, so a hidden section disappears from the
 * published site exactly as it does from the preview. The guard is applied
 * to the files as built (markers stripped), which are the files analysed.
 * Its version is part of the build's compiler identity
 * (`withThemeStartBuildIdentity`).
 */
export function prepareSourcesForBuild(
  files: readonly SourceFile[],
  options: Readonly<{ hideGuards?: boolean }> = {},
) {
  const stripped = stripEditorMarkers(files);
  if (options.hideGuards === false) return { ...stripped, hideGuarded: {} };
  const guarded = applyHideGuards(stripped.files);
  return { ...stripped, files: guarded.files, hideGuarded: guarded.guarded };
}
