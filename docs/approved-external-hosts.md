# Approved external hosts

Status, 2026-12-30: approved by the owner in outline. Steps 1 and 2 below are
implemented (the policy, the list, Settings > External hosts, Live Preview and
Build Preview on the new containers); the build and secrets are not. Nothing
has been tried on real Cloudflare yet.

## Problem

A site that reads another API on the server gets `403 PREVIEW_EGRESS_DENIED`
in the Live Preview and the Build Preview (the allow list is empty), and an
Astro page that reads one while it is prerendered fails the build ("a request
to ... is not allowed while prerendering"). The published Theme Worker is not
filtered by Morph. So a site can work once published and still be impossible
to preview or prerender.

## What the admin sees

- A refused request names its host: "This site tried to reach
  `api.example.com`", with **Allow**. The same list is in Settings.
- **Allow** covers the Live Preview, the Build Preview and the build. It says
  plainly that the site can then send data to that host.
- A saved secret may be attached to a host (below). Removing a host takes
  effect on the next request.

## Rules

1. Denied by default. One approval is one exact HTTPS origin on port 443: no
   wildcards, no plain HTTP, no IP literals. Admin only, versioned (OCC), and
   recorded in an audit row like secrets.
2. The storefront a container belongs to is recorded in its Durable Object by
   Core when it starts, before any Theme code runs. It is never read from the
   request. No record: every host is refused.
3. Never reachable, approved or not: Morph's own hosts and preview hosts, and
   names that resolve to a non-public address (checked with `ipaddr.js`, which
   also replaces the hand-written range list in `external-asset-acquire.ts`).
   A Worker cannot pin `fetch` to the address it checked, so this check is one
   layer; the exact-origin list is the boundary.
4. Redirects are not followed by Core. The 3xx goes back to the site, whose
   next request is checked like any other, so a secret never follows one.
5. Headers that speak for Cloudflare or Morph are stripped; a host has 30
   seconds to begin its answer, which is then streamed; logs keep scheme, host and decision, never a path, query, header or body.
6. The list is read from D1 and kept a few seconds per isolate, so a page that
   makes many calls does not make many reads.

## Secrets

The site keeps its own code: it reads `env.API_KEY` as it does in production.

- In a preview or build that variable holds a **placeholder**, random per
  container, not the value.
- Core replaces the placeholder with the value in request headers only, on the
  way to a host that secret is attached to. Anywhere else the placeholder
  travels as it is and is worthless.
- A response that contains the value back (an echo endpoint) has it replaced
  before it reaches the site. Streams and compressed bodies need care here;
  until a test proves it, attaching a secret to a host says that the host can
  reveal it.
- Some sites need the value itself: signing a request, or an SDK that checks
  the key's format. That is a separate switch per secret, off by default,
  which says that the site's code and its packages can then read it.

## The build

The build container has internet for package installs, and the refusal is in
the prerender hook inside the container, so the two previews' mechanism does
not cover it as it is.

- For an approved host, the build container's HTTPS is intercepted for that
  host alone and answered by the same Core policy; the prerender hook lets
  only those origins through. Package installs are untouched.
- What was read is recorded with the build: origin, method, a digest of the
  request and of the answer, status and size, never a secret. A release keeps
  its prerendered pages, so a rollback restores what was published without
  reading the API again.
- A failed read fails the build and names the host; a page is never published
  with half its data.
- A build that read a host is not reused from cache for a later publish,
  because its content may have changed.

## Order of work, one pull request

1. Table, service, server functions, policy with tests.
2. Live Preview and Build Preview, then the refusal message and Settings page.
3. Build: Astro prerender. Trace TanStack Start's prerender, which has not
   been checked yet, and cover it the same way.
4. Placeholders and the per-secret switch.
5. ROADMAP refresh and removal of superseded documents.

## Open points, to settle by test

- Interception of a single HTTPS host while the container keeps its internet
  (`interceptOutboundHttps(host, ...)`), on the real platform.
- Whether each framework's dev server passes a placeholder through its own
  env validation; a site that refuses it needs the per-secret switch.
- The older `Sandbox` classes, still deployed beside the new containers, keep
  refusing every host.
- WebSocket and non-443 traffic stay refused.
