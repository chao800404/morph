import { fail, ok, parseInput } from "@/lib/db/server-result";
import { storefrontPageDal } from "@/lib/storefront/dal/storefront-page.dal";
import {
  ExternalHostConflictError,
  ExternalHostLimitError,
} from "@/lib/storefront/external-hosts/external-host-errors";
import { changeExternalHostInputSchema } from "@/lib/storefront/external-hosts/external-host-input";
import { parseExternalOrigin } from "@/lib/storefront/external-hosts/external-host-policy";
import { storefrontExternalHostDal } from "@/lib/storefront/external-hosts/storefront-external-host.dal";
import { listStorefrontSecrets } from "@/lib/storefront/secrets/storefront-secrets.server";
import { isReservedPlatformHostname } from "@/lib/storefront/service/platform-hostnames";
import { createServerFn } from "@tanstack/react-start";
import { env } from "cloudflare:workers";
import { secretsAdminMiddleware } from "../middleware/auth.middleware";

/** Settings > External hosts: which hosts a site reaches from its previews. */

const noStorefront = () =>
  fail("Create the site first", { error: "NOT_FOUND" });

const refusal = (error: unknown, message: string, code: string) => {
  if (
    error instanceof ExternalHostConflictError ||
    error instanceof ExternalHostLimitError
  ) {
    return fail(error.message, { error: error.code });
  }
  console.error(
    "External hosts:",
    error instanceof Error ? error.name : "unknown error",
  );
  return fail(message, { error: code });
};

export const listExternalHosts = createServerFn({ method: "POST" })
  .middleware([secretsAdminMiddleware])
  .handler(async () => {
    try {
      const storefront = await storefrontPageDal.activeStorefront();
      if (!storefront) return noStorefront();
      return ok("External hosts fetched", {
        hosts: await storefrontExternalHostDal.list(storefront.id),
        // Names alone: the ones the site itself uses.
        secretNames: (await listStorefrontSecrets(storefront.id, "publish"))
          .filter((secret) => secret.kind === "site")
          .map((secret) => secret.name),
      });
    } catch (error) {
      return refusal(error, "Could not read the hosts", "LIST_FAILED");
    }
  });

export const changeExternalHost = createServerFn({ method: "POST" })
  .validator((data: unknown) => parseInput(changeExternalHostInputSchema, data))
  .middleware([secretsAdminMiddleware])
  .handler(async ({ data: input, context }) => {
    if (!input.success) return input;
    const { host, action, secretNames, expectedVersion } = input.data;
    const origin = parseExternalOrigin(host);
    if (!origin) {
      return fail(
        "Enter a public host such as api.example.com. Addresses, wildcards, ports and plain HTTP are not supported",
        { error: "INVALID_HOST" },
      );
    }
    if (
      isReservedPlatformHostname(
        new URL(origin).hostname,
        env as unknown as Record<string, unknown>,
      )
    ) {
      return fail("This host is Morph's own and cannot be allowed", {
        error: "OWN_HOST",
      });
    }
    try {
      const storefront = await storefrontPageDal.activeStorefront();
      if (!storefront) return noStorefront();
      const { version } = await storefrontExternalHostDal.setStatus({
        storefrontId: storefront.id,
        origin,
        status: action === "remove" ? "removed" : "approved",
        ...(action === "secrets" ? { secretNames } : {}),
        expectedVersion,
        actorId: context.user.id,
        now: new Date().toISOString(),
      });
      return ok(
        {
          allow: "Host allowed",
          remove: "Host removed",
          secrets: "Secrets saved",
        }[action],
        { origin, version },
      );
    } catch (error) {
      return refusal(error, "Could not save the host", "SAVE_FAILED");
    }
  });
