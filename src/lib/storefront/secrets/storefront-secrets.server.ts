import { env as workerEnv } from "cloudflare:workers";
import type {
  StorefrontSecretEnvironment,
  StorefrontSecretKind,
} from "@/db/storefront-secret.schema";
import {
  STOREFRONT_SECRET_MAX_PER_ENVIRONMENT,
  type ClearStorefrontSecretInput,
  type SetSecretPreviewReadableInput,
  type SetStorefrontSecretInput,
} from "@/lib/validations/storefront-secret";
import { storefrontSecretDal } from "../dal/storefront-secret.dal";
import { siteSecretPlaceholder } from "../external-hosts/site-secret-placeholder";
import type { StorefrontSecretDTO } from "../dto/storefront-secret.dto";
import {
  decryptSecretValue,
  encryptSecretValue,
  type SecretsKeyEnv,
} from "./secret-crypto";

/**
 * The secrets vault service: write-only from the dashboard, readable only by
 * Morph's own server code through `readSecretForPlatform`.
 *
 * Server-only. No server function, route or DTO returns a value or its
 * ciphertext; `storefront-secret-exposure.test.ts` enumerates the importers
 * of this module and of the DAL to keep it that way. A Theme Worker gets
 * only the `site` secrets its build declares, at deploy, through
 * `readSiteSecretsForDeploy` (the deployer's memory-backed secrets file,
 * never a build input, artifact or response).
 */

export type SecretServiceDeps = {
  /** Where `MORPH_SECRETS_KEY_V<n>` is read from; the Worker env by default. */
  env?: SecretsKeyEnv;
  now?: () => string;
};

const keyEnvOf = (deps: SecretServiceDeps): SecretsKeyEnv =>
  deps.env ?? (workerEnv as unknown as SecretsKeyEnv);
const nowOf = (deps: SecretServiceDeps) =>
  (deps.now ?? (() => new Date().toISOString()))();

/**
 * The last four characters the admin may see, or null for a value shorter
 * than eight characters, where four would be half of it. Counted in code
 * points so a value is never cut inside a character.
 */
export function secretLast4(value: string): string | null {
  const chars = Array.from(value);
  return chars.length >= 8 ? chars.slice(-4).join("") : null;
}

export function listStorefrontSecrets(
  storefrontId: string,
  environment: StorefrontSecretEnvironment,
): Promise<StorefrontSecretDTO[]> {
  return storefrontSecretDal.list(storefrontId, environment);
}

/**
 * Adds or replaces a value. Encrypts first, so a missing or unusable key
 * secret refuses the write (`SecretsKeyError`) before anything is stored.
 */
export async function setStorefrontSecretValue(
  args: {
    storefrontId: string;
    actorId: string;
    input: SetStorefrontSecretInput;
  },
  deps: SecretServiceDeps = {},
): Promise<{ name: string; valueVersion: number; action: "set" | "replace" }> {
  const { storefrontId, actorId, input } = args;
  const sealed = await encryptSecretValue(
    input.value,
    { storefrontId, environment: input.environment, name: input.name },
    keyEnvOf(deps),
  );
  const result = await storefrontSecretDal.writeValue({
    storefrontId,
    environment: input.environment,
    name: input.name,
    kind: input.kind,
    sealed,
    last4: secretLast4(input.value),
    expectedValueVersion: input.expectedValueVersion,
    actorId,
    now: nowOf(deps),
    maxPerEnvironment: STOREFRONT_SECRET_MAX_PER_ENVIRONMENT,
  });
  return { name: input.name, ...result };
}

/**
 * Clears a value. Needs no key: removing a value Morph can no longer
 * decrypt (a lost key version) must stay possible.
 */
export async function clearStorefrontSecretValue(
  args: {
    storefrontId: string;
    actorId: string;
    input: ClearStorefrontSecretInput;
  },
  deps: SecretServiceDeps = {},
): Promise<{ name: string; valueVersion: number }> {
  const { storefrontId, actorId, input } = args;
  const result = await storefrontSecretDal.clearValue({
    storefrontId,
    environment: input.environment,
    name: input.name,
    expectedValueVersion: input.expectedValueVersion,
    actorId,
    now: nowOf(deps),
  });
  return { name: input.name, ...result };
}

const PLATFORM_KIND: StorefrontSecretKind = "platform";

/**
 * The plaintext of a `platform` secret, for Morph's own server-side
 * consumers (payment, email, AI). Null when the name has no platform value.
 *
 * Never call this to build a response, a log line, a build input or
 * anything a Theme or browser receives. Throws `SecretsKeyError` when the
 * value's key version is not configured and `SecretDecryptError` when the
 * stored value does not open in its scope; neither is a "no value".
 */
export async function readSecretForPlatform(
  storefrontId: string,
  environment: StorefrontSecretEnvironment,
  name: string,
  deps: SecretServiceDeps = {},
): Promise<string | null> {
  const sealed = await storefrontSecretDal.readSealed(
    storefrontId,
    environment,
    name,
    PLATFORM_KIND,
  );
  if (!sealed) return null;
  return decryptSecretValue(
    sealed,
    { storefrontId, environment, name },
    keyEnvOf(deps),
  );
}

const SITE_KIND: StorefrontSecretKind = "site";

/** One site secret as the deployer receives it: the value and its version. */
export type SiteSecretForDeploy = { value: string; valueVersion: number };

/**
 * The plaintext of the `site` secrets a Theme build declares, for the Theme
 * Worker deployer alone (`theme-worker-deployer.factory.ts`), which hands
 * them to Wrangler in a memory-backed secrets file. Only names that hold a
 * `site` value are returned: a `platform` or `morph-server-key` value is
 * never given to a Theme, and a declared name missing here refuses the
 * deployment (`SITE_SECRET_MISSING`).
 *
 * Each value comes with the `value_version` it was read at, read with it, so
 * the release records exactly which values the Worker received
 * (`site-secret-deployment-state.ts`); the version, never the value, is what
 * the deployer reports back.
 *
 * Throws `SecretsKeyError` / `SecretDecryptError` like
 * `readSecretForPlatform`; the deployer refuses then, naming no value.
 */
export async function readSiteSecretsForDeploy(
  storefrontId: string,
  environment: StorefrontSecretEnvironment,
  names: readonly string[],
  deps: SecretServiceDeps = {},
): Promise<Map<string, SiteSecretForDeploy>> {
  const values = new Map<string, SiteSecretForDeploy>();
  for (const name of new Set(names)) {
    const sealed = await storefrontSecretDal.readSealed(
      storefrontId,
      environment,
      name,
      SITE_KIND,
    );
    if (!sealed) continue;
    values.set(name, {
      value: await decryptSecretValue(
        sealed,
        { storefrontId, environment, name },
        keyEnvOf(deps),
      ),
      valueVersion: sealed.valueVersion,
    });
  }
  return values;
}

/**
 * The current `value_version` of each of `names` that holds a `site` value,
 * for telling whether the live Theme Worker was deployed with the vault's
 * current values (`site-secret-deployment.server.ts`). Reads no value and
 * needs no key.
 */
export function readSiteSecretVersions(
  storefrontId: string,
  environment: StorefrontSecretEnvironment,
  names: readonly string[],
): Promise<Map<string, number>> {
  return storefrontSecretDal.readValueVersions(
    storefrontId,
    environment,
    names,
    SITE_KIND,
  );
}

/**
 * The plaintext of these `site` secrets, for Morph's own request to a host an
 * admin attached them to (external-host-egress.ts): put into that request's
 * headers outside the container, and given to nothing else.
 */
export async function readSiteSecretsForHost(
  storefrontId: string,
  names: readonly string[],
  deps: SecretServiceDeps = {},
): Promise<Map<string, string>> {
  const read = await readSiteSecretsForDeploy(
    storefrontId,
    "publish",
    names,
    deps,
  );
  return new Map([...read].map(([name, secret]) => [name, secret.value]));
}

/** Names the site's own process depends on; no secret takes their place. */
const PROCESS_NAMES = /^(?:PATH|HOME|SHELL|TMPDIR|NODE_.*|LD_.*|NPM_.*)$/;

/**
 * The site's secrets as its code finds them in its environment outside the
 * published Worker: a placeholder for each, which Morph's own requests turn
 * into the value. In a preview (`values`), a secret an admin made readable
 * there is the value itself; a build never holds one.
 */
export async function siteSecretEnvironment(
  storefrontId: string,
  options: Readonly<{ values: boolean }>,
  deps: SecretServiceDeps = {},
): Promise<Record<string, string>> {
  const secrets = (await storefrontSecretDal.list(storefrontId, "publish"))
    .filter((secret) => secret.kind === SITE_KIND)
    .filter((secret) => !PROCESS_NAMES.test(secret.name));
  const readable = options.values
    ? await readSiteSecretsForDeploy(
        storefrontId,
        "publish",
        secrets
          .filter((secret) => secret.previewReadable)
          .map((secret) => secret.name),
        deps,
      )
    : new Map<string, SiteSecretForDeploy>();
  return Object.fromEntries(
    secrets.map(({ name }) => [
      name,
      readable.get(name)?.value ?? siteSecretPlaceholder(name),
    ]),
  );
}

/** Lets previews hand a site secret's value to the site's code, or stops it. */
export async function setSiteSecretPreviewReadable(
  args: {
    storefrontId: string;
    actorId: string;
    input: SetSecretPreviewReadableInput;
  },
  deps: SecretServiceDeps = {},
): Promise<void> {
  await storefrontSecretDal.setPreviewReadable({
    storefrontId: args.storefrontId,
    environment: "publish",
    actorId: args.actorId,
    now: nowOf(deps),
    ...args.input,
  });
}
