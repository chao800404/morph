// @vitest-environment node
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";
import {
  STOREFRONT_SECRET_DTO_KEYS,
  toStorefrontSecretDTO,
} from "../dto/storefront-secret.dto";

/**
 * Where a stored secret can travel, enumerated over the source tree.
 *
 * The vault is write-only from the dashboard and readable only by Morph's own
 * server code. That holds only while the few modules that touch ciphertext
 * stay the only ones that can, so this test lists every non-test module that
 * imports them, or names the table or its value columns, and compares the
 * list with the reviewed set. A new importer — a route, the Store API
 * (`/__morph/api/v1`, `storefront-api.ts`), a DTO, a build input — fails here
 * until someone reviews it and adds it below.
 */

const ROOT = join(process.cwd(), "src");

const sourceFiles = (dir: string): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return sourceFiles(path);
    if (!/\.(ts|tsx)$/.test(entry.name)) return [];
    if (/\.test\.(ts|tsx)$/.test(entry.name)) return [];
    if (entry.name.endsWith(".generated.ts")) return [];
    return [path];
  });

const FILES = sourceFiles(ROOT).map((path) => ({
  path: relative(process.cwd(), path).replaceAll("\\", "/"),
  text: readFileSync(path, "utf8"),
}));

const importersOf = (pattern: RegExp) =>
  FILES.filter((file) => pattern.test(file.text))
    .map((file) => file.path)
    .sort();

const importing = (module: string) =>
  new RegExp(`from\\s+["'][^"']*${module}["']`);

describe("secrets vault exposure", () => {
  it("only the vault service reads the DAL", () => {
    expect(importersOf(importing("storefront-secret\\.dal"))).toEqual([
      "src/lib/storefront/secrets/storefront-secrets.server.ts",
    ]);
  });

  it("only the vault server functions, the Theme Worker deployer, the secret-staleness check and the usage page and the Google connection use the service", () => {
    // site-secret-deployment.server.ts reads value versions only
    // (`readSiteSecretVersions`), never a value: it tells whether the live
    // Worker runs the vault's current values.
    expect(importersOf(importing("storefront-secrets\\.server"))).toEqual([
      "src/lib/google-insights/google-connection.server.ts",
      "src/lib/storefront/service/site-secret-deployment.server.ts",
      "src/lib/storefront/service/theme-build-service.factory.ts",
      "src/lib/storefront/service/theme-worker-deployer.factory.ts",
      "src/server/build-preview-request.ts",
      "src/server/external-host-egress.ts",
      "src/server/settings/cloudflare-usage.serverFn.ts",
      "src/server/settings/external-hosts.serverFn.ts",
      "src/server/storefront/storefront-secrets.serverFn.ts",
      "src/server/storefront/storefront-theme-preview-server.serverFn.ts",
    ]);
  });

  it("only a request to a host outside the container is given values to carry", () => {
    expect(importersOf(/\breadSiteSecretsForHost\b/)).toEqual([
      "src/lib/storefront/secrets/storefront-secrets.server.ts",
      "src/server/external-host-egress.ts",
    ]);
  });

  it("only previews may be given the values an admin made readable; a build never", () => {
    const users = importersOf(/siteSecretEnvironment\(/);
    expect(users).toEqual([
      "src/lib/storefront/secrets/storefront-secrets.server.ts",
      "src/lib/storefront/service/theme-build-service.factory.ts",
      "src/server/build-preview-request.ts",
      "src/server/storefront/storefront-theme-preview-server.serverFn.ts",
    ]);
    expect(
      FILES.find((file) => file.path === users[1])?.text,
    ).toMatch(/siteSecretEnvironment\(storefrontId, \{ values: false \}\)/);
  });

  it("the secret-staleness check reads versions, never a value", () => {
    const checker = FILES.find(
      (file) =>
        file.path === "src/lib/storefront/service/site-secret-deployment.server.ts",
    );
    expect(checker?.text).toMatch(/\breadSiteSecretVersions\b/);
    expect(checker?.text).not.toMatch(
      /\breadSiteSecretsForDeploy\b|\breadSecretForPlatform\b|\breadSealed\b|decryptSecretValue/,
    );
  });

  it("only the Theme Worker deployer reads site secrets, for its secrets file", () => {
    expect(importersOf(/\breadSiteSecretsForDeploy\b/)).toEqual([
      "src/lib/storefront/secrets/storefront-secrets.server.ts",
      "src/lib/storefront/service/theme-worker-deployer.factory.ts",
    ]);
  });

  it("only the usage page and the Google connection read a platform secret, to ask Cloudflare and Google for figures", () => {
    expect(importersOf(/\breadSecretForPlatform\b/)).toEqual([
      "src/lib/google-insights/google-connection.server.ts",
      "src/lib/storefront/secrets/storefront-secrets.server.ts",
      "src/server/settings/cloudflare-usage.serverFn.ts",
    ]);
  });

  it("only the vault modules use the crypto module", () => {
    expect(importersOf(importing("secret-crypto"))).toEqual([
      "src/lib/storefront/dal/storefront-secret.dal.ts",
      "src/lib/storefront/secrets/storefront-secrets.server.ts",
      "src/server/storefront/storefront-secrets.serverFn.ts",
    ]);
  });

  it("only the schema and the DAL name the tables", () => {
    expect(
      importersOf(/\bstorefrontSecrets\b|\bstorefront_secrets\b|\bstorefrontSecretAuditEvents\b/),
    ).toEqual([
      "src/db/storefront-secret.schema.ts",
      "src/lib/storefront/dal/storefront-secret.dal.ts",
    ]);
  });

  it("the dashboard reaches the vault through the server functions only", () => {
    const routes = FILES.filter((file) => file.path.startsWith("src/routes/"));
    // Module specifiers end at the quote, so `storefront-secrets.serverFn`
    // (the allowed way in) is not mistaken for the service module.
    const touching = routes.filter((file) =>
      /(secret-crypto|storefront-secret\.dal|storefront-secrets\.server|storefront-secret\.schema)["']/.test(
        file.text,
      ),
    );
    expect(touching.map((file) => file.path)).toEqual([]);
  });

  it("the DTO carries no value, ciphertext, IV or key version", () => {
    expect([...STOREFRONT_SECRET_DTO_KEYS].sort()).toEqual(
      ["environment", "kind", "last4", "name", "previewReadable", "updatedAt", "updatedBy", "valueVersion"],
    );
    const dto = toStorefrontSecretDTO({
      name: "A_KEY",
      environment: "publish",
      kind: "site",
      last4: "1234",
      valueVersion: 1,
      previewReadable: false,
      updatedAt: "2026-12-17T00:00:00.000Z",
      updatedBy: "u1",
      updatedByName: null,
      // Extra columns a careless caller might pass through must not survive.
      ...({ ciphertext: "CIPHER", iv: "IV", keyVersion: 1, value: "PLAIN" } as object),
    });
    expect(Object.keys(dto).sort()).toEqual([...STOREFRONT_SECRET_DTO_KEYS].sort());
    expect(JSON.stringify(dto)).not.toMatch(/CIPHER|"IV"|PLAIN/);
  });
});
