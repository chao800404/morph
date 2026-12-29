// @vitest-environment node
import { describe, expect, it, vi } from "vitest";
import { sandboxPackAware } from "@/lib/storefront/compiler/sandbox-file-sink.test-support";
import { collectNativeAstroArtifact } from "../theme-framework/astro-native-build";
import { planThemeWorkerDeployment } from "../service/theme-worker-deployment-plan";
import {
  SITE_SECRETS_DIR_COMMAND,
  SandboxWranglerThemeWorkerDeployer,
  wranglerDeployConfig,
} from "../service/sandbox-wrangler-theme-worker-deployer";
import { validatingGetSandbox } from "../service/sandbox-id.test-support";
import type { ThemeWorkerDeploymentRequest } from "../service/theme-worker-deployer.types";
import type { CanonicalThemeBuildManifest } from "../compiler/theme-build-artifact-store.types";
import {
  checkResolvedSiteBindings,
  readSiteBindingDeclaration,
} from "./site-binding-admission";
import type {
  ResolvedSiteBinding,
  SiteBindingDeclaration,
} from "./site-binding-types";
import type { SiteSecretSource } from "./site-secret-source";
import { CORE_SELF, CORE_SELF_RAW } from "./site-binding.test-support";
import { NATIVE_ASTRO_COMPILER_ID } from "../theme-framework/astro-native-build";
import { serializeMorphSelfResources } from "./morph-self-resources";

/**
 * Theme-owned bindings, admission (theme-owned-bindings-plan §3 a, c, d):
 * the Astro build output, the stored declaration, the deployment plan and
 * the deployer, on 守拙's own config.
 */

const OUT = ".cloudflare/output/v1";
const enc = (value: unknown) => JSON.stringify(value);

/**
 * What `astro build` wrote for 守拙 (shouzhuo-openai, cloudflare.config.ts,
 * 2026-12-17, @cloudflare/vite-plugin 2.0.3), byte for byte. The ids are
 * the owner's own resources; none may reach a plan or a deploy config.
 */
const SHOUZHUO_WORKER = {
  name: "shouzhuo-site",
  compatibilityDate: "2026-12-01",
  compatibilityFlags: ["nodejs_compat"],
  domains: ["showtrue.com.tw", "www.showtrue.com.tw"],
  observability: { enabled: true },
  workersDev: false,
  previewUrls: false,
  env: {
    UPLOADS: { type: "r2", name: "shouzhuo-site-assets" },
    USAGE: { type: "kv", id: "f27b3d13da664bde96e2a9b15e2dd0c5" },
    AUTH_DB: { type: "d1", id: "770e9aea-5b9d-4bc0-9641-5273cfe04ab8" },
    EMAIL: {
      type: "send-email",
      allowedSenderAddresses: ["noreply@mail.showtrue.com.tw"],
    },
    AI_RATE_LIMIT: {
      type: "rate-limit",
      namespace: "1001",
      simple: { limit: 30, period: 60 },
    },
    ANTHROPIC_API_KEY: { type: "secret" },
    BETTER_AUTH_SECRET: { type: "secret" },
    ALLOWED_EMAILS: { type: "secret" },
    CONTACT_TO: { type: "secret" },
    ASSETS: { type: "assets" },
  },
  manifest: { type: "partial", mainModule: "entry.mjs", modules: {} },
};
const THEME_IDS = [
  "shouzhuo-site-assets",
  "f27b3d13da664bde96e2a9b15e2dd0c5",
  "770e9aea-5b9d-4bc0-9641-5273cfe04ab8",
];

const built = (worker: Record<string, unknown>) =>
  new Map(
    Object.entries({
      [`${OUT}/config.json`]: enc({
        producer: { name: "@cloudflare/vite-plugin", version: "2.0.3" },
        buildContext: { isPreview: false, mode: "production" },
      }),
      [`${OUT}/workers/default/worker.config.json`]: enc(worker),
      [`${OUT}/workers/default/bundle/entry.mjs`]: "export default {}",
      [`${OUT}/workers/default/assets/index.html`]: "<h1>home</h1>",
    }),
  );

const withEnv = (env: Record<string, unknown>) =>
  built({ ...SHOUZHUO_WORKER, env: { ASSETS: { type: "assets" }, ...env } });

const SHOUZHUO_DECLARATION: SiteBindingDeclaration = {
  bindings: [
    { name: "UPLOADS", type: "r2" },
    { name: "USAGE", type: "kv" },
    { name: "AUTH_DB", type: "d1", migrationsDir: null },
    {
      name: "EMAIL",
      type: "send_email",
      allowedSenderAddresses: ["noreply@mail.showtrue.com.tw"],
      destinationAddress: null,
    },
    { name: "AI_RATE_LIMIT", type: "ratelimit", limit: 30, period: 60 },
  ],
  secrets: [
    { name: "ANTHROPIC_API_KEY" },
    { name: "BETTER_AUTH_SECRET" },
    { name: "ALLOWED_EMAILS" },
    { name: "CONTACT_TO" },
  ],
  ignoredRoutingKeys: ["domains"],
};

/** What Morph resolved for 守拙 in its own account: none of the Theme's ids. */
const RESOLVED: ResolvedSiteBinding[] = [
  { name: "UPLOADS", type: "r2", bucketName: "morph-site-sf1-publish-uploads" },
  { name: "USAGE", type: "kv", namespaceId: "0123456789abcdef0123456789abcdef" },
  {
    name: "AUTH_DB",
    type: "d1",
    databaseId: "11111111-2222-4333-8444-555555555555",
    databaseName: "morph-site-sf1-publish-auth-db",
  },
  {
    name: "EMAIL",
    type: "send_email",
    allowedSenderAddresses: ["noreply@mail.showtrue.com.tw"],
    destinationAddress: null,
  },
  {
    name: "AI_RATE_LIMIT",
    type: "ratelimit",
    namespaceId: "424242",
    limit: 30,
    period: 60,
  },
];

describe("an Astro build output that declares the site's own resources (守拙)", () => {
  it("is admitted, reduced to names and kept options, with no id of the Theme's", async () => {
    const artifact = await collectNativeAstroArtifact(built(SHOUZHUO_WORKER));
    expect("metadata" in artifact && artifact.metadata).toEqual({
      siteBindings: SHOUZHUO_DECLARATION,
    });
    const everything = JSON.stringify(artifact.metadata);
    const config = new TextDecoder().decode(
      await artifact.files.get("runtime/server/wrangler.json")!.read(),
    );
    for (const id of [...THEME_IDS, "1001"]) {
      expect(everything).not.toContain(id);
      expect(config).not.toContain(id);
    }
    // The Worker config the plan reads carries no binding and no route, and
    // the settings the site wrote.
    expect(JSON.parse(config)).toEqual({
      name: "shouzhuo-site",
      main: "entry.mjs",
      compatibility_date: "2026-12-01",
      compatibility_flags: ["nodejs_compat"],
      assets: { directory: "../client", binding: "ASSETS" },
      observability: { enabled: true },
    });
  });

  it("ignores its domains with a notice naming them and Settings > Domains", async () => {
    const artifact = await collectNativeAstroArtifact(built(SHOUZHUO_WORKER));
    expect("warnings" in artifact && artifact.warnings).toEqual([
      {
        code: "SITE_ROUTING_IGNORED",
        message: expect.stringMatching(
          /cloudflare\.config\.ts sets domains \(showtrue\.com\.tw, www\.showtrue\.com\.tw\)\..*Settings > Domains/,
        ),
      },
    ]);
    const routed = await collectNativeAstroArtifact(
      built({ ...SHOUZHUO_WORKER, workersDev: true, previewUrls: true, routes: ["a.example.com/*"] }),
    );
    expect(
      "metadata" in routed &&
        (routed.metadata?.siteBindings as SiteBindingDeclaration).ignoredRoutingKeys,
    ).toEqual(["domains", "workersDev", "previewUrls", "routes"]);
  });

  it("adds nothing to a build that declares nothing", async () => {
    const artifact = await collectNativeAstroArtifact(
      built({
        name: "theme",
        compatibilityDate: "2026-12-08",
        env: { ASSETS: { type: "assets" } },
        manifest: { type: "partial", mainModule: "entry.mjs", modules: {} },
      }),
    );
    expect("metadata" in artifact ? artifact.metadata : undefined).toBeUndefined();
    expect("warnings" in artifact ? artifact.warnings : undefined).toBeUndefined();
  });

  it("ignores an entry a config left false (DEV_… : dev && secret())", async () => {
    const artifact = await collectNativeAstroArtifact(
      withEnv({ DEV_ANTHROPIC_BASE_URL: false, TOKEN: { type: "secret" } }),
    );
    expect(
      "metadata" in artifact && artifact.metadata?.siteBindings,
    ).toMatchObject({ secrets: [{ name: "TOKEN" }] });
  });

  it("still refuses every other binding type, by name", async () => {
    for (const type of ["queue", "ai", "durable-object", "hyperdrive", "browser", "vectorize", "secrets-store-secret"]) {
      await expect(
        collectNativeAstroArtifact(withEnv({ OTHER: { type } })),
        type,
      ).rejects.toThrow(
        new RegExp(`^NATIVE_BINDINGS_UNMAPPED: .*OTHER \\(${type}\\)`),
      );
    }
  });

  it("refuses an option Morph has not checked, remote, and a 6th of a type", async () => {
    const cases: Array<[Record<string, unknown>, RegExp]> = [
      [{ DB: { type: "d1", jurisdiction: "eu" } }, /^SITE_BINDING_OPTION_UNSUPPORTED: .*jurisdiction.*DB/],
      [{ B: { type: "r2", dev: { remote: true } } }, /^NATIVE_REMOTE_BINDING: .*B/],
      [
        { B: { type: "r2", dev: { experimentalS3Credentials: { accessKeyId: "k", secretAccessKey: "s" } } } },
        /^SITE_BINDING_OPTION_UNSUPPORTED: .*dev\.experimentalS3Credentials/,
      ],
      [{ M: { type: "send-email" } }, /^SITE_EMAIL_SENDER_UNRESTRICTED: .*M/],
      [
        { M: { type: "send-email", allowedSenderAddresses: ["a@b.example"], allowedDestinationAddresses: ["c@d.example"] } },
        /^SITE_BINDING_OPTION_UNSUPPORTED: .*allowedDestinationAddresses/,
      ],
      [{ M: { type: "send-email", allowedSenderAddresses: ["not an address"] } }, /^SITE_BINDING_INVALID: /],
      [{ R: { type: "rate-limit", namespace: "1", simple: { limit: 30, period: 30 } } }, /^SITE_BINDING_INVALID: .*R/],
      [{ R: { type: "rate-limit", namespace: "1", simple: { limit: 0.5, period: 60 } } }, /^SITE_BINDING_INVALID: /],
      [{ MORPH_DB: { type: "d1" } }, /^NATIVE_BINDING_NAME_CLASH: .*MORPH_DB/],
      [{ S: { type: "secret", value: "x" } }, /^SITE_BINDING_OPTION_UNSUPPORTED: /],
      [
        Object.fromEntries(
          ["A", "B", "C", "D", "E", "F"].map((name) => [`K${name}`, { type: "kv" }]),
        ),
        /^SITE_BINDING_LIMIT: .*6 kv bindings.*at most 5/,
      ],
    ];
    for (const [env, pattern] of cases) {
      await expect(
        collectNativeAstroArtifact(withEnv(env)),
        JSON.stringify(env),
      ).rejects.toThrow(pattern);
    }
    // Five of a type is the cap, not over it.
    await collectNativeAstroArtifact(
      withEnv(Object.fromEntries(["A", "B", "C", "D", "E"].map((n) => [`K${n}`, { type: "kv" }]))),
    );
  });

  it("never names a refused option's value", async () => {
    const message = await collectNativeAstroArtifact(
      withEnv({ B: { type: "r2", name: "secret-bucket-name", jurisdiction: "eu-hidden" } }),
    ).then(() => "", (error: Error) => error.message);
    expect(message).toMatch(/^SITE_BINDING_OPTION_UNSUPPORTED/);
    expect(message).not.toContain("secret-bucket-name");
    expect(message).not.toContain("eu-hidden");
  });
});

describe("the stored declaration", () => {
  it("reads back exactly what admission writes", () => {
    expect(readSiteBindingDeclaration(SHOUZHUO_DECLARATION)).toEqual(
      SHOUZHUO_DECLARATION,
    );
  });

  it("refuses anything else (fail closed)", () => {
    const tampered: unknown[] = [
      { ...SHOUZHUO_DECLARATION, bindings: [{ name: "Q", type: "queue" }] },
      { ...SHOUZHUO_DECLARATION, bindings: [{ name: "K", type: "kv", id: "f27b3d13da664bde96e2a9b15e2dd0c5" }] },
      { ...SHOUZHUO_DECLARATION, bindings: [{ name: "R", type: "ratelimit", limit: 1, period: 30 }] },
      { ...SHOUZHUO_DECLARATION, bindings: [{ name: "D", type: "d1", migrationsDir: "../core" }] },
      { ...SHOUZHUO_DECLARATION, secrets: [{ name: "MORPH_SERVER_KEY" }] },
      { ...SHOUZHUO_DECLARATION, extra: true },
      { bindings: [], secrets: [] },
      null,
    ];
    for (const value of tampered) {
      expect(readSiteBindingDeclaration(value), JSON.stringify(value)).toMatchObject({
        ok: false,
        code: expect.stringMatching(/^SITE_BINDING_|^NATIVE_BINDING_NAME_CLASH$/),
      });
    }
  });
});

describe("resolved bindings against the declaration", () => {
  it("accept exactly one well-formed resource per declared binding", () => {
    expect(checkResolvedSiteBindings(SHOUZHUO_DECLARATION, RESOLVED)).toEqual(RESOLVED);
  });

  it("refuse a missing, extra, retyped, reshaped or changed resource", () => {
    const cases: Array<[ResolvedSiteBinding[] | undefined, string]> = [
      [undefined, "SITE_BINDING_UNMAPPED"],
      [RESOLVED.slice(1), "SITE_BINDING_UNMAPPED"],
      [[...RESOLVED, { name: "EXTRA", type: "kv", namespaceId: "0".repeat(32) }], "SITE_BINDING_UNDECLARED"],
      [[{ name: "UPLOADS", type: "kv", namespaceId: "0".repeat(32) }, ...RESOLVED.slice(1)], "SITE_BINDING_INVALID"],
      [[{ ...RESOLVED[0]!, bucketName: "../x" } as ResolvedSiteBinding, ...RESOLVED.slice(1)], "SITE_BINDING_INVALID"],
      [[...RESOLVED.slice(0, 4), { ...RESOLVED[4]!, period: 10 } as ResolvedSiteBinding], "SITE_BINDING_INVALID"],
      [[...RESOLVED.slice(0, 3), { ...RESOLVED[3]!, allowedSenderAddresses: ["x@evil.example"] } as ResolvedSiteBinding, RESOLVED[4]!], "SITE_BINDING_INVALID"],
      [[{ ...RESOLVED[0]!, accountId: "abc" } as unknown as ResolvedSiteBinding, ...RESOLVED.slice(1)], "SITE_BINDING_INVALID"],
      [[RESOLVED[0]!, RESOLVED[0]!, ...RESOLVED.slice(1)], "SITE_BINDING_INVALID"],
    ];
    for (const [resolved, code] of cases) {
      expect(checkResolvedSiteBindings(SHOUZHUO_DECLARATION, resolved), JSON.stringify(resolved)).toMatchObject({ ok: false, code });
    }
  });
});

// ---------------------------------------------------------------------------
// Deployment plan
// ---------------------------------------------------------------------------

const manifest = (siteBindings?: unknown) =>
  ({
    compilerId: "morph-native-astro",
    runtime: {
      kind: "cloudflare-worker",
      workerEntry: "runtime/server/entry.mjs",
      clientAssetsDirectory: "runtime/client",
    },
    files: [
      { path: "runtime/server/entry.mjs", contentType: "application/javascript", sizeBytes: 1, sha256: "0".repeat(64) },
      { path: "runtime/server/wrangler.json", contentType: "application/json", sizeBytes: 1, sha256: "0".repeat(64) },
      { path: "runtime/client/app.js", contentType: "application/javascript", sizeBytes: 1, sha256: "0".repeat(64) },
    ],
    ...(siteBindings === undefined ? {} : { siteBindings }),
  }) as unknown as CanonicalThemeBuildManifest;

const WORKER_CONFIG = {
  name: "shouzhuo-site",
  main: "entry.mjs",
  compatibility_date: "2026-12-01",
  compatibility_flags: ["nodejs_compat"],
  assets: { directory: "../client", binding: "ASSETS" },
};

describe("the deployment plan of a build with site bindings", () => {
  it("carries the resolved bindings and the declared secret names for production", () => {
    const result = planThemeWorkerDeployment({
      target: "production",
      storefrontId: "sf1",
      manifest: manifest(SHOUZHUO_DECLARATION),
      workerConfig: WORKER_CONFIG,
      siteBindings: RESOLVED,
      selfResources: CORE_SELF_RAW,
    });
    expect(result).toMatchObject({
      success: true,
      plan: {
        site: {
          bindings: RESOLVED,
          secretNames: ["ANTHROPIC_API_KEY", "BETTER_AUTH_SECRET", "ALLOWED_EMAILS", "CONTACT_TO"],
        },
      },
    });
  });

  it("refuses production when a declared binding is unmapped, and changes nothing else", () => {
    expect(
      planThemeWorkerDeployment({
        target: "production",
        storefrontId: "sf1",
        manifest: manifest(SHOUZHUO_DECLARATION),
        workerConfig: WORKER_CONFIG,
      }),
    ).toMatchObject({ success: false, reason: "SITE_BINDING_UNMAPPED" });
  });

  it("refuses a tampered stored declaration at the third layer", () => {
    expect(
      planThemeWorkerDeployment({
        target: "production",
        storefrontId: "sf1",
        manifest: manifest({ ...SHOUZHUO_DECLARATION, bindings: [{ name: "Q", type: "queue" }] }),
        workerConfig: WORKER_CONFIG,
        siteBindings: RESOLVED,
        selfResources: CORE_SELF_RAW,
      }),
    ).toMatchObject({ success: false, reason: "SITE_BINDING_INVALID" });
  });

  it("binds no real resource and no secret in a Build Preview", () => {
    const preview = planThemeWorkerDeployment({
      target: "build-preview",
      storefrontId: "sf1",
      manifest: manifest(SHOUZHUO_DECLARATION),
      workerConfig: WORKER_CONFIG,
    });
    expect(preview.success && preview.plan.site).toBeUndefined();
    expect(
      planThemeWorkerDeployment({
        target: "build-preview",
        storefrontId: "sf1",
        manifest: manifest(SHOUZHUO_DECLARATION),
        workerConfig: WORKER_CONFIG,
        siteBindings: RESOLVED,
        selfResources: CORE_SELF_RAW,
      }),
    ).toMatchObject({ success: false, reason: "SITE_BINDING_INVALID" });
  });

  it("is unchanged for a build that declares nothing, and refuses resources given to it", () => {
    const plain = planThemeWorkerDeployment({
      target: "production",
      storefrontId: "sf1",
      manifest: manifest(),
      workerConfig: WORKER_CONFIG,
    });
    expect(plain.success && "site" in plain.plan).toBe(false);
    expect(
      planThemeWorkerDeployment({
        target: "production",
        storefrontId: "sf1",
        manifest: manifest(),
        workerConfig: WORKER_CONFIG,
        siteBindings: RESOLVED,
        selfResources: CORE_SELF_RAW,
      }),
    ).toMatchObject({ success: false, reason: "SITE_BINDING_INVALID" });
  });

  it("still refuses a binding list in the build's own Worker config", () => {
    for (const key of ["d1_databases", "kv_namespaces", "r2_buckets", "send_email", "ratelimits"]) {
      expect(
        planThemeWorkerDeployment({
          target: "production",
          storefrontId: "sf1",
          manifest: manifest(SHOUZHUO_DECLARATION),
          workerConfig: { ...WORKER_CONFIG, [key]: [{ binding: "X", name: "X" }] },
          siteBindings: RESOLVED,
          selfResources: CORE_SELF_RAW,
        }),
        key,
      ).toMatchObject({ success: false, reason: "FORBIDDEN_BINDING" });
    }
  });
});

// ---------------------------------------------------------------------------
// Deployer
// ---------------------------------------------------------------------------

const TOKEN = "cf_live_token_abcdef0123456789";
const ACCOUNT = "acct_0123456789abcdef";
const SECRET_VALUES: Record<string, string> = {
  ANTHROPIC_API_KEY: "sk-ant-THE-REAL-KEY-0001",
  BETTER_AUTH_SECRET: "better-auth-signing-secret-0002",
  ALLOWED_EMAILS: "owner@showtrue.com.tw",
  CONTACT_TO: "inbox@showtrue.com.tw",
};

function sitePlan(): ThemeWorkerDeploymentRequest["plan"] {
  const planned = planThemeWorkerDeployment({
    target: "production",
    storefrontId: "sf1",
    manifest: manifest(SHOUZHUO_DECLARATION),
    workerConfig: WORKER_CONFIG,
    siteBindings: RESOLVED,
    selfResources: CORE_SELF_RAW,
  });
  if (!planned.success) throw new Error(planned.message);
  return planned.plan;
}

function harness(options: {
  secrets?: Record<string, string>;
  listed?: string;
  failDeploy?: string;
  noSource?: boolean;
  /** The container has no /dev/shm: mktemp falls back to the temp directory. */
  noShm?: boolean;
}) {
  const writes = new Map<string, string>();
  const commands: string[] = [];
  const reads: string[][] = [];
  const session = {
    mkdir: vi.fn(async () => {}),
    writeFile: vi.fn(async (path: string, content: string) => {
      writes.set(path, content);
    }),
    readFile: vi.fn(),
    exec: vi.fn(async (command: string) => {
      commands.push(command);
      if (/ deploy /.test(command) && options.failDeploy) {
        return { success: false, exitCode: 1, stdout: "", stderr: options.failDeploy };
      }
      if (/ secret list /.test(command)) {
        return { success: true, exitCode: 0, stdout: options.listed ?? "[]", stderr: "" };
      }
      if (command === SITE_SECRETS_DIR_COMMAND) {
        return options.noShm
          ? { success: true, exitCode: 0, stdout: "/tmp/morph-site-secrets.Ab12Cd34Ef\n", stderr: "" }
          : { success: true, exitCode: 0, stdout: "/dev/shm/morph-site-secrets.Zy98Xw76Vu\n", stderr: "" };
      }
      return { success: true, exitCode: 0, stdout: "Current Version ID: 0123abcd-0000", stderr: "" };
    }),
    destroy: vi.fn(async () => {}),
  };
  const source = (storefrontId: string): SiteSecretSource => ({
    read: async (names) => {
      reads.push([storefrontId, ...names]);
      const all = options.secrets ?? SECRET_VALUES;
      // Each value at its own vault version, so the reported versions are
      // told apart per name.
      return new Map(
        names
          .filter((n) => n in all)
          .map((n) => [n, { value: all[n]!, valueVersion: n.length }]),
      );
    },
  });
  const deployer = new SandboxWranglerThemeWorkerDeployer({
    sandboxProvider: { getSandbox: validatingGetSandbox(sandboxPackAware(session)) },
    r2Bucket: {
      get: vi.fn(async () => ({
        arrayBuffer: async () => new TextEncoder().encode("bytes").buffer,
      })),
    } as never,
    credentials: { apiToken: TOKEN, accountId: ACCOUNT },
    ...(options.noSource ? {} : { siteSecrets: source }),
  });
  return { deployer, writes, commands, reads, session };
}

const deployRequest = (): ThemeWorkerDeploymentRequest => ({
  storefrontId: "sf1",
  releaseId: "rel_1",
  themeBuildId: "bld_1",
  artifactPrefix: "themes/th_1/builds/bld_1",
  plan: sitePlan(),
});

describe("the deploy config of a plan with site bindings", () => {
  it("binds the resolved resources only, byte for byte, with no route and no secret", () => {
    const config = wranglerDeployConfig(sitePlan());
    expect(config).toEqual({
      name: "morph-theme-sf1",
      main: "entry.mjs",
      compatibility_date: "2026-12-01",
      compatibility_flags: ["nodejs_compat", "global_fetch_strictly_public"],
      assets: { directory: "../client", binding: "ASSETS" },
      no_bundle: true,
      rules: [{ type: "ESModule", globs: ["**/*.js", "**/*.mjs"] }],
      workers_dev: false,
      preview_urls: false,
      upload_source_maps: false,
      d1_databases: [
        {
          binding: "AUTH_DB",
          database_id: "11111111-2222-4333-8444-555555555555",
          database_name: "morph-site-sf1-publish-auth-db",
        },
      ],
      r2_buckets: [{ binding: "UPLOADS", bucket_name: "morph-site-sf1-publish-uploads" }],
      kv_namespaces: [{ binding: "USAGE", id: "0123456789abcdef0123456789abcdef" }],
      send_email: [
        { name: "EMAIL", allowed_sender_addresses: ["noreply@mail.showtrue.com.tw"] },
      ],
      ratelimits: [
        { name: "AI_RATE_LIMIT", namespace_id: "424242", simple: { limit: 30, period: 60 } },
      ],
    });
    const text = JSON.stringify(config);
    for (const id of [...THEME_IDS, '"1001"', ...Object.values(SECRET_VALUES)]) {
      expect(text).not.toContain(id);
    }
  });
});

describe("deploying a plan with site secrets", () => {
  it("hands the declared values to wrangler in a tmpfs secrets file, then removes it", async () => {
    const { deployer, writes, commands, reads } = harness({});
    const result = await deployer.deploy(deployRequest());
    expect(result).toMatchObject({ success: true });
    // The versions it injected, by name, for the release record; never a
    // value (secret-change redeploy).
    expect(result.success && result.siteSecretVersions).toEqual({
      ANTHROPIC_API_KEY: "ANTHROPIC_API_KEY".length,
      BETTER_AUTH_SECRET: "BETTER_AUTH_SECRET".length,
      ALLOWED_EMAILS: "ALLOWED_EMAILS".length,
      CONTACT_TO: "CONTACT_TO".length,
    });
    for (const value of Object.values(SECRET_VALUES)) {
      expect(JSON.stringify(result)).not.toContain(value);
    }
    expect(reads).toEqual([
      ["sf1", "ANTHROPIC_API_KEY", "BETTER_AUTH_SECRET", "ALLOWED_EMAILS", "CONTACT_TO"],
    ]);
    const secretFiles = [...writes.keys()].filter((path) => path.startsWith("/dev/shm/"));
    expect(secretFiles).toHaveLength(1);
    const secretFile = secretFiles[0]!;
    expect(secretFile).toBe("/dev/shm/morph-site-secrets.Zy98Xw76Vu/secrets.json");
    expect(commands).toContain(`chmod 600 '${secretFile}'`);
    // JSON, never dotenv: wrangler expands $VAR in a dotenv file.
    expect(JSON.parse(writes.get(secretFile)!)).toEqual(SECRET_VALUES);
    const deploy = commands.find((command) => / deploy /.test(command))!;
    expect(deploy).toContain(`--secrets-file ${secretFile}`);
    expect(commands.indexOf(`rm -rf '/dev/shm/morph-site-secrets.Zy98Xw76Vu'`)).toBeGreaterThan(commands.indexOf(deploy));
    // Artifact scan: nothing else written into the container holds a value.
    for (const [path, content] of writes) {
      if (path === secretFile) continue;
      for (const value of Object.values(SECRET_VALUES)) {
        expect(content, path).not.toContain(value);
      }
    }
    for (const command of commands) {
      for (const value of Object.values(SECRET_VALUES)) {
        expect(command).not.toContain(value);
      }
    }
  });

  it("refuses before any container starts when a declared secret has no value", async () => {
    const { deployer, session, reads } = harness({
      secrets: { ANTHROPIC_API_KEY: "x".repeat(20) },
    });
    const result = await deployer.deploy(deployRequest());
    expect(result).toMatchObject({
      success: false,
      reason: "SITE_SECRET_MISSING",
      message: expect.stringContaining("BETTER_AUTH_SECRET, ALLOWED_EMAILS, CONTACT_TO"),
    });
    expect(reads).toHaveLength(1);
    expect(session.exec).not.toHaveBeenCalled();
  });

  it("refuses when no secret source is configured", async () => {
    const { deployer, session } = harness({ noSource: true });
    expect(await deployer.deploy(deployRequest())).toMatchObject({
      success: false,
      reason: "SITE_SECRET_MISSING",
    });
    expect(session.exec).not.toHaveBeenCalled();
  });

  it("redacts every secret value from a failed deployment's output", async () => {
    const { deployer, commands } = harness({
      failDeploy: `bindings: ${Object.values(SECRET_VALUES).join(" ")} token ${TOKEN}`,
    });
    const result = await deployer.deploy(deployRequest());
    expect(result.success).toBe(false);
    const surfaced = JSON.stringify(result);
    for (const value of [...Object.values(SECRET_VALUES), TOKEN]) {
      expect(surfaced).not.toContain(value);
    }
    // The file is removed even when the deploy fails.
    expect(commands).toContain(`rm -rf '/dev/shm/morph-site-secrets.Zy98Xw76Vu'`);
  });

  it("deletes the Worker's secrets the build no longer declares, never a MORPH_ one", async () => {
    const { deployer, commands } = harness({
      listed: enc([
        { name: "ANTHROPIC_API_KEY", type: "secret_text" },
        { name: "OLD_KEY", type: "secret_text" },
        { name: "MORPH_SERVER_KEY", type: "secret_text" },
      ]),
    });
    expect(await deployer.deploy(deployRequest())).toMatchObject({ success: true });
    const deploy = commands.findIndex((command) => / deploy /.test(command));
    const list = commands.findIndex((command) => / secret list /.test(command));
    expect(list).toBeGreaterThan(deploy);
    expect(commands.filter((command) => / secret delete /.test(command))).toEqual([
      expect.stringMatching(/ secret delete OLD_KEY --name morph-theme-sf1 /),
    ]);
  });

  it("fails closed when the Worker's secrets cannot be listed", async () => {
    const { deployer } = harness({ listed: "not json" });
    expect(await deployer.deploy(deployRequest())).toMatchObject({
      success: false,
      reason: "DEPLOY_ERROR",
      message: expect.stringContaining("SITE_SECRET_CLEANUP_FAILED"),
    });
  });
});

describe("the plan's deny lock on resolved bindings", () => {
  const plan = (overrides: Partial<Parameters<typeof planThemeWorkerDeployment>[0]>) =>
    planThemeWorkerDeployment({
      target: "production",
      storefrontId: "sf1",
      manifest: manifest(SHOUZHUO_DECLARATION),
      workerConfig: WORKER_CONFIG,
      siteBindings: RESOLVED,
      selfResources: CORE_SELF_RAW,
      ...overrides,
    });

  it("refuses every plan that binds a resource when Core's self list is missing", () => {
    expect(plan({ selfResources: undefined })).toMatchObject({
      success: false,
      reason: "SITE_BINDING_DENIED",
    });
    expect(plan({ selfResources: "not json" })).toMatchObject({
      success: false,
      reason: "SITE_BINDING_DENIED",
    });
  });

  it("refuses a mapping edited to point at Core's own D1, KV, R2 or rate limit", () => {
    // Core's list in the shapes a real mapping has, so only the deny lock
    // can refuse them.
    const self = {
      ...CORE_SELF,
      d1Ids: ["99999999-2222-4333-8444-555555555555"],
      d1Names: ["morph-d1-global"],
      kvIds: ["d59ec872d59ec872d59ec872d59ec872"],
      r2Names: ["morph-r2-global"],
      ratelimitNamespaceIds: ["900001"],
    };
    const selfResources = serializeMorphSelfResources(self);
    const edited = (patch: (binding: (typeof RESOLVED)[number]) => (typeof RESOLVED)[number]) =>
      RESOLVED.map(patch);
    expect(plan({ selfResources })).toMatchObject({ success: true });
    for (const siteBindings of [
      edited((b) => (b.type === "d1" ? { ...b, databaseId: self.d1Ids[0]! } : b)),
      edited((b) => (b.type === "d1" ? { ...b, databaseName: self.d1Names[0]! } : b)),
      edited((b) => (b.type === "kv" ? { ...b, namespaceId: self.kvIds[0]! } : b)),
      edited((b) => (b.type === "r2" ? { ...b, bucketName: self.r2Names[0]! } : b)),
      edited((b) => (b.type === "ratelimit" ? { ...b, namespaceId: self.ratelimitNamespaceIds[0]! } : b)),
    ]) {
      expect(plan({ siteBindings, selfResources })).toMatchObject({
        success: false,
        reason: "SITE_BINDING_DENIED",
      });
    }
  });

  it("passes the site's own resources", () => {
    expect(plan({})).toMatchObject({ success: true });
  });
});

describe("a native build that declares nothing", () => {
  it.each([NATIVE_ASTRO_COMPILER_ID])(
    "still cleans the Worker's site secrets in production (%s)",
    (compilerId) => {
      const planned = planThemeWorkerDeployment({
        target: "production",
        storefrontId: "sf1",
        manifest: { ...manifest(), compilerId } as CanonicalThemeBuildManifest,
        workerConfig: WORKER_CONFIG,
      });
      expect(planned).toMatchObject({ success: true, plan: { site: { bindings: [], secretNames: [] } } });
    },
  );

  it("removes every non-Morph secret a previous build left, binding and injecting nothing", async () => {
    const { deployer, commands, reads, writes } = harness({
      listed: enc([
        { name: "ANTHROPIC_API_KEY", type: "secret_text" },
        { name: "MORPH_SERVER_KEY", type: "secret_text" },
      ]),
    });
    const planned = planThemeWorkerDeployment({
      target: "production",
      storefrontId: "sf1",
      manifest: { ...manifest(), compilerId: NATIVE_ASTRO_COMPILER_ID } as CanonicalThemeBuildManifest,
      workerConfig: WORKER_CONFIG,
    });
    if (!planned.success) throw new Error(planned.message);
    expect(await deployer.deploy({ ...deployRequest(), plan: planned.plan })).toMatchObject({ success: true });
    expect(reads).toEqual([]);
    expect(commands).not.toContain(SITE_SECRETS_DIR_COMMAND);
    expect(commands.find((command) => / deploy /.test(command))).not.toContain("--secrets-file");
    expect(commands.filter((command) => / secret delete /.test(command))).toEqual([
      expect.stringMatching(/ secret delete ANTHROPIC_API_KEY --name morph-theme-sf1 /),
    ]);
    const config = JSON.parse([...writes].find(([path]) => path.endsWith("/wrangler.json"))![1]);
    expect(config).not.toHaveProperty("d1_databases");
  });
});

describe("the secrets file without /dev/shm", () => {
  it("falls back to a fresh private temp directory, removed after the deploy", async () => {
    const { deployer, writes, commands } = harness({ noShm: true });
    expect(await deployer.deploy(deployRequest())).toMatchObject({ success: true });
    const file = "/tmp/morph-site-secrets.Ab12Cd34Ef/secrets.json";
    expect(JSON.parse(writes.get(file)!)).toEqual(SECRET_VALUES);
    expect(commands).toContain(`chmod 600 '${file}'`);
    const deploy = commands.findIndex((command) => / deploy /.test(command));
    expect(commands[deploy]).toContain(`--secrets-file ${file}`);
    expect(commands.indexOf(`rm -rf '/tmp/morph-site-secrets.Ab12Cd34Ef'`)).toBeGreaterThan(deploy);
  });

  it("refuses, writing no value, when no private directory can be made", async () => {
    const { deployer, writes, session } = harness({});
    const exec = session.exec.getMockImplementation()!;
    session.exec.mockImplementation(async (command: string) =>
      command === SITE_SECRETS_DIR_COMMAND
        ? { success: false, exitCode: 1, stdout: "", stderr: "mktemp: failed" }
        : exec(command),
    );
    expect(await deployer.deploy(deployRequest())).toMatchObject({
      success: false,
      message: expect.stringContaining("SITE_SECRETS_FILE_UNAVAILABLE"),
    });
    for (const content of writes.values()) {
      for (const value of Object.values(SECRET_VALUES)) expect(content).not.toContain(value);
    }
  });
});
