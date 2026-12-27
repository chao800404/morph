import { BuildPreviewArtifactReadError } from "./build-preview-server.types";
import { artifactStorageKey } from "../../compiler/artifact-storage-key.mjs";
import type { R2BucketLike } from "../../compiler/cloudflare-r2-theme-build-artifact-store";
import {
  openStoredArtifact,
  storedArtifactVerifier,
  type StoredArtifactBody,
} from "../../compiler/stored-artifact-object";
import type { CanonicalThemeBuildManifest } from "../../compiler/theme-build-artifact-store.types";
import { svgIsolationHeadersFile } from "../../theme-svg-isolation";
import { composeStaticHeadersFile } from "../../theme-framework/pages-routing-config";
import {
  SITE_D1_MIGRATIONS_ARTIFACT_DIR,
  buildPreviewWorkerConfig,
  isPreviewLocalSettingsPath,
  parseSiteBindingDeclaration,
  previewD1MigrationsTarget,
} from "../../site-bindings/site-binding-preview";
import type { SiteBindingDeclaration } from "../../site-bindings/site-binding-types";
import { wranglerDeployConfig } from "../sandbox-wrangler-theme-worker-deployer";
import {
  GENERATED_WORKER_CONFIG_PATH,
  readGeneratedWorkerConfig,
} from "../storefront-release-reconciler";
import {
  planThemeWorkerDeployment,
  type ThemeWorkerDeploymentPlan,
} from "../theme-worker-deployment-plan";

/**
 * What an isolated Build Preview runs: exactly what publishing this build
 * would deploy.
 *
 * The plan comes from the same `planThemeWorkerDeployment` and the Worker
 * config from the same `wranglerDeployConfig` the release deployer uses, over
 * the same immutable artifact prefix — so the preview runs the bytes a publish
 * of this build would upload, with the author's `name` and `vars` dropped and
 * forbidden bindings refused exactly as a deployment refuses them. Every file is
 * checked against the sha256 the artifact store recorded in the manifest
 * before it is handed on; the deployer itself does not re-check, so this is the
 * stronger of the two reads.
 *
 * A build may be 5000 files and 300 MB, and this runs in an isolate of
 * 128 MB, so the artifact describes its files and holds none of them: each
 * is checked here by the SHA-256 the storage recorded for it, which costs no
 * bytes, and gives its bytes only when a transport opens it — one file at a
 * time, as a stream, checked again as it is opened.
 *
 * A Worker invocation also has a bounded number of requests to make
 * (10,000 by default, storage calls among them), and opening 5000 files is
 * 5000 of them. So the storage's records are read as a listing of the
 * build's prefix, about a request per 1000 files, not one per file
 * (`storedArtifactVerifier`).
 *
 * The one difference is the site's own bindings (site-binding-preview.ts): a
 * publish binds what Morph resolved for the site; a Build Preview gets a local
 * stand-in for each declared binding instead, never a Cloudflare resource, no
 * account id and no secret. The site's D1 migrations, kept in the artifact
 * under `site-migrations/`, are read and checked like every other file and
 * applied to the empty local database before the Worker starts.
 *
 * Nothing here runs the Worker; see `local-build-preview-worker.ts` for the
 * local executor. Framework-neutral: any framework whose artifact describes a
 * Worker entry and client assets in the manifest is previewed the same way.
 */

export type BuildPreviewArtifactFile = Readonly<{
  /** Path inside the Worker's own directory (`assets/x.js`) or served path (`/assets/x.css`). */
  path: string;
  /** As the build's manifest records the file. */
  sizeBytes: number;
  sha256: string;
  /**
   * The file's bytes, from storage, as a stream where storage gives one.
   * A transport opens the files one at a time, in order — every module,
   * then every asset — and reads each to its end before the next: the
   * local transport's files arrive on one connection and cannot be read any
   * other way. Throws `BuildPreviewArtifactReadError` when the stored file
   * is gone or is no longer the manifest's.
   */
  open(): Promise<StoredArtifactBody>;
}>;

export { BuildPreviewArtifactReadError };

export type BuildPreviewArtifact = Readonly<{
  buildId: string;
  storefrontId: string;
  themeId: string;
  artifactPrefix: string;
  plan: ThemeWorkerDeploymentPlan;
  /** The Worker config a deployment of this plan is given. */
  workerConfig: Record<string, unknown>;
  /** Worker modules, by path relative to the Worker's directory. */
  modules: readonly BuildPreviewArtifactFile[];
  /** Static assets, by the path they are served at. */
  assets: readonly BuildPreviewArtifactFile[];
  /** The platform `_headers` a deployment writes beside the assets. */
  headersFile: string;
  /** Optional validated `_redirects` written beside the assets. */
  redirectsFile?: string;
  /** The site's declared bindings, each emulated locally by the preview. */
  siteBindings: SiteBindingDeclaration;
  /**
   * The D1 binding the site's migrations are applied to before the Worker
   * starts, and its files, by path relative to the Worker's directory
   * (`site-migrations/0001_x.sql`); null when there is nothing to apply.
   */
  siteD1Migrations: Readonly<{
    binding: string;
    files: readonly BuildPreviewArtifactFile[];
  }> | null;
}>;

export type BuildPreviewArtifactRefusal =
  | "BUILD_NOT_PREVIEWABLE"
  | "WORKER_CONFIG_UNREADABLE"
  | "PLAN_REJECTED"
  | "ARTIFACT_UNREADABLE"
  | "ARTIFACT_INTEGRITY";

export type BuildPreviewArtifactResult =
  | Readonly<{ ok: true; artifact: BuildPreviewArtifact }>
  | Readonly<{
      ok: false;
      reason: BuildPreviewArtifactRefusal;
      message: string;
    }>;

export type BuildPreviewBuildRecord = Readonly<{
  compilerId?: string | null;
  sourceRevisionId?: string;
  contentPublicationId?: string | null;
  contentDependency?: string | null;
  id: string;
  storefrontId: string;
  themeId: string;
  status: string;
  artifactPrefix: string | null;
  manifestJson: unknown;
}>;

const refuse = (
  reason: BuildPreviewArtifactRefusal,
  message: string,
): Extract<BuildPreviewArtifactResult, { ok: false }> => ({
  ok: false,
  reason,
  message,
});

type BuildPreviewPlan = Readonly<{
  ok: true;
  artifactPrefix: string;
  manifest: CanonicalThemeBuildManifest;
  plan: ThemeWorkerDeploymentPlan;
  siteBindings: SiteBindingDeclaration;
}>;

/** What publishing this build would deploy, or why it cannot be previewed. */
export async function planBuildPreview(args: {
  build: BuildPreviewBuildRecord;
  r2Bucket: R2BucketLike;
}): Promise<
  BuildPreviewPlan | Extract<BuildPreviewArtifactResult, { ok: false }>
> {
  const { build } = args;
  if (
    build.status !== "succeeded" ||
    !build.artifactPrefix ||
    !build.manifestJson
  ) {
    return refuse(
      "BUILD_NOT_PREVIEWABLE",
      `Build "${build.id}" has no succeeded artifact to preview.`,
    );
  }
  const manifest = build.manifestJson as CanonicalThemeBuildManifest;
  if (
    manifest.buildId !== build.id ||
    manifest.storefrontId !== build.storefrontId ||
    manifest.themeId !== build.themeId
  ) {
    return refuse(
      "BUILD_NOT_PREVIEWABLE",
      `Build "${build.id}" carries a manifest for another build.`,
    );
  }

  const workerConfig = await readGeneratedWorkerConfig(
    args.r2Bucket,
    build.artifactPrefix,
    manifest,
  );
  if (workerConfig === null) {
    return refuse(
      "WORKER_CONFIG_UNREADABLE",
      `Build artifact is missing a readable "${GENERATED_WORKER_CONFIG_PATH}".`,
    );
  }
  const planned = planThemeWorkerDeployment({
    target: "build-preview",
    storefrontId: build.storefrontId,
    manifest,
    workerConfig,
  });
  if (!planned.success) return refuse("PLAN_REJECTED", planned.message);

  // The site's bindings, as its build declared them; a malformed declaration
  // in a succeeded build is not guessed at.
  const declared = parseSiteBindingDeclaration(
    (manifest as { siteBindings?: unknown }).siteBindings,
  );
  if (!declared.ok) return refuse("PLAN_REJECTED", declared.message);
  // `wrangler dev` reads a local variables file beside the Worker config and
  // hands it to the Worker; a preview carries no variable and no secret.
  const localSettings = planned.plan.modules.find((module) =>
    isPreviewLocalSettingsPath(module.modulePath),
  );
  if (localSettings) {
    return refuse(
      "PLAN_REJECTED",
      `PREVIEW_LOCAL_SETTINGS_FILE: "${localSettings.modulePath}" would be read as local variables; a Build Preview runs with none.`,
    );
  }

  return {
    ok: true,
    artifactPrefix: build.artifactPrefix,
    manifest,
    plan: planned.plan,
    siteBindings: declared.declaration,
  };
}

export async function readBuildPreviewArtifact(args: {
  build: BuildPreviewBuildRecord;
  r2Bucket: R2BucketLike;
}): Promise<BuildPreviewArtifactResult> {
  const { build } = args;
  const planned = await planBuildPreview(args);
  if (!planned.ok) return planned;
  const { artifactPrefix, manifest, siteBindings } = planned;

  const recorded = new Map(
    (manifest.files ?? []).map((file) => [file.path, file]),
  );
  const missing = (artifactPath: string) =>
    `"${artifactPath}" is missing from the immutable artifact.`;
  const mismatched = (artifactPath: string) =>
    `"${artifactPath}" does not match the sha256 recorded in the build manifest.`;

  const verify = await storedArtifactVerifier(
    args.r2Bucket,
    artifactPrefix,
    (manifest.files ?? []).length,
    manifest.files,
  );

  /**
   * Checks one file now and describes it; its bytes stay in storage. The
   * check is the storage's record of the object against the manifest's, so
   * it reads nothing (a file stored without that record is read and hashed
   * here, alone, and let go).
   */
  const describe = async (
    artifactPath: string,
    path: string,
  ): Promise<BuildPreviewArtifactFile | BuildPreviewArtifactResult> => {
    const file = recorded.get(artifactPath);
    const key = artifactStorageKey(artifactPrefix, artifactPath, file?.storedBuildId);
    if (!file || typeof file.sha256 !== "string") {
      // A file the manifest does not record cannot be the manifest's; said
      // as before, missing first.
      const present = await args.r2Bucket.get(key);
      if (!present) return refuse("ARTIFACT_UNREADABLE", missing(artifactPath));
      await (present.body as ReadableStream | null | undefined)
        ?.cancel()
        .catch(() => undefined);
      return refuse("ARTIFACT_INTEGRITY", mismatched(artifactPath));
    }
    const expected = { sizeBytes: file.sizeBytes, sha256: file.sha256 };
    const verdict = await verify(artifactPath, {
      ...expected,
      ...(typeof file.r2Etag === "string" ? { r2Etag: file.r2Etag } : {}),
    });
    if (verdict === "MISSING") {
      return refuse("ARTIFACT_UNREADABLE", missing(artifactPath));
    }
    if (verdict === "MISMATCH") {
      return refuse("ARTIFACT_INTEGRITY", mismatched(artifactPath));
    }
    return {
      path,
      sizeBytes: file.sizeBytes,
      sha256: file.sha256,
      async open() {
        const opened = await openStoredArtifact(args.r2Bucket, key, expected);
        if (opened.ok) return opened.body;
        throw opened.reason === "MISSING"
          ? new BuildPreviewArtifactReadError(
              "ARTIFACT_UNREADABLE",
              missing(artifactPath),
            )
          : new BuildPreviewArtifactReadError(
              "ARTIFACT_INTEGRITY",
              mismatched(artifactPath),
            );
      },
    };
  };
  const isRefusal = (
    value: BuildPreviewArtifactFile | BuildPreviewArtifactResult,
  ): value is BuildPreviewArtifactResult => "ok" in value;

  const modules: BuildPreviewArtifactFile[] = [];
  for (const module of planned.plan.modules) {
    const file = await describe(module.artifactPath, module.modulePath);
    if (isRefusal(file)) return file;
    modules.push(file);
  }
  const assets: BuildPreviewArtifactFile[] = [];
  for (const asset of planned.plan.assets) {
    const file = await describe(asset.artifactPath, asset.servedPath);
    if (isRefusal(file)) return file;
    assets.push(file);
  }
  // The D1 target's migration files, flat under `site-migrations/`, checked
  // as every other file is. None stored: the database starts empty.
  const target = previewD1MigrationsTarget(siteBindings);
  const migrationFiles: BuildPreviewArtifactFile[] = [];
  if (target) {
    for (const recordedFile of manifest.files ?? []) {
      const artifactPath = recordedFile.path;
      const name = artifactPath.slice(SITE_D1_MIGRATIONS_ARTIFACT_DIR.length + 1);
      if (
        !artifactPath.startsWith(`${SITE_D1_MIGRATIONS_ARTIFACT_DIR}/`) ||
        !/^[A-Za-z0-9_][A-Za-z0-9_.-]*\.sql$/.test(name)
      ) {
        continue;
      }
      const file = await describe(
        artifactPath,
        `${SITE_D1_MIGRATIONS_ARTIFACT_DIR}/${name}`,
      );
      if (isRefusal(file)) return file;
      migrationFiles.push(file);
    }
  }

  return {
    ok: true,
    artifact: {
      buildId: build.id,
      storefrontId: build.storefrontId,
      themeId: build.themeId,
      artifactPrefix,
      plan: planned.plan,
      workerConfig: buildPreviewWorkerConfig(
        wranglerDeployConfig(planned.plan),
        siteBindings,
        {
          migrationsDir:
            migrationFiles.length > 0 ? SITE_D1_MIGRATIONS_ARTIFACT_DIR : null,
        },
      ),
      modules,
      assets,
      headersFile: planned.plan.staticHeaders
        ? composeStaticHeadersFile(planned.plan.staticHeaders)
        : svgIsolationHeadersFile(),
      ...(planned.plan.staticRedirects
        ? { redirectsFile: planned.plan.staticRedirects }
        : {}),
      siteBindings,
      siteD1Migrations:
        target && migrationFiles.length > 0
          ? { binding: target.binding, files: migrationFiles }
          : null,
    },
  };
}
