import { sha256Hex } from "@/lib/storefront/site-bindings/site-d1-migration-files";
import {
  movedByRelock,
  planThemeRelock,
  relockTheme,
  type ThemeRelockSession,
} from "@/lib/storefront/compiler/theme-relock";
import { planThemeDependencyInstall } from "@/lib/storefront/compiler/theme-dependency-install";
import { planNativeAstroBuild } from "@/lib/storefront/theme-framework/astro-native-build";
import {
  planCloudflareSetup,
  type CloudflareSetupPackage,
  type CloudflareSetupPlan,
} from "@/lib/storefront/theme-framework/cloudflare-setup";
import { planNativeStartBuild } from "@/lib/storefront/theme-framework/tanstack-start-native-build";
import type {
  SaveThemeSourceFilesBatchItem,
  SaveThemeSourceFilesBatchOptions,
} from "@/lib/storefront/storage/theme-storage.types";

/**
 * "Confirm, then convert": what a project without a Cloudflare setup would be
 * given (`inspect`), and the write of exactly that once the author has said
 * yes (`apply`). The write is one batch and one revision, so it is taken back
 * as any other version is; until every check has passed nothing is written.
 */
export class ThemeCloudflareSetupError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

type SetupEntry = Readonly<{
  id: string;
  path: string;
  version: number;
  /** Absent for a file whose bytes are not held in the workspace's rows. */
  content?: string | null;
}>;

export type ThemeCloudflareSetupInspection = Readonly<{
  sourceGeneration: number;
}> &
  (
    | Readonly<{ kind: "none" }>
    | Readonly<{ kind: "refused"; message: string }>
    | Readonly<{
        kind: "ready";
        planDigest: string;
        added: readonly string[];
        changed: readonly string[];
        packages: readonly CloudflareSetupPackage[];
        removes: readonly string[];
        notices: readonly string[];
      }>
  );

export type ThemeCloudflareSetupDeps = Readonly<{
  readWorkspace(
    storefrontId: string,
    themeId: string,
  ): Promise<Readonly<{
    sourceGeneration: number;
    entries: readonly SetupEntry[];
  }> | null>;
  openSession(): Promise<ThemeRelockSession>;
  /** Lets a container stop after the answer has been given. */
  keepAlive?(work: Promise<unknown>): void;
  save(
    storefrontId: string,
    themeId: string,
    files: SaveThemeSourceFilesBatchItem[],
    options: SaveThemeSourceFilesBatchOptions,
  ): Promise<{ sourceGeneration?: number }>;
}>;

type Target = Readonly<{ storefrontId: string; themeId: string }>;
type ReadyPlan = Extract<CloudflareSetupPlan, { kind: "ready" }>;

const LOCKFILE =
  /^(?:package-lock\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lock)$/;

const planNativeBuild = (
  plan: ReadyPlan,
  files: readonly Readonly<{ path: string; content: string }>[],
) =>
  plan.framework === "astro"
    ? planNativeAstroBuild(files, { toolchain: plan.toolchain })
    : planNativeStartBuild(files);

async function readPlan(deps: ThemeCloudflareSetupDeps, target: Target) {
  const workspace = await deps.readWorkspace(
    target.storefrontId,
    target.themeId,
  );
  if (!workspace) {
    throw new ThemeCloudflareSetupError(
      "THEME_NOT_FOUND",
      "Theme not found or does not belong to this storefront.",
    );
  }
  const files = workspace.entries.map(({ path, content }) => ({
    path,
    content: content ?? "",
  }));
  const large = workspace.entries.find(
    ({ path, content }) => typeof content !== "string" && LOCKFILE.test(path),
  );
  let plan = planCloudflareSetup(files);
  if (plan.kind !== "none" && large) {
    plan = {
      kind: "refused",
      code: "CLOUDFLARE_SETUP_UNSUPPORTED",
      message: `${large.path} is larger than Morph can write again. Set up Cloudflare in the project, then import it again.`,
    };
  }
  const byPath = new Map(files.map((file) => [file.path, file.content]));
  const next = new Map(byPath);
  if (plan.kind === "ready") {
    for (const edit of plan.edits) next.set(edit.path, edit.content);
    const relock = planThemeRelock(
      new Map([...byPath, ["package.json", next.get("package.json")!]]),
    );
    if (!relock.ok) {
      plan = {
        kind: "refused",
        code: "CLOUDFLARE_SETUP_UNSUPPORTED",
        message: relock.message,
      };
    } else {
      // What the build would say of the result is part of what is agreed to.
      const built = planNativeBuild(
        plan,
        [...next].map(([path, content]) => ({ path, content })),
      );
      if (built.ok) {
        plan = {
          ...plan,
          notices: [
            ...new Set([
              ...plan.notices,
              ...(built.warnings ?? []).map((warning) => warning.message),
            ]),
          ],
        };
      }
      return { workspace, byPath, next, plan, relock };
    }
  }
  return { workspace, byPath, next, plan, relock: null };
}

/** Everything the author's yes is a yes to. */
async function digestOf(
  target: Target,
  sourceGeneration: number,
  plan: ReadyPlan,
  relock: Readonly<{ command: string; files: readonly unknown[] }>,
) {
  return sha256Hex(
    JSON.stringify([
      "cloudflare-setup-1",
      target.storefrontId,
      target.themeId,
      sourceGeneration,
      plan.toolchain.id,
      plan.edits,
      plan.packages,
      plan.removes,
      plan.notices,
      relock.command,
      relock.files,
    ]),
  );
}

export async function inspectThemeCloudflareSetupCore(
  deps: Pick<ThemeCloudflareSetupDeps, "readWorkspace">,
  target: Target,
): Promise<ThemeCloudflareSetupInspection> {
  const { workspace, plan, relock } = await readPlan(
    deps as ThemeCloudflareSetupDeps,
    target,
  );
  const { sourceGeneration } = workspace;
  if (plan.kind === "none") return { sourceGeneration, kind: "none" };
  if (plan.kind === "refused" || !relock) {
    return {
      sourceGeneration,
      kind: "refused",
      message: plan.kind === "refused" ? plan.message : "",
    };
  }
  return {
    sourceGeneration,
    kind: "ready",
    planDigest: await digestOf(target, sourceGeneration, plan, relock),
    added: plan.edits.filter((edit) => edit.isNew).map((edit) => edit.path),
    changed: [
      ...plan.edits.filter((edit) => !edit.isNew).map((edit) => edit.path),
      relock.lockfilePath,
    ],
    packages: plan.packages,
    removes: plan.removes,
    notices: plan.notices,
  };
}

export async function applyThemeCloudflareSetupCore(
  deps: ThemeCloudflareSetupDeps,
  input: Target &
    Readonly<{
      expectedSourceGeneration: number;
      planDigest: string;
      actorUserId?: string;
    }>,
): Promise<{ sourceGeneration: number }> {
  const { workspace, byPath, next, plan, relock } = await readPlan(deps, input);
  if (
    workspace.sourceGeneration !== input.expectedSourceGeneration ||
    plan.kind !== "ready" ||
    !relock ||
    (await digestOf(input, workspace.sourceGeneration, plan, relock)) !==
      input.planDigest
  ) {
    throw new ThemeCloudflareSetupError(
      "SOURCE_GENERATION_CONFLICT",
      "The project changed since this list was made. Review the list again.",
    );
  }

  const session = await deps.openSession();
  let relocked: Awaited<ReturnType<typeof relockTheme>>;
  try {
    relocked = await relockTheme(session, relock);
  } finally {
    const stopped = Promise.resolve(session.destroy()).catch(() => undefined);
    if (deps.keepAlive) deps.keepAlive(stopped);
    else await stopped;
  }
  if (!relocked.ok) {
    throw new ThemeCloudflareSetupError(
      "CLOUDFLARE_SETUP_RELOCK_FAILED",
      relocked.message,
    );
  }
  next.set(relock.lockfilePath, relocked.content);

  const unusable = (reason: string) =>
    new ThemeCloudflareSetupError(
      "CLOUDFLARE_SETUP_UNSUPPORTED",
      `The project would not build with this setup, so nothing was changed. ${reason}`,
    );
  const moved = movedByRelock(
    byPath,
    next,
    new Set(plan.packages.map((entry) => entry.name)),
  );
  if (moved.length > 0) {
    throw unusable(
      `Writing the lockfile again would also move ${moved.slice(0, 5).join(", ")}${moved.length > 5 ? ` and ${moved.length - 5} more` : ""}.`,
    );
  }
  const files = [...next].map(([path, content]) => ({ path, content }));
  const install = planThemeDependencyInstall(files, plan.toolchain);
  if (!install.ok) throw unusable(install.message);
  if (!install.install) {
    throw unusable(
      install.notUsed?.message ?? "Its packages would not be installed.",
    );
  }
  const build = planNativeBuild(plan, files);
  if (!build.ok) throw unusable(build.message);

  const entries = new Map(
    workspace.entries.map((entry) => [entry.path, entry]),
  );
  const written = [
    ...plan.edits.map(({ path, content }) => ({ path, content })),
    { path: relock.lockfilePath, content: relocked.content },
  ].filter(({ path, content }) => byPath.get(path) !== content);
  const saved = await deps.save(
    input.storefrontId,
    input.themeId,
    written.map(({ path, content }) => {
      const entry = entries.get(path);
      return entry
        ? {
            path,
            content,
            expectedFileId: entry.id,
            expectedVersion: entry.version,
          }
        : { path, content, expectMissing: true };
    }) as SaveThemeSourceFilesBatchItem[],
    {
      expectedSourceGeneration: workspace.sourceGeneration,
      createRevision: true,
      revisionMessage: "Set up Cloudflare",
      createdBy: input.actorUserId,
    },
  );
  return {
    sourceGeneration: saved.sourceGeneration ?? workspace.sourceGeneration + 1,
  };
}
