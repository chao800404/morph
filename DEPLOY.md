# Deploying Morph

Morph deploys to Cloudflare Workers with Wrangler. The repository does not currently contain an active GitHub Actions deployment workflow, so deployment is a deliberate manual operation.

## Prerequisites

- Access to the Cloudflare account that owns the configured Worker resources
- `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` for the deploy, plus the separate
  inventory credential (`MORPH_INVENTORY_API_TOKEN`); see
  [Credentials, one per purpose](#credentials-one-per-purpose). A `wrangler login` session
  alone is refused: without `CLOUDFLARE_ACCOUNT_ID` Wrangler picks an account itself.
- A deploy target file (see [The deploy target](#the-deploy-target))
- Permission to edit Workers, D1, R2, Queues, Durable Objects, Containers, and secrets
- A running Docker daemon. `wrangler.jsonc` declares a container
  (`class_name: Sandbox`, `image: ./Dockerfile.sandbox`) and `wrangler deploy`
  builds and pushes that image as part of the deployment. Without Docker the
  deployment fails at the image build, not at the Worker.
- A reviewed database migration when one is pending

The existing `wrangler.jsonc` is environment-specific and already identifies the production D1, KV, and R2 resources. Do not replace those identifiers during a normal deployment.

## 1. Validate the application

```bash
pnpm install --frozen-lockfile
pnpm exec tsc --noEmit
pnpm test
pnpm build
```

Resolve target-related failures before deploying. A successful build does not apply database migrations.

## 2. Configure production secrets

Store secrets through Wrangler rather than in `wrangler.jsonc`:

```bash
pnpm wrangler secret put BETTER_AUTH_SECRET
pnpm wrangler secret put MORPH_SECRETS_KEY_V1   # openssl rand -base64 32
```

**Secrets vault key.** Dashboard → Settings → 私密金鑰 stores API keys encrypted
with AES-256-GCM under a key derived (HKDF-SHA256) from `MORPH_SECRETS_KEY_V<n>`.
Use a dedicated random value; never reuse `BETTER_AUTH_SECRET`. Without it every
vault write is refused (no fallback key); clearing still works. New values are
sealed with the highest configured version and each stored value records its
own, so rotation is: add `MORPH_SECRETS_KEY_V2` (new writes use it, old values
keep opening with `V1`) and remove `V1` only once no stored value uses it. There
is no re-wrap job yet, so keep `V1` until every value has been replaced. Losing a key version loses every value
sealed with it. Live Preview and Build Preview never receive vault values.

Configure the selected email provider separately; see
[Transactional email providers](#transactional-email-providers). The commands in
that section are operator instructions, not actions performed by the adapter.

`PUBLIC_URL` is a non-secret canonical CMS URL. Set it to the CMS hostname (for example
`https://shop.example.com`); the `workers.dev` value in the repository is a placeholder, and
the deploy refuses it because `workers_dev` is off. If more than one CMS/staging hostname must
stay on the Morph router, set `MORPH_PLATFORM_HOSTNAMES` to a comma-separated list.
`MORPH_CMS_HOSTNAME` is a shortcut for one CMS hostname and accepts either a hostname or a
full origin. `CLOUDFLARE_ZONE_ID` names the zone these hostnames are in:

```jsonc
"workers_dev": false,
"preview_urls": false,
// no "route" or "routes" key, not even []
"vars": {
  "PUBLIC_URL": "https://shop.example.com",
  "MORPH_CMS_HOSTNAME": "shop.example.com",
  "CLOUDFLARE_ZONE_ID": "<zone id>",
  "CLOUDFLARE_WORKER_SERVICE": "<the Worker name>"
}
```

**Do not put the CMS hostname in `routes`.** A `wrangler deploy` whose config lists Custom
Domains replaces the Worker's Custom Domains with that list, so every storefront domain
connected from Settings, and its DNS record, is removed by the next deploy. The CMS hostname
is bound once by `pnpm run platform:ensure`; storefront hostnames are connected from
Dashboard → Settings → Domains, stored as storefront domains and routed by the same Worker.
Do not register the CMS hostname in that storefront domain list (Settings refuses it). See
[Core deploy and hostname bindings](#core-deploy-and-hostname-bindings).

**Storefront render-context secret.** Core signs each storefront page render's
content reads with `THEME_PREVIEW_SECRET`, falling back to `BETTER_AUTH_SECRET`,
then `AUTH_SECRET`. If none of them is set (or each is blank), every storefront
page that the Theme Worker renders answers
`503 RENDER_CONTEXT_UNCONFIGURED`, uncached. Core's own storefront answers
still work: `/_morph/content`, the Store API, media, static pages and client
assets. Set at least one of these secrets before connecting a storefront
domain.

**Theme Worker flags.** Production Theme Workers are deployed with
`global_fetch_strictly_public`, so their content reads on the storefront's own
hostname reach Core instead of the zone origin. A Theme whose `wrangler.jsonc`
sets `global_fetch_private_origin` is refused at publish and at rollback.

Each release records the deployment policy its Theme Worker was uploaded
under (`deployedThemeWorkerPolicyVersion` in its metadata). A publish skips the
upload only when that matches the current policy, so the first publish after
this Core is deployed uploads every storefront's Worker once.

**Core downgrade.** A Core deployed from before this policy existed does not
know the flag. It can re-activate or redeploy a release that is already
recorded under the policy, uploading the Worker without
`global_fetch_strictly_public` while the record stays. After the current Core
is restored, a publish of the same build would then skip the upload and leave
the storefront's content reads failing. So after any Core downgrade past this
change, once the current Core is back, force a redeploy of every Theme Worker
the old Core deployed:

- remove `deployedThemeWorkerPolicyVersion` from the active release's
  metadata, so that the next publish uploads; or
- activate a release from release history through the current Core (every
  activation uploads, with the flag), then activate the intended release
  again the same way.

**Edge cache for `/_morph/content`.** Content answers carry
`CDN-Cache-Control: no-store` and `Cloudflare-CDN-Cache-Control: no-store`. A
zone Cache Rule with an Edge TTL override ignores both, and neither evicts an
entry that is already cached. Before connecting a storefront domain on a zone,
check that no Cache Rule (or cache-everything Page Rule) matches
`/_morph/content` on that hostname. If one did, remove it or exclude the path,
then purge `/_morph/content*` for the hostname.

### Transactional email providers

The existing `cmsConfig.server: createServerOnlyFn(...)` callback returns
`{ database?, email?: EmailAdapter, ... }`. `CMSUserConfig` has no root email
setting. Construct the adapter in that callback with all sender identity, support
mailbox and credentials in its options. Core `getConfig.server` consumes that
instance directly and derives the internal support mailbox from its optional
`readonly supportAddress?: string` for existing templates; built-in helpers retain
this option as adapter metadata. There is no separate authored support setting.
The client view never invokes the server callback. Server environment overrides
in the repo default are `EMAIL_FROM_ADDRESS`, `EMAIL_FROM_NAME` and
`EMAIL_SUPPORT_ADDRESS`. An explicitly
empty display name sends the mailbox without a name. Support configuration changes
the password-reset support link, not the message's Reply-To header; per-message
`from` and `replyTo` remain supported.

Import built-in `resendAdapter` / `cloudflareAdapter` helpers from
`@/lib/email/adapters` and email types from `@/lib/email/types`. Construct the
adapter and read credentials inside the existing
`server: createServerOnlyFn(...)` callback;
never instantiate a credential-bearing client/adapter or read secrets at module
scope or in client code. The [direct adapter example](README.md#transactional-email)
shows the server block containing both database and email settings.
Replace the adapter call and credentials inside that server callback to change
providers.

The old `EMAIL_PROVIDER` convenience option has been replaced by server adapter
configuration and is no longer used; setting it cannot switch providers. Set
`server().email` to a built-in helper result or any custom `EmailAdapter`.
Adding a provider requires no provider-name registration or change to `getConfig`.

**Owner action required before sending:** the existing defaults are preserved for
compatibility: `medusa@mail.cmsapp.org`, `medusa`, and `support@morph.com`. The
sender domain has expired and no replacement has been selected. Set owner-approved
addresses and verify the sending domain before enabling either provider. There is
an explicit `it.todo` for rejecting `cmsapp.org` and its subdomains as the configured
production sender; this is NOT a passing production-readiness check.

If `server().email` is omitted, mail remains unconfigured; core does not
invent a default provider. The repository's default server callback supplies Cloudflare Email Sending.

#### Cloudflare Email Sending (default)

The default server callback configures Cloudflare Email Sending alongside the
database. Environment variables:

- `CLOUDFLARE_EMAIL_ACCOUNT_ID` and `CLOUDFLARE_EMAIL_API_TOKEN`: the account and
  a dedicated token. The token needs the **Email Sending: Edit** permission.
- `EMAIL_FROM_ADDRESS`, `EMAIL_FROM_NAME` and `EMAIL_SUPPORT_ADDRESS`: sender and
  support identity (see the owner action above).

Examples are in `.dev.vars.example` (local Worker) and `.env.example`. Leave the
credentials unset for local/E2E/CI runs: sends then fail visibly with a
"not configured" result and make no network call.

This adapter uses the [Email Sending REST API](https://developers.cloudflare.com/email-service/api/send-emails/rest-api/),
not an Email Routing-only setup. It uses a dedicated account ID and token, so
email credentials are not coupled to the Theme deployment credentials. No Worker
binding, Wrangler configuration change, type regeneration or extra package is
required.

```ts
server: createServerOnlyFn(() => ({
  database: { connectionString: process.env.DATABASE_URL },
  email: cloudflareAdapter({
    defaultFromAddress:
      process.env.EMAIL_FROM_ADDRESS ?? "medusa@mail.cmsapp.org",
    defaultFromName: process.env.EMAIL_FROM_NAME ?? "medusa",
    supportAddress: process.env.EMAIL_SUPPORT_ADDRESS ?? "support@morph.com",
    accountId: process.env.CLOUDFLARE_EMAIL_ACCOUNT_ID ?? "",
    apiToken: process.env.CLOUDFLARE_EMAIL_API_TOKEN ?? "",
  }),
})),
```

#### Resend (alternative)

To use Resend, replace only the adapter call (and its import from
`@/lib/email/adapters`) in the same server callback:

```ts
server: createServerOnlyFn(() => ({
  database: { connectionString: process.env.DATABASE_URL },
  email: resendAdapter({
    defaultFromAddress:
      process.env.EMAIL_FROM_ADDRESS ?? "medusa@mail.cmsapp.org",
    defaultFromName: process.env.EMAIL_FROM_NAME ?? "medusa",
    supportAddress: process.env.EMAIL_SUPPORT_ADDRESS ?? "support@morph.com",
    apiKey: process.env.RESEND_API_KEY ?? "",
  }),
})),
```

Configure `RESEND_API_KEY`. In the Resend account, verify the owner-selected sending domain
and install the DNS records Resend supplies. Use a sending-only credential scoped
to the intended domain. Setting `RESEND_API_KEY` alone does not switch providers.

The following official-documentation review was recorded on 2026-10-18; this
documentation update does not revalidate the remote service:

- [Email Sending is beta](https://developers.cloudflare.com/email-service/).
  Sending to arbitrary customers requires Workers Paid and Email Sending access.
  Existing Email Routing access alone is not sufficient for that use case.
- [Onboard a sending domain](https://developers.cloudflare.com/email-service/get-started/send-emails/)
  using Cloudflare DNS. Without an onboarded sending domain, sends are restricted
  to verified destination addresses. After onboarding, arbitrary recipients are
  supported; account-specific quotas still apply.
- The [Workers binding](https://developers.cloudflare.com/email-service/api/send-emails/workers-api/)
  also supports Email Sending now. It is not inherently a verified-recipient-only
  API, but binding restrictions and account/domain setup still matter. REST was
  chosen here to avoid an optional-binding compatibility path in local/E2E/CI.
- [Limits](https://developers.cloudflare.com/email-service/platform/limits/):
  at most 50 recipients per message (to, cc and bcc combined). Rechecked on
  2026-11-22: the documented total message size is now 25 MiB including
  attachments (it was 5 MiB in October). The adapter deliberately keeps a
  stricter 5 MiB cap on its JSON request, since transactional mail is small and
  base64 inflates attachments; this does not replace Cloudflare's own size
  check. Daily quotas are account-specific.
- [Suppressions](https://developers.cloudflare.com/email-service/concepts/suppressions/):
  with **Drop suppressed recipients** off (the default), the REST API rejects
  the request with 400; with it on, suppressed recipients are listed in
  `suppressed_recipients`. The adapter reports both cases as a failed send.

Operator steps, each requiring separate approval for remote changes:

1. Confirm the target account has Email Sending access and the required plan.
2. Choose the domain; in Compute → Email Service → Email Sending, onboard it.
   Review the actual generated [sending DNS records](https://developers.cloudflare.com/email-service/configuration/domains/):
   bounce MX/SPF on `cf-bounce`, sending DKIM and DMARC. Do not blindly replace
   existing SPF, MX or DMARC records or enable inbound Email Routing just to send.
3. Create an API token with **Email Sending: Edit** for the intended account.
   Supply `CLOUDFLARE_EMAIL_ACCOUNT_ID` and store
   `CLOUDFLARE_EMAIL_API_TOKEN` in the Worker's secret store. Do not reuse a broad
   deployment token, put secrets in `wrangler.jsonc`, or expose them as `VITE_*`.
4. Cloudflare is already the default adapter in the server callback. Configure
   the three sender/support settings above.
   A support mailbox also needs its own receiving-mail or forwarding setup;
   outbound domain verification does not create an inbox.
5. Only after authorization, validate one real delivery and sender authentication.
   This implementation has mock-only evidence: no DNS/account change, secret
   upload, deployment or real email has been performed.

#### Custom email adapters

Set `email` in the existing server callback to any object satisfying
`EmailAdapter`. Its required method is
`send(params: SendEmailParams): Promise<SendEmailResult>`; `readonly id?: string`,
`readonly supportAddress?: string` and
`sendBatch?(params: SendEmailParams[]): Promise<SendEmailResult[]>` are optional.
`getConfig.server` reads the support mailbox from this same adapter for existing
templates; it does not set a default Reply-To header.
Use a stable `id` to identify the adapter in commerce notification attempts. When
`sendBatch` is absent, the existing mail helper calls `send` for each message using
the same adapter; this is not a fallback to another provider.

For a concrete custom object, use this server block in the README example,
preserving any other server settings (import `cloudflareAdapter` from
`@/lib/email/adapters` and `EmailAdapter` from `@/lib/email/types`). The `email`
value is an ordinary `EmailAdapter` object; the transport here reuses the built-in
Cloudflare implementation:

```ts
server: createServerOnlyFn(() => {
  const transport = cloudflareAdapter({
    defaultFromAddress:
      process.env.EMAIL_FROM_ADDRESS ?? "medusa@mail.cmsapp.org",
    defaultFromName: process.env.EMAIL_FROM_NAME ?? "medusa",
    supportAddress: process.env.EMAIL_SUPPORT_ADDRESS ?? "support@morph.com",
    accountId: process.env.CLOUDFLARE_EMAIL_ACCOUNT_ID ?? "",
    apiToken: process.env.CLOUDFLARE_EMAIL_API_TOKEN ?? "",
  });
  const email: EmailAdapter = {
    id: "custom-cloudflare",
    supportAddress: transport.supportAddress,
    async send(params) {
      return transport.send(params);
    },
  };
  return {
    database: { connectionString: process.env.DATABASE_URL },
    email,
  };
}),
```

For another service, replace the transport with your own server-only integration
and map its response to `{ success: true, messageId? }` or
`{ success: false, error }`. Handle `to` as a mailbox or array, the default sender,
per-message `from` / `replyTo`, `subject`, `html`, optional `text` and attachments;
reject unsupported inputs explicitly. Keep credentials and provider clients inside
the server boundary and return safe errors without message bodies, OTPs, addresses
or tokens. Do not report success for an unconfigured transport or silently retry
an unknown delivery outcome. Return this object as `server().email` with
any support mailbox on the adapter itself.
No central provider union, registry or `getConfig` switch is needed.

#### Failure and delivery semantics

The server callback determines the adapter; available credentials do not select a
provider. Missing Cloudflare settings or provider rejection returns a visible
failed result; it never switches to Resend. With Resend chosen explicitly and
no key, the existing not-configured warning and `success:false`
behavior remain. Custom adapters must provide their own explicit failure handling.

The REST adapter treats HTTP errors, invalid responses, permanent bounces,
suppressed recipients and incomplete recipient acceptance as failures. Delivered
or queued recipients count as accepted, not proof of inbox delivery. An optional
`message_id` is retained when supplied; none is invented. Attachments use base64
content, and REST uses `address` / `reply_to`, distinct from the binding's field
names. A 15-second request deadline and refused redirects bound transport behavior.

New Cloudflare diagnostics contain fixed reason codes only, never arbitrary
provider error text, addresses, message bodies, OTPs or tokens. There is no
automatic retry or fallback: a timeout/transport error can have an unknown send
outcome, and a multi-recipient failure may already have delivered to some
recipients. Existing notification idempotency and caller failure handling are
unchanged. Resend's existing error handling is not redesigned by this change.

## 3. Apply database migrations

The test is whether `drizzle/` has files this environment has not applied — not
whether the schema changed. Migrations here also carry data repairs, which touch
no schema at all: `0054_normalize_sales_channel_timestamps.sql` rewrites
`sales_channels` timestamps that an earlier migration wrote in SQLite's own
format, and reading "no schema change, skip it" would leave them wrong forever.
Review the pending SQL under `drizzle/`, then apply it:

```bash
pnpm db:migrate:prod
```

This command changes the remote D1 database. Skip it only when `drizzle/` holds
nothing the remote has not already applied. The deploy below checks exactly that
and stops if it is not so; to ask beforehand, run
`node scripts/check-pending-migrations.mjs --remote`, which only reads.

## 4. Deploy

```bash
pnpm run deploy
```

`pnpm run deploy`, not `pnpm deploy`: the latter is pnpm's own command for
copying a workspace package, and never runs this script. It takes no Wrangler
arguments: `--route`, `--domain`, `--config`, `--env` and every other argument
except `--target` are refused, never passed on. The guard, the inventory and
the credentials are described in
[Core deploy and hostname bindings](#core-deploy-and-hostname-bindings); in
order, the command:

1. checks the pinned tools, the environment, the deploy target and
   `wrangler.jsonc` (no route keys, both exposure flags `false`, exact
   identities);
2. removes `dist/` and `.wrangler/deploy/`, so nothing from an earlier build is
   checked or deployed;
3. runs the migration check below, against the target's database id, then
   checks that every `.astro` parser Worker the top level of `wrangler.jsonc`
   binds is in the account (see
   [The .astro parser Workers](#the-astro-parser-workers)); none is bound in
   production;
4. reads the binding inventory and stops unless it is clean;
5. builds, then checks `.wrangler/deploy/config.json` and the artifact it
   points at (`dist/server/wrangler.json`), and refuses a stray `wrangler.json`
   or `wrangler.toml` at the checkout root;
6. copies into a private directory (mode 0700) every path the built config
   references: `dist/`, the D1 migrations directory, and each container's
   Dockerfile with every file its `COPY` lines take from the build context
   (a wildcard or remote source, or any path outside the checkout, is
   refused). The copy's config is the checked artifact with only the container
   `image` and `image_build_context` paths moved into the copy. It then runs the
   pinned Wrangler's own config reader (`unstable_readConfig`) on the copy,
   applies the same policy to what it returns, refuses any path that reader
   resolves outside the copy, and hashes the copy;
7. runs the pinned Wrangler with a fixed argv whose `--config` names that copy,
   from inside it, so no redirect is followed and nothing in the checkout is
   read; the copy must hash the same right before it starts;
8. reads the inventory again and compares it with step 4 — also when Wrangler
   failed, because an upload can commit before a later step fails — and
   removes the copy.

The migration check reads the remote database against `drizzle/`, reading
`d1_migrations` and changing nothing, and stops when (the same rules as
`node scripts/check-pending-migrations.mjs --remote`, but read through the D1
API by the target's database id with the inventory credential, so no `.env`
or other Wrangler config can point it at another database):

- a migration file has not been applied — apply it (step 3), then deploy;
- the database has applied a migration this checkout does not have — the code
  is older than the schema, from a stale branch or someone else's deploy;
- two migration files share a number, so their order is an accident of their
  names.

It then builds the application and runs `wrangler deploy`. That single step
does more than upload a Worker, and each part can fail on its own:

- **The container image.** `wrangler deploy` builds `Dockerfile.sandbox` and
  pushes it, because `containers` is configured. This needs Docker running
  locally and is usually the slowest part of a first deployment.
  `pnpm run deploy` always builds it: Wrangler's `--containers-rollout none`
  is not offered, because the deploy argv is fixed.
- **The container rollout is gradual.** New instances replace old ones in steps,
  so immediately after a deploy some previews may still be served by the
  previous image. `wrangler containers instances <ID>` shows the state.
- **Durable Object migrations** in `wrangler.jsonc` under `migrations` run with
  the deployment. The `Sandbox` class is a Durable Object as well as a
  container; a rename or delete there is not reversible by redeploying.
- **The queue consumer** is bound in the same config as the producer
  (`morph-theme-builds`). A deployment that registers the producer but not the
  consumer accepts builds and never runs them, which looks like a hung build
  rather than a misconfiguration.
- **The packages queue** (`morph-theme-packages`, binding
  `THEME_PACKAGES_QUEUE`) must exist before the deploy that adds it:
  `wrangler queues create morph-theme-packages`. Where Themes may build with
  packages of their own, a saved change of them starts one build container
  about 20 seconds after the last edit. A publish that finds it still
  installing installs the packages itself, and that container stops within
  about 10 seconds; one already storing them is waited for. Its own queue,
  because one that is busy starts no second consumer, and a publish would wait
  for the install. Without the binding nothing is installed ahead, and a
  publish installs as it did before.

## The page check before a release goes live

A publish that uploads a Theme Worker opens the site's home page and its other
fixed pages (up to 8) in the new version first. A page that answers 5xx there
and not in the live version refuses the publish, and the author may choose
"Publish anyway". The check needs no setting:

- A live site's new version is tried at 0% beside the live one
  (`Cloudflare-Workers-Version-Overrides`), so no visitor is served by it. A
  site's first release is checked right after it goes live, and the site goes
  back to unpublished when it fails.
- Nothing but a 5xx stops a publish: a page that times out, a version that has
  not arrived where Core runs, or a check past 20 seconds lets it through, with
  a warning in Core's log.
- Not checked: pages with parameters, pages behind a sign-in, pages served
  from sealed static HTML, a rollback, and a content-only publish that uploads
  nothing. A Theme Worker's own D1 and R2 are the site's real ones, so a page
  that writes when it is opened writes during the check as well.

`pageCheckMs` in the `storefront.theme.publish.timings` line is the time it
added.

## The .astro parser Workers

Design mode reads an Astro Theme's `.astro` source through a separate parser
Worker (`packages/astro-parser-worker`), one Worker per `@astrojs/compiler-rs`
version, because a Theme is read with exactly the compiler its Astro toolchain
compiles with. Each Worker has its own Wrangler config, and Core binds each
under its own name:

| compiler-rs | Astro toolchain | Worker | Core binding | Config |
| ----------- | --------------- | ------ | ------------ | ------ |
| 0.5.1 | `astro-7.4` | `morph-astro-parser-0-5-1` | `ASTRO_PARSER_0_5_1` | `packages/astro-parser-worker/wrangler.compiler-0.5.1.jsonc` |
| 0.6.0 | `astro-7.5` | `morph-astro-parser-0-6-0` | `ASTRO_PARSER_0_6_0` | `packages/astro-parser-worker/wrangler.compiler-0.6.0.jsonc` |

The table follows the toolchain registry
(`src/lib/storefront/theme-framework/theme-toolchains.generated.ts`); tests
hold the configs, the parser package's dependencies and Core's bindings to it.
A Theme whose toolchain has no parser, or whose parser this deployment does
not bind, gets no Design for its `.astro` pages (Code mode still works); there
is no fallback to another version.

Production does not bind them: Astro Themes are staging-only
(`MORPH_ASTRO_THEMES`), and the top level of `wrangler.jsonc` binds no parser.
A deployment that turns Astro on (a staging target, see
[The deploy target](#the-deploy-target)) must bind every row of the table at
its top level; the deploy guard refuses a config with `MORPH_ASTRO_THEMES` set
to `"1"` that does not, and refuses the unversioned `ASTRO_PARSER` binding of
the earlier single-parser setup.

Deploy the parser Workers first, then Core. A service binding to a Worker that
does not exist uploads without complaint and fails every parse, so
`pnpm run deploy` reads each bound parser Worker's settings
(`GET /accounts/{account}/workers/scripts/{name}/script-settings`, with the
inventory credential) before it builds, and refuses when one is missing or
cannot be read. From the repository root, for each version:

```bash
cd packages/astro-parser-worker
npx wrangler deploy -c wrangler.compiler-0.5.1.jsonc
npx wrangler deploy -c wrangler.compiler-0.6.0.jsonc
```

Each Worker is reachable only through Core's binding: `workers_dev` and
`preview_urls` are `false`, and it has no routes and no bindings of its own.
A deployment that renames them (a staging prefix) renames both the Worker
(`--name`) and the `service` of the matching Core binding; the binding names
stay as above. A new Astro toolchain with another compiler-rs adds a row: a
config and entry for the version in the parser package, its Core binding, and
a deploy of that Worker before the Core that binds it. A retired version's
Worker can be deleted once no deployed Core binds it.

## Core deploy and hostname bindings

A Core deploy binds no hostname. Hostnames reach the Worker two ways, each with
one owner, and `wrangler deploy` is neither:

| Hostnames | Bound by | Recorded in |
| --------- | -------- | ----------- |
| Storefront domains | Dashboard → Settings → Domains (the storefront domain provider) | D1 `storefront_domains` |
| CMS / platform hostnames (`PUBLIC_URL`, `MORPH_CMS_HOSTNAME`, `MORPH_PLATFORM_HOSTNAMES`) | `pnpm run platform:ensure` | the Worker vars |
| The preview namespace's wildcard Route (`*.<THEME_PREVIEW_HOSTNAME>/*`, when it is a public name) | `pnpm run platform:ensure` | the Worker vars |
| The preview namespace's wildcard DNS record (`*.<THEME_PREVIEW_HOSTNAME>`, proxied `AAAA 100::`) | `pnpm run platform:ensure` (create-only) | the Worker vars |

The runtime reads the same vars to reserve those hostnames: Settings refuses a
platform hostname and every preview host as a storefront domain.

### The preview namespace

Preview hosts are exactly one label directly under `THEME_PREVIEW_HOSTNAME`:
`pv-<32 hex>` (Live Preview), `bp-<40 hex>` (Build Preview) and the Sandbox
SDK's `5173-<32 hex>-<token>` host (and `preview.localhost` only when
`THEME_PREVIEW_HOSTNAME` is explicitly configured as `preview.localhost` for
local work). The namespace itself and every other host under it are ordinary
storefront or platform hosts, so the namespace can be the client's own zone apex
(`THEME_PREVIEW_HOSTNAME=showtrue.com.tw`, CMS on `admin-stg.showtrue.com.tw`,
previews on `pv-….showtrue.com.tw`, storefront on `stg.showtrue.com.tw`).
Settings refuses any `pv-…` or `bp-…` label under the namespace: the Worker
answers those labels itself. A platform Custom Domain inside the namespace is
allowed (only a namespace equal to a platform hostname itself is refused): the
CMS shares a site with previews on a distinct origin and is defended by
`__Host-` session and reset cookies, the admin Fetch Metadata `same-origin`
gate, `/api/auth` unsafe-method origin enforcement, `Clear-Site-Data` stripping
on Theme responses, and MIME-based sandboxing of HTML/SVG artifacts.

**The wildcard Route captures proxied hosts.** `*.<namespace>/*` runs this
Worker for every proxied hostname under the namespace that no Custom Domain
claims. `platform:ensure` therefore reads every DNS record in the zone
(paginated, unfiltered) and refuses the Route, writing nothing, while any
effectively proxied record under it (other than `*.<namespace>` itself) is not
a Custom Domain bound to this Worker, or when an ancestor proxied wildcard covers
the namespace. Direct DNS-only A/AAAA/MX/TXT records (`www` pointing to a
DNS-only in-zone apex, the apex itself, mail) are fine, whereas a DNS-only CNAME
that resolves to an in-zone proxied record, or whose in-zone target has no
record, is refused fail-closed.

**Excluding a proxied host with a no-Worker Route.** A host that must stay
proxied for something other than this Worker (a `www` whose only job is a
Redirect Rule) is excluded with a Workers Route for exactly `<host>/*` and
**no Worker**: the most specific pattern wins, and a Route with no Worker
negates the less specific wildcard
([Routes](https://developers.cloudflare.com/workers/configuration/routing/routes/)).
The capture check accepts only that exact form: a Route for part of the host's
paths, one that runs another Worker, or one for a wildcard DNS name does not
exclude it. Removing the exclusion Route makes the host drift again on the next
read.

**DNS-only CNAME chains: the conservative rule.** Cloudflare proxies a request
if any hostname on a CNAME chain is proxied, across zones of the same account
([proxy status](https://developers.cloudflare.com/dns/proxy-status/#mix-proxied-and-unproxied)),
and which zone answers a name (a delegated subdomain, a pending child zone)
is not something this check resolves. So a DNS-only CNAME chain under the
namespace is judged hop by hop, for a deployment that holds one merchant's
zones in one account:

- **A hop in the platform zone** is followed through the zone's records, as
  above, unless an NS record exists at or above the hop's name and below the
  zone apex (a zone cut, such as a delegated child zone set up with Subdomain
  Setup). Such a hop counts as captured: the delegated zone answers it, and a
  parent record at that name is shadowed.
- **A hop in any other zone of the account** (the name equal to or under the
  zone's name, whatever the zone's status, active or pending) counts as
  captured. That zone's records are not read. Either proxy the record
  deliberately (connect it as a storefront domain), or point it at something
  outside the account's zones.
- **A hop in no zone of the account** is safe external, and the chain ends
  there. DNS outside the account answers it, or Cloudflare refuses it with
  1014 for another account, so this zone's Route never runs for it. The
  staging zone's `_domainconnect` → GoDaddy is one.
- A missing in-zone target, a cycle, and a chain longer than 16 hops count as
  captured. A chain of exactly 16 hops is read to its end.

Deciding a hop outside the platform zone needs the account's zone list
(`GET /zones?account.id=`, every status), and therefore the inventory token's
all-zones scope below **and** `MORPH_INVENTORY_TOKEN_ALL_ZONES=1`.

- Without the flag, a chain that leaves the zone is not decided at all: the
  check is unavailable, even for `_domainconnect`.
- With the flag, the check is still unavailable, never clear, when the zone
  list cannot be read (on any page), does not show the platform zone, carries
  an entry of another account, or fails the paged-list rules below.
- **A zone the list does not show, which holds one of the account's Custom
  Domains,** is known by the `zone_name` those Custom Domains carry. It makes
  the check unavailable only when a chain could enter it: when the hop at
  which any DNS-only CNAME chain under the preview Route leaves the platform
  zone is that zone's name or under it (and in no zone the list does show).
  A hop that is not under its name cannot be in it, so the chain is decided
  as above. The check is unavailable for every target when the Custom Domains
  of that zone do not all state one name that their own hostnames are under.
  This is what lets a staging token stay out of a production zone of the same
  account: staging's `_domainconnect` → GoDaddy is decided, while a CNAME into
  the production zone is not, and stops the command.

**Paged lists: one page only.** The zone's DNS records and the account's
zones are paginated lists. The inventory asks for the largest page each
endpoint documents: 5,000,000 for DNS records and 50 for zones. It accepts
only an answer that fits in that one page, which is a single, atomic answer.
Offset pagination is not a snapshot: between two page requests, a record
deleted on a page already read and another added later can hide a record
(such as an NS delegation) while every id stays unique and the total still
matches. So the inventory supports **up to 5,000,000 DNS records in the
platform zone and up to 50 zones in the account**. A list that comes back
split over pages is unavailable, and page 2 is never requested. Reduce the
records or zones, or contact Morph.

The inventory (`deploy:verify`, `platform:ensure`, and the checks before and
after a deploy) is also **unavailable** when a list:

- has no `result_info`, or its `result_info.total_count` is missing or is not
  a non-negative integer;
- carries a number of entries other than exactly `total_count`;
- states a `total_pages` that is negative or not an integer, or that is `0`
  while entries are present;
- repeats an id (a DNS record id or a zone id), whatever else changed with it.

Each of these means the list could not be shown complete. Running the command
again settles a transient answer. If it keeps failing, the reason names the
list and what was wrong with it.

**What an unavailable read leaves behind** depends on when it happens:

- **Preflight:** nothing is written when the read fails before any write.
  This covers `deploy:verify` (read-only), the first inventory read of
  `platform:ensure`, and the pre-deploy inventory of a deploy, which stops the
  deploy before the build and before Wrangler runs.
- **Later in `platform:ensure`:** each write (the Custom Domain attach, the
  preview Route create, the wildcard DNS record create) is planned again from
  a fresh read immediately before it and checked by a read just after it, and
  the run ends with a strict verification. If any of these reads fails, the
  run stops there.
  - Writes that an earlier after-read confirmed stay in place.
  - The outcome of the write a failed after-read was checking is
    **unverified**: the request was sent, and it may or may not have taken
    effect.
  - A failed final verification leaves the whole run unverified and is
    reported as unavailable.
  - Running `platform:ensure` again reads what is actually present and
    resumes from there.
- **In a deploy, once Wrangler has been started:** the post-deploy inventory
  runs whatever Wrangler did. That includes a Wrangler run that exited
  non-zero, even one that failed before uploading anything, because an upload
  can commit before a later step fails. If this check is unavailable, the
  deployment's outcome is **unverified**: the new Worker version may or may
  not be live, and the bindings were not confirmed. The run reports the
  verification as unavailable, together with any Wrangler failure, and rolls
  nothing back. Run `deploy:verify` to settle what is deployed and bound.

**`MORPH_INVENTORY_TOKEN_ALL_ZONES`** is set in the deploy shell, to `1` or
left unset (empty counts as unset; any other value is refused). Setting it
asserts that `MORPH_INVENTORY_API_TOKEN` has Zone → Zone → Read on **all zones
of the account**. The zone list cannot prove this itself: a token granted
single zones lists only those, and a CNAME into a zone it cannot see would look
like one in no zone of the account. Grant the scope first, then set the flag.
The one zone a token may lack with the flag set is a zone that holds a Custom
Domain of the account: the inventory sees that zone for itself and handles it
as described above. Every other zone of the account is covered by the
assertion alone, so a zone without a Custom Domain must never be left out. The exception holds only while that zone keeps a Custom
Domain: if its last Custom Domain is removed, the inventory no longer knows
the zone, and the flag is then false until the token is granted that zone.

**Staging needs it.** Its `_domainconnect` CNAME leaves the zone. Before the
next `platform:ensure` or `deploy:verify` (and before every deploy, whose
inventory runs the same check), the staging deploy configuration must grant
that scope and set `MORPH_INVENTORY_TOKEN_ALL_ZONES=1`. Until then those
commands stop as unavailable.

The inventory repeats the check on every `deploy:verify` and before and after
every deploy: a new proxied or effectively proxied record under the wildcard
is drift (`wildcard-captures-proxied-record`). Point it directly to a
DNS-only non-CNAME target, connect it as a storefront domain, or remove it.

**Wildcard DNS, create-only.** After the Route, `platform:ensure` ensures
`*.<namespace>` exists as a proxied `AAAA 100::`. A record already at exactly
that name is never changed: accepted only when it is already a proxied
`AAAA 100::` placeholder, and refused (nothing written in that run) when
unproxied or carrying any other type or content. No DNS record is ever updated
or deleted; the bootstrap client has no such call. It re-reads after the
create, and any 4xx answer is a failure. Explicit records win over a wildcard
in DNS, so `www` and the apex are never affected. The inventory reports a
missing record as `preview-dns-missing` (tolerated by `deploy:bootstrap` only,
like a missing Route), an unproxied one as `preview-dns-not-proxied`, and a
change during a deploy as `preview-dns-changed`. TLS (Universal SSL covers
`*.<zone>` for a namespace at the zone apex; a deeper namespace needs its own
certificate) and HTTP still need a manual check after `platform:ensure`.

**Residual (accepted for one deployment per client).** The preview hosts, the
CMS and the client's own storefront share a site on distinct origins. Draft
Theme code running in a preview can set `Domain=<zone>` cookies that the live
storefront and CMS then receive in the same staff browser. CMS session and
reset cookies are `__Host-` cookies on the admin host, so a sibling origin
cannot overwrite or read them, and Morph strips `Clear-Site-Data` on Theme
responses and tolerates sibling-set garbage cookies. However, **cookie bombing
(>128 KiB of `Domain=<zone>` cookies)** from a preview page can cause
Cloudflare's edge to reject requests to the admin or storefront host with a
4xx header-size error before the Worker runs (local availability DoS in that
staff browser only, no privilege escalation). Recovery: clear site data for
`<zone>` in the browser and sign in again.

### Why `routes` is refused

Wrangler 4.173.1 sends no request to the Custom Domain or Workers Route write
endpoints when the effective route list is empty. A non-empty Custom Domain
list is sent as a replace-state changeset, which removes every Custom Domain
the list does not name, and without a terminal it also forces the override of
an existing origin or DNS record. A wildcard-only list sends a script-level
`PUT /routes`, which deletes the Worker's other Routes. So `wrangler.jsonc` has
no `route` or `routes` key in any section, not even `[]` (an empty list is
harmless in this Wrangler, but it inherits nothing only by accident and is one
edit away from a list), and `workers_dev` and `preview_urls` are both `false`.
The guard checks `wrangler.jsonc`, every `env` section, the
`.wrangler/deploy/config.json` redirect, the built `dist/server/wrangler.json`
and Wrangler's own reading of the copy it deploys. It refuses route keys owned
or inherited, an `unsafe` key anywhere (its metadata can rewrite any binding,
the D1 database among them, after the guard's check), and a `__proto__`,
`constructor` or `prototype` key anywhere (`JSON.parse` keeps them as plain
keys, Wrangler's parser turns them into inherited config, routes included). The
D1 binding Wrangler would upload must be the database the migration check
read. In the environment it refuses `WRANGLER_CI_OVERRIDE_NAME`,
`CLOUDFLARE_ENV`, a global API key (`CLOUDFLARE_API_KEY`/`CLOUDFLARE_EMAIL`),
the deprecated aliases the pinned Wrangler still reads (`CF_API_KEY`,
`CF_EMAIL`, `CF_API_TOKEN`, `CF_ACCOUNT_ID`, `CF_API_BASE_URL`),
`WRANGLER_CF_AUTHORIZATION_TOKEN`, and any API address but the official one.

Wrangler is pinned to exactly 4.173.1 and the Vite plugin, whose output the
guard reads, to exactly 1.62.4, both in `package.json` (where each must be
declared) and installed. Upgrading either means re-reading the route handling
in its source and re-running `src/lib/core-deploy/wrangler-trigger-writes.test.ts`
first; the deploy refuses another installed version.

### The deploy target

The deploy refuses unless the account, Worker name and resource ids in
`wrangler.jsonc`, in the built artifact and in `CLOUDFLARE_ACCOUNT_ID` all equal
a target file kept outside `wrangler.jsonc`:

```json
{
  "accountId": "<32-character account id>",
  "workerName": "morph",
  "environment": "production",
  "d1Databases": { "DATABASE": "<database_id>" },
  "kvNamespaces": { "KV": "<namespace id>" },
  "r2Buckets": { "R2_BUCKET": "<bucket name>" }
}
```

Pass it as `--target <file>` or `MORPH_DEPLOY_TARGET=<file>`.

### Credentials, one per purpose

| Variable | Used by | Needs |
| -------- | ------- | ----- |
| `CLOUDFLARE_API_TOKEN` + `CLOUDFLARE_ACCOUNT_ID` | the build and `wrangler deploy` | Workers Scripts edit, Containers edit, Queues edit, account read. **No** Workers Routes or DNS edit, and no zone access: an ordinary deploy never writes a binding. |
| `MORPH_INVENTORY_API_TOKEN` | the migration check, the inventory before and after a deploy, `deploy:verify` | Account → Workers Scripts → Read (Custom Domains list); Zone → Zone → Read and Zone → Workers Routes → Read for the platform zone (some token templates offer Workers Routes only as Edit: grant the narrowest the dashboard allows); Zone → DNS → **Read** for the platform zone (the wildcard record and the capture check); Zone → Zone → Read on **All zones** of the account (Zone Resources: "Include → All zones from an account"), needed as soon as a DNS-only CNAME under the preview namespace points outside the platform zone (staging's `_domainconnect` does): the capture check lists the account's zones (`GET /zones?account.id=`, every status) and reads no other zone's records. A narrowed list cannot always be told from a complete one, so that check also needs `MORPH_INVENTORY_TOKEN_ALL_ZONES=1` (below), set only once the token has all zones; Account → D1 → **Edit**, because the D1 `/query` endpoint requires Edit even for the two `SELECT`s it sends. The token can therefore write D1; the runner only ever sends those two `SELECT`s. Never passed to Wrangler. |
| `MORPH_INVENTORY_TOKEN_ALL_ZONES` | the inventory's wildcard capture check (`deploy:verify`, `platform:ensure`, every deploy) | Not a credential: `1` asserts that `MORPH_INVENTORY_API_TOKEN` has Zone → Zone → Read on all zones of the account. Without it, a DNS-only CNAME chain under the preview namespace that leaves the platform zone makes the inventory unavailable. Any value other than `1` or empty is refused. |
| `MORPH_BOOTSTRAP_API_TOKEN` | `platform:ensure` writes | Workers Scripts edit (Custom Domain attach), Zone → Workers Routes → **Edit** (the preview wildcard Route) and Zone → DNS → **Edit** (the create-only wildcard DNS record) for the platform zone. Used only for that command; never passed to Wrangler. |
| `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID` **Worker secrets** | the runtime storefront domain provider (Settings) and the Theme Worker deployer | Workers Scripts edit, Workers Routes/DNS edit for the storefront zone. Set with `wrangler secret put`; not the deploy shell's token. |
| `BROWSER_RENDERING_API_TOKEN` **Worker secret** (optional) | the picture of the live homepage on the Online Store page, taken after each publish through Cloudflare Browser Run | Browser Run edit. Without it publishing works the same and the page shows a drawing. Browser time is billed past the plan's included hours; a page that needs WebGL is photographed a second time in an experimental lab session. |
| `CLOUDFLARE_BILLING_API_TOKEN` in Settings → Saved secrets, used by Morph (optional) | Settings → Usage & costs | Billing Read on the account, nothing else. Kept encrypted in the secrets vault, not a Worker secret; read only on the server. Asked for when an administrator opens the page, at most every 6 hours unless they refresh. Also needs the `CLOUDFLARE_ACCOUNT_ID` Worker secret. |
| `GOOGLE_CONNECTION` in Settings → Saved secrets, written by Marketing → Google (optional) | Marketing → Google, the dashboard home page's traffic card | An OAuth client of the merchant's own Google Cloud project and the permission of the administrator who pressed Connect Google. Read-only scopes for Analytics and Search Console. The client's redirect URI is `<PUBLIC_URL>/dashboard/google-callback`. Google is asked only when an administrator opens a page that shows the figures, at most once an hour unless they refresh. |

### Commands

```bash
pnpm run deploy:verify           # read-only: the binding inventory, exact identities
pnpm run deploy                  # guarded deploy; every binding must already be present
pnpm run deploy:bootstrap        # first deploy: platform bindings may still be missing
pnpm run platform:ensure         # create-only bootstrap/repair of platform bindings
```

A first deployment is `deploy:bootstrap`, then `platform:ensure`, then
`deploy:verify`. `platform:ensure` is resumable: it reads the current state,
creates only what is missing, stops at the first failed write, and finishes on
the next run. It never deletes, never moves a binding and never adopts one: a
hostname bound to another Worker, or named by a storefront domain row (even on
this Worker), is refused and nothing is written in that run. The Custom Domain
attach is a PUT, so every attach is followed by a re-read that must show exactly
one binding for the hostname, on this Worker. **Accepted residual (an API
limitation):** the Custom Domain API has no create-only or conditional attach,
so a binding someone else creates for the same hostname between the last read
and the PUT (from the Dashboard, the API, or another checkout) is replaced by
it, and the re-read then shows this Worker as the owner. The single-runner lock
covers this checkout only; platform hostnames are to be bound by this command
only, for one target from one checkout at a time. Before creating the preview
wildcard Route it reads every Custom Domain in the account and every Route in
the zone, and refuses (writing nothing) if any hostname under the wildcard is
served by anything but this Core Worker, or if another Route overlaps it (a
Route under it, a broader wildcard over it, or an exclusion Route): Cloudflare
gives a matching Route precedence over a Custom Domain. For the same reason a
platform Custom Domain is refused when a Route for another Worker (or an
exclusion Route) matches its hostname. The required Route counts as present
only under its exact canonical pattern (`*.<preview>/*`); an `https://` or
mixed-case equivalent on this Worker does not satisfy it, and the canonical
one is created. Route patterns are compared without
their `http://`/`https://` prefix and case. An attach the API refuses
outright (any 4xx, whatever its body) is a failure, even if the hostname looks
bound afterwards, and a
storefront domain row seen on the re-read is a refusal. The target's
`environment` must be `production`: Core deploys and the storefront provider
both use the production environment. A Route and its wildcard DNS record existing prove nothing about TLS or HTTP for the
preview namespace: check a preview host resolves, presents a valid certificate
and reaches the Worker, separately. The same limitation applies to the preview wildcard Route: a Custom Domain someone else binds under it between the last read and the Route create is shadowed by the new Route. `platform:ensure` re-reads the Custom Domains under the wildcard after creating it and, if a foreign one appeared, exits with drift (exit 3) and deletes nothing. A person then decides which of the two goes.

### The inventory

Before and after a deploy, the inventory reads, through the API:

- D1 `storefront_domains` for every undeleted storefront — active rows must be
  bound; pending and failed rows are reported, not compared;
- every Custom Domain in the account, unfiltered, compared by hostname, domain
  id, service, environment and zone;
- every Workers Route in the platform zone, unfiltered, compared by pattern, id
  and Worker;
- with a preview Route, every DNS record in the zone: the records at exactly
  `*.<namespace>` must exist and all be proxied, and no other proxied record
  under the namespace may lack a Custom Domain of this Worker.

There is no count rule. A finding on one read is re-read, and so is a read
with a pending row (a connect in progress); findings in both of the last two
paired reads are drift, findings that moved are a connect or disconnect in
progress and reported apart. A storefront domain inside the preview namespace
is drift (routing would serve it as a preview), and so is a platform hostname
inside it. After the deploy, a storefront row that stayed active must keep the
same Cloudflare id and binding it had before, a Custom Domain of this Worker
must be enabled (`enabled: false` stops it routing, and is drift), and every
binding this Worker had before must still be this Worker's, with the same service, environment
and zone (and script, for a Route): one that vanished with its D1 row, or was
reassigned to another Worker while its row was deleted, pending or failed, is
drift; bindings that appeared are reported. Only one deploy or
`platform:ensure` runs per checkout (`.wrangler/core-deploy.lock`). Wrangler
reads only the private copy, so a build in the checkout during a deploy
cannot change what is deployed; the copy itself must hash the same before
Wrangler starts and after it exits. `platform:ensure` refuses to write unless
the inventory is clean apart from the platform bindings it will create.

Each list is read the way its endpoint is defined. The two Workers lists
(`/accounts/{a}/workers/domains` and `/zones/{z}/workers/routes`) are
unpaginated (the pinned Wrangler's bundled Cloudflare SDK models both as
`SinglePage`): one request is the whole list, and a `result_info` that says it
is only part of a list is "verification unavailable". The DNS record list
(`/zones/{z}/dns_records`) is paginated. A paginated endpoint is
read strictly: every stated page (`total_pages`), or until `total_count` is
reached, or, without totals, until a short or empty page; an early empty page,
a page that disagrees with page 1, or any entry repeated across pages is
unavailable, never an empty list. An inventory that cannot be read
refuses the deploy before it starts. After the deploy the exit code says what
the post-check found, with the Wrangler result reported separately:

| Exit | Meaning |
| ---- | ------- |
| 0 | deployed, bindings unchanged |
| 1 | refused before deploying (guard, migration check, build, pre-check) |
| 2 | Wrangler failed; the post-check found bindings unchanged |
| 3 | post-check: drift |
| 4 | post-check: a transition still moving |
| 5 | post-check: verification unavailable |

Each run writes its reports, with the binding ids, under
`.wrangler/core-deploy/<time>/`. A drift involving a storefront domain — a
missing binding, or a binding whose id differs from its D1 row — is reconciled
through the storefront lifecycle (disconnect and reconnect it in Settings), not
by a direct API call, which would leave D1 holding an id that a later
disconnect deletes by.

## 5. Verify

No test exercises the container path. The sandbox transport, the build runner
inside a container, the queue consumer and the container preview are covered by
types, unit tests and config parity, and none of that runs a container: the
end-to-end suite runs in an environment that omits `containers` on purpose and
asserts it got the sidecar instead. So this list is not a formality.

Some of it can be checked before deploying, and cheaply. `pnpm dev` uses the
default Wrangler environment, which declares `containers`, so a local dev server
runs the same `CloudflareSandboxVitePreviewServer` against a real Docker
container — reversible, and touching no remote resource. Doing that first turns
a deployment into a confirmation rather than a first attempt.

What only a deployment reaches: Cloudflare's own container runtime rather than
local Docker, the remote D1 and R2, the queue consumer, and the Worker as it is
actually served.

**The application**

- The public URL loads without a server error
- Sign-in and session restoration work
- An authorized user can open the dashboard
- Asset listing and asset delivery through `/assets/*` work
- Any feature changed by the release behaves correctly
- `/third-party-licenses.md` answers with the licences of the browser's packages
- `wrangler tail` shows an error's stack in Morph's own source files. The stack
  read back later from Workers Logs names the built files instead; that is how
  Cloudflare stores it, not a missing source map
- The Theme Worker has no address of its own. Morph Core reaches it through
  the service binding only; the deployer writes `workers_dev: false` and
  `preview_urls: false`. In the Cloudflare dashboard, the Theme Worker's
  _Domains & Routes_ shows no workers.dev route and no preview URLs, and
  `https://morph-theme-<storefront>.<subdomain>.workers.dev` does not answer
  with the storefront — while the storefront's own domain still does, which is
  the service binding working.
- An SVG the storefront serves carries the isolation headers on the
  storefront's own URL, in the response to a GET — not a HEAD, which a server
  may answer differently:
  `curl -s -D - -o /dev/null https://<storefront>/<some>.svg` shows
  `content-security-policy: default-src 'none'; img-src data:; style-src 'unsafe-inline'; sandbox`
  and `x-content-type-options: nosniff`. `pnpm verify:svg-isolation`
  proves the same headers stop script in Chromium, Firefox and WebKit, but
  against local servers and `wrangler dev`, not a deployed Worker.
- **SVG in `public/` (the deploy gate).** The first deployment with the SVG
  gate open (`themePublicSvgGate()` returns `"open"`) is not done until:
  1. A benign SVG is uploaded to a Theme's `public/` through the editor or
     Site public/, referenced by a component with `<img src="/<path>.svg">`,
     and published.
  2. Run the gate, which only sends GET requests:

     ```bash
     pnpm verify:deployed-svg --svg https://<storefront>/<path>.svg --page https://<storefront>/<page-with-the-img>
     ```

     In Chromium, Firefox and WebKit it checks that:
     - the GET response is 200 `image/svg+xml` with `nosniff` and the sandbox
       CSP, as Node fetches it and as each browser receives it;
     - the page's `<img>` is drawn;
     - the SVG opened directly is sandboxed (opaque origin);
     - script cannot run under production's own headers: the browser is given
       production's GET response with its body replaced by a script-carrying
       SVG, and must run nothing, while the same body without those headers
       must run (the control).

     Nothing malicious is uploaded or published. The replacement happens in
     the browser only. `pnpm verify:deployed-svg --self-test` shows the gate
     fails on a missing CSP, a wrong type, headers sent on HEAD but not GET,
     and an `<img>` that is not drawn.

  Only admins can upload, and every upload is validated, but until step 2
  passes treat SVG as provisional. **If any check fails**, withdraw SVG:
  revert the commit that opened the gate (back to `"closed"`) and deploy
  it, **and** republish a release without the SVG or roll back to one — a
  deployed release keeps serving its files whatever the code says. With the
  gate closed, publish refuses any revision that still holds an SVG.

**The container path.** Open the editor once and read the browser console. The
editor prints a line when a preview starts:

```
[preview-server] ready in 1393ms | transport=cloudflare-sandbox | stages: totalMs=… viteReadyMs=… | counts: …
```

- `transport=cloudflare-sandbox` is the check that matters. There is no sidecar
  in a deployment, so the container is the only thing that can have served it —
  but that is an argument from code, and an argument from code is what a bug
  breaks. Read the word.
- The stages say where the time went. `viteReadyMs` dominates locally; whether
  that holds in a container is the question this deployment answers.
- `reuse=reusedProcess` beside `readyMs=0` means no server was started, not that
  one started instantly. A first measurement should come from a cold start.
- `attempt=…` names the server-side record of the same start (below).

**When a preview is slow or reconnects.** Each start, incremental sync, renewal
and teardown writes one `[preview-observe]` line to the Worker log, tagged and
followed by a JSON object:

```
[preview-observe] start {"attemptId":"…","previewId":"…","concurrentAtEntry":0,"outcome":"ready","workspace":{"reused":false,"previous":"dirty","change":{…},"update":"full"},"vite":{"action":"restarted",…},"address":{"reused":true,"digest":"…"},"failedClosed":null,…}
```

- One preview container is shared by every tab an author has open on a Theme,
  so a slow tab is usually explained by what another tab's `start` or `sync`
  did just before it: `vite.action` `restarted`, `address.reused` false (a new
  address; every frame on the old one goes stale), or a `fail-closed` line.
- `workspace.change` names the files that made a start rewrite the workspace,
  grouped as `preview-content`, `theme-source` and `platform`. `previous:
"dirty"` means an incremental sync touched the workspace since the last full
  start.
- `workspace.update` is what the start wrote: `none`, `content-only` (only
  the draft content snapshot changed, so Vite and every page it serves were
  left running), or `full` (everything, then Vite restarted). A
  `content-only` update needs the manifest to name the same fingerprint as
  the marker.
- After a `dirty` marker (an incremental sync or a failed start wrote since
  the last complete write) the manifest is not trusted; the start reads every
  planned file back instead. `workspace.verification` says how many were
  read, or why the disk could not be checked (`unplanned-files`,
  `binary-file`, ...), in which case the update is `full`.
- `workspace.committed: false` means another writer marked the workspace
  `dirty` while this start ran, so it left the clean marker uncommitted and
  the next start reads the disk again.
- A start that cannot finish never destroys the shared sandbox: it stops only
  the Vite process it launched and marks the workspace `dirty`
  (`fail-closed`), so the next start rebuilds it.
- `storefront.preview.container` lines are the preview container's own:
  `start` says whether it began from a snapshot that already holds the
  Theme's packages or from the image, and why (`miss`); `package-snapshot`
  is the making of one; `idle` and `stopped` are its end. A snapshot is
  only a shortcut: one that expired, or does not start, is forgotten and the
  start uses the image and the stored package archive, as before.
- Live Previews run under the `PreviewContainer` Durable Object. To go back
  to the Sandbox SDK's `PreviewSandbox`, set the Worker variable
  `MORPH_PREVIEW_CONTAINER` to `sandbox` and deploy; open previews start
  again under it. Under that class, the Sandbox SDK's own `Stale preview URL
  blocked` warnings carry the same sandbox id as `previewId`.
- Builds, package installs, deployments and site migrations run under the
  `BuildContainer` Durable Object, Build Previews under
  `BuildPreviewContainer`; their own lines are `storefront.build.container`
  and `storefront.build-preview.container`. To go back to the Sandbox SDK's
  `Sandbox` and `BuildPreviewSandbox`, set `MORPH_BUILD_CONTAINER` to
  `sandbox` and deploy. At most five builds and two package installs ahead of
  one run at once (`max_concurrency` in `wrangler.jsonc`); the rest wait in
  their queue.
- The browser console adds `[preview-lifecycle]` lines for each Live Preview
  phase change, including automatic reconnects and why they happened.
- `[preview-observe] proxy` lines record every preview response with an error
  status (and any slower than five seconds) as it left the Worker, with the
  SDK's error code and, for a 410, the container's state at that moment.
- The browser console adds `[preview-frame]` lines from the preview page
  itself: which of its module scripts failed to load and which requests were
  refused. A refusal there with no matching `proxy` line never reached the
  Worker — the browser answered it from its cache.
- `410 STALE_PREVIEW_URL` is the SDK's answer while the runtime behind a still
  valid address has not exposed the port again, for example just after the
  container restarted. It is temporary, so the Worker marks every preview
  error response `Cache-Control: no-store`.
- Preview addresses are credentials and are never logged; `address.digest`
  only tells two of them apart.

**A build.** Publish once, then read the structured line the service emits:

```json
{"scope":"storefront.theme.build.timings","runner":{"isolation":"sandbox-container","durationMs":…},"artifactMs":…,"totalMs":…}
```

- `runner.durationMs` is the build's own cost. The build row's
  `completed_at - started_at` is not: it contains the artifact upload as well.
  Measured in the local sandbox container, which is the same runner a deployment
  uses: 16.2-17.4s typical.
- `maxDurationMs` is 120s and is deliberately nowhere near that. It is the
  container command's kill threshold, so its job is to catch a build that has
  stopped progressing, not to decide how slow is too slow — a hung process never
  finishes, so any number far above the real distribution catches it, while a
  number close to it turns a loaded machine into a refused publish. It was 30s,
  set by nothing; two runs in ten crossed it while leaked containers competed for
  the machine. The default now carries its reasoning, and the runner's test pins
  it, so moving it is a deliberate edit rather than a drift.
- It governs the **code plane only** — it is the timeout for `vite build` inside
  the container. Publishing content is a D1 write with no container and no such
  threshold, and `artifactMs` is measured separately. A latency sample that mixes
  the two is describing neither.
- `isolation: "sandbox-container"` confirms the build ran in a container rather
  than in process.
- No line at all means the build was reused rather than run
  (`requestPreviewBuild` returns an existing success before orchestration), so a
  sample of these excludes the absence of a line, not a small value.
- Confirm the queue actually consumed the job rather than only accepting it, and
  that activating the release makes the storefront respond.

**The infrastructure**

- `wrangler containers instances <ID>` — the rollout is gradual, so check that
  instances are on the new image before trusting a timing
- If the release included a migration, verify the affected read and write paths
  against production D1

## Provisioning a separate environment

Provisioning is different from deploying the existing environment. For a new environment:

1. Create separate D1, R2, and KV resources.
2. Copy `wrangler.jsonc` into an environment-specific configuration.
3. Replace only the resource names and IDs for that environment.
4. Set independent Better Auth and email secrets.
5. Apply all migrations before serving real traffic.

The legacy `pnpm setup:cloudflare` script rewrites `wrangler.jsonc` and is not part of the normal Morph deployment flow. Review and update that script before using it to provision a new environment.

## CI status

`.github/workflows/ci.yml` is active on every push and pull request. It runs
typecheck, two static guards (`check:e2e-assertions`, `check:sql-timestamps`),
the unit suite, the production build with its three release guards, and an
editor end-to-end run against the loopback preview transport.

It does not deploy, and it does not exercise the container path: the end-to-end
job runs in the `local_preview_e2e` Wrangler environment, which omits
`containers` and `durable_objects` on purpose and asserts that the preview came
from the sidecar. A green CI therefore says nothing about the half of the system
this document covers.

If automated deployment is added later, it should perform the same sequence
documented here:

1. Install with the committed pnpm lockfile.
2. Run TypeScript, tests, and the production build.
3. Apply reviewed migrations only when intended.
4. Deploy with Wrangler.
5. Keep all credentials in GitHub Actions secrets.
