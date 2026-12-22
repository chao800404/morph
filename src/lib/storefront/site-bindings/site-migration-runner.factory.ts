import type {
  CloudflareSandboxProvider,
  CloudflareSandboxSession,
} from "../compiler/cloudflare-sandbox-vite-theme-build-runner";
import { CLOUDFLARE_API_BASE_URL } from "../service/sandbox-wrangler-theme-worker-deployer";
import {
  APPLIED_QUERY,
  parseAppliedMigrationNames,
  SandboxWranglerSiteMigrationRunner,
  siteD1TargetProblem,
} from "./sandbox-wrangler-site-migration-runner";
import type { SiteD1Target, SiteMigrationRunner } from "./site-d1-migrations";

const READ_APPLIED_TIMEOUT_MS = 10_000;

/**
 * The names in the target's `d1_migrations`, asked of Cloudflare's own D1 API
 * (what Wrangler asks too). Null whenever the answer is not one of the two it
 * knows, the names or no such table: Wrangler is then asked as before.
 */
async function readAppliedFromApi(
  target: SiteD1Target,
  credentials: Readonly<{ apiToken: string; accountId: string }>,
  doFetch: typeof fetch,
): Promise<readonly string[] | null> {
  try {
    const response = await doFetch(
      `${CLOUDFLARE_API_BASE_URL}/accounts/${encodeURIComponent(credentials.accountId)}/d1/database/${encodeURIComponent(target.databaseId)}/query`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${credentials.apiToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ sql: APPLIED_QUERY }),
        redirect: "manual",
        signal: AbortSignal.timeout(READ_APPLIED_TIMEOUT_MS),
      },
    );
    const answer = (await response.json()) as {
      success?: unknown;
      result?: unknown;
      errors?: { code?: unknown; message?: unknown }[];
    } | null;
    const errors = Array.isArray(answer?.errors) ? answer.errors : [];
    let said: unknown;
    if (response.status === 200 && answer?.success === true && errors.length === 0) {
      said = answer.result;
    } else if (
      response.status >= 400 &&
      response.status < 500 &&
      answer?.success === false &&
      errors.length === 1
    ) {
      said = { error: { text: errors[0]?.message, code: errors[0]?.code } };
    } else {
      return null;
    }
    const parsed = parseAppliedMigrationNames(JSON.stringify(said ?? null));
    return parsed.ok ? parsed.names : null;
  } catch {
    return null;
  }
}

/**
 * Session id for a publish's migration container: its own, never a build's
 * (a build runs Theme code; this container holds the API token) and never
 * the Worker deployment's, which is created and destroyed by the deployer.
 * Deterministic per (storefront, release), at most 63 characters.
 */
export async function siteMigrationSandboxSessionId(
  storefrontId: string,
  releaseId: string,
): Promise<string> {
  const material = `morph-site-migrate:v1:${storefrontId.length}:${storefrontId}${releaseId.length}:${releaseId}`;
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(material),
  );
  const hex = Array.from(new Uint8Array(digest))
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
  return `migrate-${hex.slice(0, 32)}`;
}

/**
 * Creates the production migration runner from the Worker's bindings, or
 * null when any requirement is missing — the publish step then refuses
 * (SITE_MIGRATION_UNAVAILABLE) for a site that has migrations, and is not
 * asked at all for one that has none.
 *
 * Most publishes have nothing to apply and only read which migrations are:
 * that needs no Wrangler, so its container is started by the first step that
 * does.
 */
export function createSiteMigrationRunnerFactory(
  bindings: Record<string, unknown>,
  options: {
    sandboxProvider?: CloudflareSandboxProvider;
    fetch?: typeof fetch;
  } = {},
): (ids: {
  storefrontId: string;
  releaseId: string;
}) => Promise<SiteMigrationRunner | null> {
  return async ({ storefrontId, releaseId }) => {
    const sandboxBinding = bindings.Sandbox;
    const apiToken =
      typeof bindings.CLOUDFLARE_API_TOKEN === "string"
        ? bindings.CLOUDFLARE_API_TOKEN
        : "";
    const accountId =
      typeof bindings.CLOUDFLARE_ACCOUNT_ID === "string"
        ? bindings.CLOUDFLARE_ACCOUNT_ID
        : "";
    if (!sandboxBinding || !apiToken || !accountId) return null;
    const credentials = { apiToken, accountId };

    const startContainer = async () => {
      const sessionId = await siteMigrationSandboxSessionId(storefrontId, releaseId);
      let session: CloudflareSandboxSession;
      if (options.sandboxProvider) {
        session = await options.sandboxProvider.getSandbox(sandboxBinding, sessionId);
      } else {
        const { getSandbox } = await import("@cloudflare/sandbox");
        session = getSandbox(
          sandboxBinding as never,
          sessionId,
        ) as unknown as CloudflareSandboxSession;
      }
      return new SandboxWranglerSiteMigrationRunner({
        shell: {
          mkdir: (path, mkdirOptions) => session.mkdir(path, mkdirOptions),
          writeFile: (path, content) => session.writeFile(path, content),
          exec: (command, execOptions) => session.exec(command, execOptions),
        },
        credentials,
        // The container held the credential; never leave it running.
        close: () => session.destroy(),
      });
    };
    let started: ReturnType<typeof startContainer> | null = null;
    const wrangler = () => (started ??= startContainer());

    return {
      async readApplied(target) {
        const problem = siteD1TargetProblem(target);
        if (problem) return { ok: false, error: problem };
        const names = await readAppliedFromApi(
          target,
          credentials,
          options.fetch ?? fetch,
        );
        return names
          ? { ok: true, names }
          : (await wrangler()).readApplied(target);
      },
      dryRun: async (input) => (await wrangler()).dryRun(input),
      bookmark: async (target) => (await wrangler()).bookmark(target),
      applyRemote: async (target, files) =>
        (await wrangler()).applyRemote(target, files),
      close: async () => {
        if (started) await (await started).close();
      },
    };
  };
}
