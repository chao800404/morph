import {
  planGoogleTag,
  planGoogleTagRemoval,
  readGoogleTagState,
} from "@/lib/google-insights/google-tag-install";
import type {
  GoogleTagPlanAnswer,
  GoogleTagSettings,
  GoogleTagState,
} from "@/lib/google-insights/google-tag-settings";
import type {
  SaveThemeSourceFilesBatchItem,
  SaveThemeSourceFilesBatchOptions,
} from "@/lib/storefront/storage/theme-storage.types";

/**
 * Puts the Google tag into the site's own source: what would change
 * (`plan`), and the write of exactly that once someone has said yes
 * (`apply`). One batch and one revision of the draft; nothing is published.
 */
export class GoogleTagError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

export type GoogleTagDeps = Readonly<{
  /** The site's active Theme; null without one. */
  target(): Promise<{ storefrontId: string; themeId: string } | null>;
  readSource(
    storefrontId: string,
    themeId: string,
  ): Promise<Readonly<{
    framework: string | null;
    sourceGeneration: number;
    files: readonly Readonly<{
      id: string;
      path: string;
      version: number;
      content: string;
    }>[];
    /** Paths whose text is not among `files`. */
    unread: readonly string[];
  }> | null>;
  save(
    storefrontId: string,
    themeId: string,
    files: SaveThemeSourceFilesBatchItem[],
    options: SaveThemeSourceFilesBatchOptions,
  ): Promise<unknown>;
}>;

type Reading = Pick<GoogleTagDeps, "target" | "readSource">;

async function read(deps: Reading) {
  const target = await deps.target();
  const source =
    target && (await deps.readSource(target.storefrontId, target.themeId));
  if (!target || !source) {
    throw new GoogleTagError(
      "NOT_FOUND",
      "Create the site before adding a Google tag.",
    );
  }
  return { target, source };
}

export async function readGoogleTagCore(
  deps: Reading,
): Promise<GoogleTagState> {
  const { files, unread } = (await read(deps)).source;
  return readGoogleTagState(files, unread);
}

async function plan(deps: Reading, settings: GoogleTagSettings | null) {
  const { target, source } = await read(deps);
  const { framework, files } = source;
  const planned = settings
    ? planGoogleTag({ framework, files, settings })
    : planGoogleTagRemoval({ framework, files });
  if (!planned.ok) throw new GoogleTagError("NOT_CERTAIN", planned.reason);
  return { target, source, changes: planned.changes };
}

export async function planGoogleTagCore(
  deps: Reading,
  settings: GoogleTagSettings | null,
): Promise<GoogleTagPlanAnswer> {
  const { target, source, changes } = await plan(deps, settings);
  return {
    themeId: target.themeId,
    sourceGeneration: source.sourceGeneration,
    changes,
  };
}

export async function applyGoogleTagCore(
  deps: GoogleTagDeps,
  input: {
    settings: GoogleTagSettings | null;
    themeId: string;
    expectedSourceGeneration: number;
    actorUserId?: string;
  },
): Promise<void> {
  const { target, source, changes } = await plan(deps, input.settings);
  if (
    target.themeId !== input.themeId ||
    source.sourceGeneration !== input.expectedSourceGeneration
  ) {
    throw new GoogleTagError(
      "SOURCE_GENERATION_CONFLICT",
      "The site's code changed meanwhile, so nothing was written. Review the changes again.",
    );
  }
  if (changes.length === 0) return;
  const now = new Map(source.files.map((file) => [file.path, file]));
  const known = (path: string) => {
    const file = now.get(path)!;
    return { expectedFileId: file.id, expectedVersion: file.version };
  };
  await deps.save(
    target.storefrontId,
    target.themeId,
    changes.flatMap(({ path, before, after }) =>
      after === null
        ? []
        : [
            before === null
              ? { path, content: after, expectMissing: true as const }
              : { path, content: after, ...known(path) },
          ],
    ),
    {
      expectedSourceGeneration: source.sourceGeneration,
      deletions: changes.flatMap(({ path, after }) =>
        after === null ? [{ path, ...known(path) }] : [],
      ),
      createRevision: true,
      revisionMessage: input.settings
        ? "Set the Google tag"
        : "Remove the Google tag",
      createdBy: input.actorUserId,
    },
  );
}
