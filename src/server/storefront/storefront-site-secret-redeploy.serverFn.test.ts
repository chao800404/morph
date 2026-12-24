// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Site secrets changed after the live deploy: through the real publish
 * handler (`publishStorefrontThemeTemplate`), the real status and redeploy
 * handlers (`storefront-site-secret-deployment.serverFn.ts`), the real
 * reconciler, planner and deployment state, against an in-memory store of
 * releases and an in-memory vault of `{ name: valueVersion }`.
 *
 * The deployer is a stand-in that records each upload and answers with the
 * versions it "injected", as the sandbox deployer does
 * (`site-bindings-admit.test.ts` pins that one). Values never exist here
 * except in `VALUES`, which the records and responses are scanned for.
 */

const BUILD = "00000000-0000-4000-8000-00000000b001";
const SF = "00000000-0000-4000-8000-000000000001";
const THEME = "00000000-0000-4000-8000-000000000002";
const PREFIX = "themes/th/builds/bld_1";
/** What the vault would decrypt; must never reach a record or response. */
const VALUES = {
  ANTHROPIC_API_KEY: "sk-ant-live-like-VALUE-0123456789",
  CONTACT_TO: "owner-contact-VALUE@example.com",
};

type Release = {
  themeBuildId: string;
  content: string;
  metadata: Record<string, unknown> | null;
};

const state = vi.hoisted(() => ({
  releases: new Map<string, Release>(),
  active: null as string | null,
  seq: 0,
  content: "c1",
  /** The vault: name → value_version of each name holding a `site` value. */
  vault: new Map<string, number>(),
  /** The secrets the build declares. */
  declared: ["ANTHROPIC_API_KEY", "CONTACT_TO"] as string[],
  role: "admin" as string | null,
  /** The storefront's deployment lease is held by another operation. */
  leaseHeld: false,
  uploads: [] as Array<{ releaseId: string; secretNames: readonly string[] }>,
}));
const dal = vi.hoisted(() => ({
  publishTemplate: vi.fn(),
  restoreFailedPublish: vi.fn(),
}));
const releaseDal = vi.hoisted(() => ({
  acquireDeploymentLease: vi.fn(),
  beginDeploymentSwitch: vi.fn(async () => true),
  releaseDeploymentLease: vi.fn(async () => undefined),
  recordDeployedThemeBuild: vi.fn(),
  getById: vi.fn(),
  getActive: vi.fn(),
  activateRelease: vi.fn(),
}));
const middlewares = vi.hoisted(() => ({
  commerceAdminMiddleware: { name: "commerceAdmin", allowed: ["admin"] },
  secretsAdminMiddleware: { name: "secretsAdmin", allowed: ["admin"] },
}));

vi.mock("@tanstack/react-start", () => {
  type Validator = (data: unknown) => unknown;
  type Middleware = { allowed: readonly string[] };
  type Handler = (args: {
    data: unknown;
    context: { user: { id: string } };
  }) => unknown;
  function builder(
    validator: Validator = (data) => data,
    middleware: readonly Middleware[] = [],
  ) {
    return {
      validator: (next: Validator) => builder(next, middleware),
      middleware: (next: readonly Middleware[]) => builder(validator, next),
      handler: (handler: Handler) =>
        Object.assign(
          async ({ data }: { data: unknown }) => {
            if (middleware.length === 0) throw new Error("NO_MIDDLEWARE");
            if (!state.role) throw new Error("AUTH_REQUIRED");
            for (const entry of middleware) {
              if (!entry.allowed.includes(state.role)) {
                throw new Error("FORBIDDEN");
              }
            }
            return handler({
              data: validator(data),
              context: { user: { id: "u1" } },
            });
          },
          { middleware },
        ),
    };
  }
  return { createServerFn: () => builder() };
});
vi.mock("@tanstack/react-start/server", () => ({ getRequest: vi.fn() }));
/** The request is asked to outlive its browser while it holds the lock. */
const waitUntil = vi.hoisted(() => vi.fn());
vi.mock("cloudflare:workers", () => ({
  waitUntil,
  env: {
    R2_BUCKET: {
      get: async (key: string) =>
        key === "themes/th/builds/bld_1/runtime/server/wrangler.json"
          ? {
              text: async () =>
                JSON.stringify({
                  name: "authors-own-name",
                  main: "index.js",
                  compatibility_date: "2025-09-02",
                  compatibility_flags: ["nodejs_compat"],
                }),
            }
          : null,
    },
  },
}));
vi.mock("../middleware/auth.middleware", () => middlewares);
vi.mock("@/lib/storefront/service/storefront-published-routes.server", () => ({
  syncStorefrontMappedRouteStates: vi.fn(async () => undefined),
}));
vi.mock("@/lib/storefront/dal/storefront-page.dal", () => ({
  storefrontPageDal: { activeStorefront: async () => ({ id: SF }) },
}));
vi.mock("@/lib/storefront/dal/storefront-theme.dal", () => ({
  PUBLISH_SCOPE_CHANGED: "PUBLISH_SCOPE_CHANGED",
  storefrontThemeDal: dal,
}));
vi.mock("@/lib/storefront/dal/storefront-release.dal", () => ({
  storefrontReleaseDal: releaseDal,
}));
vi.mock("@/lib/storefront/dal/storefront-theme-build.dal", () => ({
  storefrontThemeBuildDal: {
    getBuildById: async (id: string) =>
      id === BUILD
        ? {
            id: BUILD,
            storefrontId: SF,
            status: "succeeded",
            artifactPrefix: PREFIX,
            manifestJson: {
              artifactEntry: "preview/index.html",
              runtime: {
                kind: "cloudflare-worker",
                workerEntry: "runtime/server/index.js",
                clientAssetsDirectory: "runtime/client",
              },
              files: [
                { path: "runtime/server/index.js", contentType: "application/javascript", sizeBytes: 1, sha256: "0" },
                { path: "runtime/client/assets/app.js", contentType: "application/javascript", sizeBytes: 1, sha256: "0" },
              ],
              siteBindings: {
                bindings: [],
                secrets: state.declared.map((name) => ({ name })),
                ignoredRoutingKeys: [],
              },
            },
          }
        : null,
  },
}));
vi.mock("@/lib/storefront/secrets/storefront-secrets.server", () => ({
  readSiteSecretVersions: vi.fn(
    async (_sf: string, _env: string, names: readonly string[]) =>
      new Map(
        names
          .filter((name) => state.vault.has(name))
          .map((name) => [name, state.vault.get(name)!]),
      ),
  ),
}));
vi.mock("@/lib/storefront/service/theme-worker-deployer.factory", () => ({
  createServerThemeWorkerDeployer: () => ({
    kind: "sandbox-wrangler",
    deploy: async (request: {
      releaseId: string;
      plan: { site?: { secretNames: readonly string[] } };
    }) => {
      const secretNames = request.plan.site?.secretNames ?? [];
      const missing = secretNames.filter((name) => !state.vault.has(name));
      if (missing.length > 0) {
        return {
          success: false,
          reason: "SITE_SECRET_MISSING",
          message: `SITE_SECRET_MISSING: The build declares ${missing.join(", ")}, which has no value.`,
        };
      }
      state.uploads.push({ releaseId: request.releaseId, secretNames });
      return {
        success: true,
        scriptName: "morph-theme-x",
        deploymentId: null,
        durationMs: 1,
        siteSecretVersions: Object.fromEntries(
          secretNames.map((name) => [name, state.vault.get(name)!]),
        ),
      };
    },
  }),
}));

const { withDeployedThemeBuildId } = await import(
  "@/lib/storefront/service/theme-worker-deployment-state"
);
const {
  DEPLOYED_SITE_SECRET_VERSIONS_METADATA_KEY,
  readDeployedSiteSecretVersions,
} = await import("@/lib/storefront/service/site-secret-deployment-state");
const { readDeployedThemeBuildId, readDeployedThemeWorkerPolicyVersion } =
  await import("@/lib/storefront/service/theme-worker-deployment-state");
const { publishStorefrontThemeTemplate } = await import(
  "./storefront-themes.serverFn"
);
const secretDeployment = await import(
  "./storefront-site-secret-deployment.serverFn"
);

type Result = {
  success: boolean;
  error?: string;
  reason?: string;
  message: string;
  data?: unknown;
};
const call = (fn: unknown, data?: unknown) =>
  (fn as (args: { data: unknown }) => Promise<Result>)({ data });

const publish = () =>
  call(publishStorefrontThemeTemplate, {
    storefrontId: SF,
    themeId: THEME,
    templateId: "00000000-0000-4000-8000-000000000003",
    expectedDraftRevisionId: "00000000-0000-4000-8000-000000000004",
    expectedDraftGeneration: 1,
    expectedReleaseGeneration: 1,
  });
const status = () =>
  call(secretDeployment.getSiteSecretDeploymentStatusFn, {});
const redeploy = (expectedActiveReleaseId: string | null = state.active) =>
  call(secretDeployment.redeploySiteForSecretsFn, { expectedActiveReleaseId });

const releaseId = (n: number) =>
  `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
function addRelease(release: Release): string {
  const id = releaseId(++state.seq);
  state.releases.set(id, release);
  return id;
}

/** A content-only publish on the live build, as the DAL answers it. */
async function fakePublishTemplate(data: {
  stage: (target: unknown) => Promise<void>;
  beforeSwitch: () => Promise<void>;
}) {
  const active = state.active ? state.releases.get(state.active)! : null;
  if (active && active.content === state.content) {
    return { unchanged: true, releaseId: state.active, themeBuildId: BUILD };
  }
  const previousActiveReleaseId = state.active;
  await data.stage({
    releaseId: releaseId(state.seq + 1),
    themeBuildId: BUILD,
    sourceRevisionId: "src",
    contentPublicationId: null,
    previousDeployed: {
      themeBuildId: readDeployedThemeBuildId(active?.metadata),
      policyVersion: readDeployedThemeWorkerPolicyVersion(active?.metadata),
      siteSecretVersions: readDeployedSiteSecretVersions(active?.metadata),
    },
  });
  await data.beforeSwitch();
  const id = addRelease({ themeBuildId: BUILD, content: state.content, metadata: null });
  state.active = id;
  return {
    unchanged: false,
    releaseId: id,
    themeBuildId: BUILD,
    releaseGeneration: 2,
    releaseCreated: true,
    previousActiveReleaseId,
    previousDeployedThemeBuildId: readDeployedThemeBuildId(active?.metadata),
    previousDeployedPolicyVersion: readDeployedThemeWorkerPolicyVersion(
      active?.metadata,
    ),
    previousDeployedSiteSecretVersions: readDeployedSiteSecretVersions(
      active?.metadata,
    ),
  };
}

/** A live release deployed with the vault as it is now. */
function liveDeployedWith(versions: Record<string, number>) {
  state.active = addRelease({
    themeBuildId: BUILD,
    content: "c1",
    metadata: {
      deployedThemeBuildId: BUILD,
      deployedThemeWorkerPolicyVersion: 1,
      [DEPLOYED_SITE_SECRET_VERSIONS_METADATA_KEY]: versions,
    },
  });
  return state.active;
}

beforeEach(() => {
  vi.clearAllMocks();
  state.releases.clear();
  state.active = null;
  state.seq = 0;
  state.content = "c1";
  state.vault = new Map([
    ["ANTHROPIC_API_KEY", 1],
    ["CONTACT_TO", 1],
  ]);
  state.declared = ["ANTHROPIC_API_KEY", "CONTACT_TO"];
  state.role = "admin";
  state.leaseHeld = false;
  state.uploads.length = 0;
  dal.publishTemplate.mockImplementation(fakePublishTemplate);
  dal.restoreFailedPublish.mockImplementation(
    async (args: { previousActiveReleaseId: string | null }) => {
      state.active = args.previousActiveReleaseId;
    },
  );
  releaseDal.acquireDeploymentLease.mockImplementation(
    async () => !state.leaseHeld,
  );
  releaseDal.recordDeployedThemeBuild.mockImplementation(
    async (args: {
      releaseId: string;
      themeBuildId: string;
      deploymentPolicyApplied: boolean;
      siteSecretVersions?: Record<string, number> | null;
    }) => {
      const release = state.releases.get(args.releaseId)!;
      release.metadata = withDeployedThemeBuildId(
        release.metadata,
        args.themeBuildId,
        args.deploymentPolicyApplied,
        args.siteSecretVersions ?? null,
      );
      return true;
    },
  );
  releaseDal.getById.mockImplementation(async (_sf: string, id: string) => {
    const release = state.releases.get(id);
    return release
      ? {
          id,
          themeId: THEME,
          themeBuildId: release.themeBuildId,
          contentPublicationId: null,
          metadata: release.metadata,
        }
      : null;
  });
  releaseDal.getActive.mockImplementation(async () => {
    if (!state.active) return null;
    const release = state.releases.get(state.active)!;
    return {
      id: state.active,
      themeId: THEME,
      themeBuildId: release.themeBuildId,
      contentPublicationId: null,
      metadata: release.metadata,
    };
  });
  releaseDal.activateRelease.mockImplementation(
    async (args: { releaseId: string; expectedActiveReleaseId: string | null }) => {
      if (state.active !== args.expectedActiveReleaseId) {
        throw new Error(
          "RELEASE_ACTIVATION_CONFLICT: Active release changed concurrently.",
        );
      }
      state.active = args.releaseId;
      return {};
    },
  );
});

const scanForValues = (text: string) => {
  for (const value of Object.values(VALUES)) {
    expect(text).not.toContain(value);
  }
};

describe("a content-only publish while site secrets are stale", () => {
  it("deploys instead of skipping, and records the versions it injected", async () => {
    liveDeployedWith({ ANTHROPIC_API_KEY: 1, CONTACT_TO: 1 });
    state.vault.set("ANTHROPIC_API_KEY", 2);
    state.content = "c2";

    const result = await publish();

    expect(result).toMatchObject({ success: true, message: "Theme published" });
    expect(state.uploads).toHaveLength(1);
    expect(state.uploads[0]!.releaseId).toBe(state.active);
    expect(
      readDeployedSiteSecretVersions(
        state.releases.get(state.active!)!.metadata,
      ),
    ).toEqual({ ANTHROPIC_API_KEY: 2, CONTACT_TO: 1 });
    scanForValues(JSON.stringify([...state.releases.values()]));
  });

  it("still skips when the vault matches what is live, carrying the versions forward", async () => {
    liveDeployedWith({ ANTHROPIC_API_KEY: 1, CONTACT_TO: 1 });
    state.content = "c2";

    const result = await publish();

    expect(result).toMatchObject({ success: true });
    expect(state.uploads).toEqual([]);
    expect(
      readDeployedSiteSecretVersions(
        state.releases.get(state.active!)!.metadata,
      ),
    ).toEqual({ ANTHROPIC_API_KEY: 1, CONTACT_TO: 1 });
  });

  it("still skips when only a secret the build does not declare changed", async () => {
    liveDeployedWith({ ANTHROPIC_API_KEY: 1, CONTACT_TO: 1 });
    state.vault.set("OPENAI_API_KEY", 5);
    state.content = "c2";

    expect(await publish()).toMatchObject({ success: true });
    expect(state.uploads).toEqual([]);
  });
});

describe("the site secret deployment status", () => {
  it("names only the declared secrets whose vault value is newer than the live deploy", async () => {
    const live = liveDeployedWith({ ANTHROPIC_API_KEY: 1, CONTACT_TO: 1 });
    state.vault.set("CONTACT_TO", 3);
    state.vault.set("OPENAI_API_KEY", 9);

    const result = await status();

    expect(result).toMatchObject({
      success: true,
      data: {
        liveReleaseId: live,
        staleSecretNames: ["CONTACT_TO"],
        redeployAvailable: true,
      },
    });
  });

  it("is not stale when the live deploy has the vault's values", async () => {
    liveDeployedWith({ ANTHROPIC_API_KEY: 1, CONTACT_TO: 1 });
    expect(await status()).toMatchObject({
      success: true,
      data: { staleSecretNames: [] },
    });
  });

  it("names a declared secret cleared since the deploy", async () => {
    liveDeployedWith({ ANTHROPIC_API_KEY: 1, CONTACT_TO: 1 });
    state.vault.delete("CONTACT_TO");
    expect(await status()).toMatchObject({
      success: true,
      data: { staleSecretNames: ["CONTACT_TO"] },
    });
  });

  it("is admin-only", async () => {
    expect(
      (
        secretDeployment.getSiteSecretDeploymentStatusFn as unknown as {
          middleware: unknown[];
        }
      ).middleware,
    ).toEqual([middlewares.secretsAdminMiddleware]);
    state.role = "user";
    await expect(status()).rejects.toThrow("FORBIDDEN");
  });
});

describe("redeploying the live release to apply site secrets", () => {
  it("uploads the live release's own artifact again with the vault's current versions, without changing what is live", async () => {
    const live = liveDeployedWith({ ANTHROPIC_API_KEY: 1, CONTACT_TO: 1 });
    state.vault.set("ANTHROPIC_API_KEY", 4);

    const result = await redeploy(live);

    expect(result).toMatchObject({ success: true });
    expect(state.active).toBe(live);
    expect(state.releases.size).toBe(1);
    expect(state.uploads).toEqual([
      { releaseId: live, secretNames: ["ANTHROPIC_API_KEY", "CONTACT_TO"] },
    ]);
    const metadata = state.releases.get(live)!.metadata;
    expect(readDeployedSiteSecretVersions(metadata)).toEqual({
      ANTHROPIC_API_KEY: 4,
      CONTACT_TO: 1,
    });
    expect(readDeployedThemeBuildId(metadata)).toBe(BUILD);
    // Under the storefront's deployment lease, recorded before release.
    expect(releaseDal.acquireDeploymentLease).toHaveBeenCalledTimes(1);
    expect(waitUntil).toHaveBeenCalledTimes(1);
    expect(
      releaseDal.recordDeployedThemeBuild.mock.invocationCallOrder[0],
    ).toBeLessThan(
      releaseDal.releaseDeploymentLease.mock.invocationCallOrder[0]!,
    );
    expect(await status()).toMatchObject({
      data: { staleSecretNames: [] },
    });
    scanForValues(JSON.stringify([result, ...state.releases.values()]));
  });

  it("is admin-only: a non-administrator is refused before anything is deployed", async () => {
    const live = liveDeployedWith({ ANTHROPIC_API_KEY: 1, CONTACT_TO: 1 });
    state.vault.set("ANTHROPIC_API_KEY", 2);
    expect(
      (
        secretDeployment.redeploySiteForSecretsFn as unknown as {
          middleware: unknown[];
        }
      ).middleware,
    ).toEqual([middlewares.secretsAdminMiddleware]);
    for (const role of ["user", null]) {
      state.role = role;
      await expect(redeploy(live)).rejects.toThrow();
    }
    expect(state.uploads).toEqual([]);
    expect(releaseDal.acquireDeploymentLease).not.toHaveBeenCalled();
  });

  it("is refused while a publish holds the storefront's deployment lease", async () => {
    const live = liveDeployedWith({ ANTHROPIC_API_KEY: 1, CONTACT_TO: 1 });
    state.vault.set("ANTHROPIC_API_KEY", 2);
    state.leaseHeld = true;

    const result = await redeploy(live);

    expect(result).toMatchObject({
      success: false,
      error: "SITE_REDEPLOY_CONFLICT",
    });
    expect(state.uploads).toEqual([]);
    expect(releaseDal.activateRelease).not.toHaveBeenCalled();
    expect(releaseDal.recordDeployedThemeBuild).not.toHaveBeenCalled();
  });

  it("is refused when another release went live since the admin looked", async () => {
    const seen = liveDeployedWith({ ANTHROPIC_API_KEY: 1, CONTACT_TO: 1 });
    const newer = liveDeployedWith({ ANTHROPIC_API_KEY: 1, CONTACT_TO: 1 });
    state.vault.set("ANTHROPIC_API_KEY", 2);

    const result = await redeploy(seen);

    expect(result).toMatchObject({
      success: false,
      error: "SITE_REDEPLOY_CONFLICT",
    });
    expect(state.active).toBe(newer);
    expect(state.uploads).toEqual([]);
  });

  it("is refused when nothing is live", async () => {
    expect(await redeploy(releaseId(99))).toMatchObject({
      success: false,
      error: "SITE_REDEPLOY_CONFLICT",
    });
    expect(state.uploads).toEqual([]);
  });

  it("keeps the live release and its record when a declared secret has no value", async () => {
    const live = liveDeployedWith({ ANTHROPIC_API_KEY: 1, CONTACT_TO: 1 });
    state.vault.delete("CONTACT_TO");

    const result = await redeploy(live);

    expect(result).toMatchObject({
      success: false,
      error: "SITE_REDEPLOY_FAILED",
      reason: "SITE_SECRET_MISSING",
    });
    expect(state.active).toBe(live);
    expect(readDeployedSiteSecretVersions(state.releases.get(live)!.metadata))
      .toEqual({ ANTHROPIC_API_KEY: 1, CONTACT_TO: 1 });
  });
});
