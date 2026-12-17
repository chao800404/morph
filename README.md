# Morph

Morph is a configuration-driven CMS and administration dashboard built for Cloudflare. It combines TanStack Start, Better Auth, Drizzle ORM, D1, and R2 in one full-stack TypeScript application.

## Current capabilities

- Email/password authentication, password reset, session management, and role-based access with Better Auth
- Config-driven dashboard navigation, breadcrumbs, lazy-loaded views, and route data prefetching
- Asset and folder management backed by Cloudflare D1 and R2
- Asset upload validation, metadata editing, moving, soft deletion, and storage archival
- Account profile and active-session management
- Shared UI primitives based on Radix UI, Tailwind CSS, and shadcn conventions

Some product, marketing, and store views are registered as extension points and may still contain placeholder content.

### Optional features

Background removal depends on Cloudflare Image Resizing support and is disabled by default. Enable it for a customer only after their Cloudflare environment supports the transformation:

```ts
// src/cms.config.ts
features: {
  removeBackground: {
    enabled: true,
  },
},
```

When disabled or omitted, the AI Tools tab is hidden and the server function rejects direct requests.

## Technology

| Area                 | Technology                                |
| -------------------- | ----------------------------------------- |
| Application          | React 19, TanStack Start, TanStack Router |
| Server state         | TanStack Query                            |
| Forms and validation | TanStack Form, Zod                        |
| Authentication       | Better Auth                               |
| Database             | Cloudflare D1, Drizzle ORM                |
| Object storage       | Cloudflare R2                             |
| UI                   | Tailwind CSS v4, Radix UI, Motion         |
| Deployment           | Cloudflare Workers, Wrangler              |
| Test tooling         | Vitest, Testing Library                   |

## Local development

### Prerequisites

- Node.js 18 or newer
- pnpm 9 or newer

### Setup

```powershell
pnpm install
Copy-Item .env.example .env.development
pnpm db:migrate:dev
pnpm dev
```

The development server runs at `http://localhost:3000`. Wrangler stores the local D1 state under `.wrangler/`, which is ignored by Git.

On macOS or Linux, copy the environment file with:

```bash
cp .env.example .env.development
```

### Environment variables

| Variable                      | Purpose                                                                                        |
| ----------------------------- | ---------------------------------------------------------------------------------------------- |
| `BETTER_AUTH_SECRET`          | Signs Better Auth tokens and cookies; required                                                 |
| `MORPH_SECRETS_KEY_V1`        | Encrypts Settings > 私密金鑰 values (`openssl rand -base64 32`); without it vault writes are refused |
| `PUBLIC_URL`                  | Canonical CMS URL; use `http://localhost:3000` locally and the CMS custom domain in production |
| `MORPH_PLATFORM_HOSTNAMES`    | Optional comma-separated CMS/staging hostnames kept on the platform router                     |
| `MORPH_CMS_HOSTNAME`          | Optional single CMS hostname shortcut (hostname or full origin)                                |
| `CLOUDFLARE_EMAIL_ACCOUNT_ID` | Account for the Cloudflare Email Sending REST API (default email adapter)                      |
| `CLOUDFLARE_EMAIL_API_TOKEN`  | Server-only token with Email Sending: Edit; not the deployment token                           |
| `RESEND_API_KEY`              | Only when the server callback is switched to `resendAdapter`                                   |
| `EMAIL_FROM_ADDRESS`          | Sender mailbox on your verified domain                                                         |
| `EMAIL_FROM_NAME`             | Sender display name; an empty value omits the name                                             |
| `EMAIL_SUPPORT_ADDRESS`       | Support mailbox shown in password-reset emails                                                 |
| `CLOUDFLARE_ACCOUNT_ID`       | Required by Drizzle Kit for remote D1 access                                                   |
| `CLOUDFLARE_DATABASE_ID`      | Selects the remote D1 database                                                                 |
| `CLOUDFLARE_D1_TOKEN`         | Authorizes remote D1 migrations and Studio                                                     |

Do not commit real credentials. Production secrets must be stored with Wrangler or in the deployment platform's secret store.

### Transactional email

All existing auth, invite and commerce mail uses `EmailAdapter`.
Configure its optional `email?: EmailAdapter` inside the existing
`cmsConfig.server: createServerOnlyFn(...)` callback, alongside `database` and other
server settings. `CMSUserConfig` has no root email setting. All sender identity,
support mailbox and credentials belong to the adapter options. `getConfig.server`
consumes that instance directly and derives the internal support mailbox from its
optional `readonly supportAddress?: string` for existing mail templates; there is
no separate authored support setting. Built-in helpers retain this option as
adapter metadata. The client view never invokes the server callback.

The default is Cloudflare Email Sending. Keep the existing CMS fields in
`src/cms.config.ts` and configure its server block as follows:

```ts
import { createServerOnlyFn } from "@tanstack/react-start";
import { defineConfig } from "@/lib/config/create-config";
import { cloudflareAdapter } from "@/lib/email/adapters";

export const cmsConfig = defineConfig({
  // Keep the existing appName, collections and other CMS configuration here.
  server: createServerOnlyFn(() => ({
    database: { connectionString: process.env.DATABASE_URL },
    email: cloudflareAdapter({
      // Compatibility placeholders; replace with owner-approved identities before sending.
      defaultFromAddress:
        process.env.EMAIL_FROM_ADDRESS ?? "medusa@mail.cmsapp.org",
      defaultFromName: process.env.EMAIL_FROM_NAME ?? "medusa",
      supportAddress: process.env.EMAIL_SUPPORT_ADDRESS ?? "support@morph.com",
      accountId: process.env.CLOUDFLARE_EMAIL_ACCOUNT_ID ?? "",
      apiToken: process.env.CLOUDFLARE_EMAIL_API_TOKEN ?? "",
    }),
  })),
});
```

To use Resend instead, import `resendAdapter` from `@/lib/email/adapters` and
replace only the adapter construction inside that same server callback, keeping
the same identity fields and other server settings:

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

Keep credential reads, provider clients and adapter construction inside
`createServerOnlyFn`; never capture credentials at module scope or expose them to
the client. Import built-in helpers from `@/lib/email/adapters`, rather than the
email sending entrypoint. Any custom object implementing `EmailAdapter` can be
returned as `server().email` and can include `supportAddress`, without
registering a provider name or editing `getConfig`; see
[custom adapters](DEPLOY.md#custom-email-adapters).

The old `EMAIL_PROVIDER` convenience option has been replaced by server adapter
configuration and is no longer used; setting it cannot switch providers.
A `RESEND_API_KEY` alone does not change the default Cloudflare adapter. No
`send_email` binding or new dependency is needed for the built-in Cloudflare
adapter. Omitting `server().email` leaves email unconfigured; core does not choose
a provider. Missing/invalid credentials for the configured service fail delivery
visibly without provider fallback. The Cloudflare adapter does not automatically
retry. Without credentials, local development/E2E/CI keep the existing
not-configured behavior. Tests use fake providers only.

**Before real sending:** choose your own sender and support mailboxes. Compatibility
defaults still include the expired `medusa@mail.cmsapp.org` sender, display name
`medusa`, and `support@morph.com`; these are placeholders, not approved identities.
The production sender-domain guard remains an explicit test TODO until the owner
selects a replacement. See [email setup and limitations](DEPLOY.md#transactional-email-providers).

## Architecture

```text
src/
├── auth/                  Better Auth configuration and permissions
├── components/            Shared UI and application components
├── db/                    Drizzle schemas and database access
├── lib/
│   ├── asset/             Asset DAL, DTOs, mappers, and utilities
│   ├── config/            CMS configuration types and navigation helpers
│   ├── email/             Email adapters and templates
│   └── validations/       Shared Zod schemas
├── routes/
│   ├── _backend/_auth/    Authentication pages
│   └── _backend/dashboard/
│       ├── -collections/  Dashboard module registry
│       ├── -components/   Dashboard-only shared components
│       ├── -queries/      TanStack Query keys and query options
│       └── -views/        Dashboard feature views
└── server/
    ├── asset/             Asset server functions and use-case coordination
    ├── auth/              Authentication server functions
    └── middleware/        Authentication and authorization boundaries
```

The dashboard is assembled through this path:

```text
src/cms.config.ts
  → dashboard/-collections/**
  → dynamic dashboard route
  → dashboard/-views/**
```

Collection configuration is the source of truth for dashboard navigation, breadcrumbs, lazy-loaded views, and optional route prefetching. Do not create a second page or navigation registry.

Server-side asset operations follow this boundary:

```text
route or component
  → TanStack Query
  → validated server function
  → authorization middleware
  → DAL
  → Drizzle / D1 and R2
```

## Adding a dashboard page

1. Add the feature under the matching `dashboard/-views/` domain.
2. Register its slug, label, icon, lazy component, and optional `loadData` in `dashboard/-collections/`.
3. Put reusable query keys and query options in `dashboard/-queries/`.
4. Validate shareable route state with the route search schema instead of duplicating it in component state.

## Database workflow

Application schemas live in `src/db/*.schema.ts` and must be re-exported by `src/db/schema.ts`.

```powershell
# Generate a migration after changing a schema
pnpm db:generate

# Apply committed migrations to the local D1 database
pnpm db:migrate:dev

# Inspect the local database
pnpm db:studio:dev
```

Better Auth owns `src/db/auth.schema.ts`. Prefer regenerating it through:

```powershell
pnpm auth:update
```

Remote migrations change production data and should only be run as an intentional deployment step:

```powershell
pnpm db:migrate:prod
```

## Commands

| Command                  | Purpose                                         |
| ------------------------ | ----------------------------------------------- |
| `pnpm dev`               | Start the local development server on port 3000 |
| `pnpm build`             | Create a production build                       |
| `pnpm serve`             | Preview the production build                    |
| `pnpm test`              | Run the Vitest suite                            |
| `pnpm exec tsc --noEmit` | Run the strict TypeScript check                 |
| `pnpm db:generate`       | Generate a Drizzle migration                    |
| `pnpm db:migrate:dev`    | Apply migrations to local D1                    |
| `pnpm db:studio:dev`     | Open Drizzle Studio against local D1            |
| `pnpm cf-typegen`        | Refresh Cloudflare binding types                |
| `pnpm run deploy`        | Guarded Core deploy (see DEPLOY.md)             |

## Cloudflare resources

`wrangler.jsonc` defines these bindings:

- `DATABASE`: D1 database used by Drizzle and Better Auth
- `R2_BUCKET`: object storage for uploaded assets
- `KV`: reserved Cloudflare KV namespace

The current repository already contains environment-specific resource bindings. Do not run a setup script that rewrites `wrangler.jsonc` unless you are intentionally provisioning a separate Cloudflare environment.

See [DEPLOY.md](./DEPLOY.md) for the current manual deployment procedure.

## Development rules

Repository architecture, security, state-management, and validation rules are documented in [AGENTS.md](./AGENTS.md) and the detailed rule files under [.agents/rules](./.agents/rules/). The staged product and Cloudflare platform direction is documented in [ROADMAP.md](./ROADMAP.md).

## License

MIT
