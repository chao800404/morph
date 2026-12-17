import type {
  CloudflareSandboxProvider,
  CloudflareSandboxSession,
} from "../compiler/cloudflare-sandbox-vite-theme-build-runner";
import { SandboxWranglerSiteMigrationRunner } from "./sandbox-wrangler-site-migration-runner";
import type { SiteMigrationRunner } from "./site-d1-migrations";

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
 */
export function createSiteMigrationRunnerFactory(
  bindings: Record<string, unknown>,
  options: { sandboxProvider?: CloudflareSandboxProvider } = {},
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
      credentials: { apiToken, accountId },
      // The container held the credential; never leave it running.
      close: () => session.destroy(),
    });
  };
}
