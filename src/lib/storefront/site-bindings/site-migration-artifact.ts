import {
  collectSiteMigrationFiles,
  normalizeSiteMigrationsDir,
  type SourceFileForMigrations,
} from "./site-d1-migration-files";
import {
  SITE_D1_MIGRATIONS_ARTIFACT_DIR,
  parseSiteBindingDeclaration,
  previewD1MigrationsTarget,
} from "./site-binding-preview";

/**
 * The site's D1 migration files a build stores in its immutable artifact,
 * flat under `site-migrations/` (theme-owned-bindings plan §3 f), for Build
 * Preview to apply to its local database before the Worker starts
 * (build-preview-artifact.ts).
 *
 * Publish never reads these: it reads the build's own source revision
 * (publish-site-migration-step.ts). So a declaration Build Preview cannot
 * apply (no D1, two D1 bindings, a file Morph refuses) stores nothing here
 * and fails nothing: publish refuses such files itself, naming them.
 *
 * Only `.sql` text from the Theme's own sources; nothing the build wrote.
 */
export async function siteMigrationArtifactFiles(
  siteBindings: unknown,
  sources: readonly SourceFileForMigrations[],
): Promise<Array<Readonly<{ path: string; content: string }>>> {
  if (siteBindings === undefined || siteBindings === null) return [];
  const parsed = parseSiteBindingDeclaration(siteBindings);
  if (!parsed.ok) return [];
  const target = previewD1MigrationsTarget(parsed.declaration);
  if (!target) return [];
  const directory = normalizeSiteMigrationsDir(target.sourceDir);
  if (directory === null) return [];
  const collected = await collectSiteMigrationFiles(sources, directory);
  if (!collected.ok) return [];
  return collected.files.map((file) => ({
    path: `${SITE_D1_MIGRATIONS_ARTIFACT_DIR}/${file.name}`,
    content: file.sql,
  }));
}
