# Approved external hosts

Status, 2026-12-30: approved by the owner and implemented for the Live
Preview, the Build Preview and Astro builds, secrets included. Proven with
unit tests, real `astro build` and `astro dev` runs, and a server standing in
for the Worker. Nothing has been tried on real Cloudflare yet.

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
   names that resolve to a non-public address (checked with `ipaddr.js`;
   `external-asset-acquire.ts` keeps its own list, because it is built into the
   preview image and changing it makes every preview snapshot a new one).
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

- In a preview or build that variable holds a **placeholder**,
  `morph-secret-<NAME>-end`, not the value. It is no secret: what a request may
  carry is decided by the site Core recorded for the container.
- Core replaces the placeholder with the value in request headers only (Basic
  credentials included), on the way to a host that secret is attached to. The
  value is read for that request and never kept. Anywhere else, and in an
  address or a body, the placeholder travels as it is and is worthless.
- An answer is passed on as it came. A host that repeats the key it was sent
  reveals it to the site, and Settings says so where a secret is attached.
- Some sites need the value itself: signing a request, or an SDK that checks
  the key's format. "Let previews read it" is a separate switch per secret,
  off by default and off again when the secret is cleared; the site's code and
  its packages can then read it in previews. A build never gets a value.
- As in the published Worker, a Worker sees the secrets its config declares
  (`secrets.required`, or `cloudflare.config.ts`).

## The build

The build container has internet for package installs, and nothing about its
network or certificates changes. What Morph answers is asked for by name:

- A page's `fetch` while Astro prerenders it goes to the build's own local
  server, then over HTTP to `external.morph.internal`, which the container's
  Durable Object intercepts and answers by the same policy as a preview.
- A content loader runs in the build's Node process and reaches public hosts
  directly, as before. A request of its that carries a placeholder goes
  through the same gateway.
- `fetch` keeps its meaning: a status is the host's own, and only a host that
  is refused or unreachable throws. A page that does not catch that fails the
  build, which names the host. A page that catches it is published with the
  author's own fallback, and the build carries a warning.
- The origins that were read are recorded with the build. Such a build is not
  reused for a later publish, because its content may have changed. A release
  keeps its prerendered pages, so a rollback reads nothing again.
- The placeholders are given to the prerender Worker by Morph's own entry, not
  by declaring them in the build's Wrangler config, which would write them in a
  `.dev.vars` beside the output.

## Limits

- TanStack Start prerenders in the build container's own Worker runtime, which
  has always reached any public host directly. Its reads are not recorded, and
  a placeholder it sends is not replaced.
- A client that is not `fetch` (Node's `http`, `axios` in a content loader)
  sends the placeholder as it is.
- The older `Sandbox` classes, still deployed beside the new containers,
  refuse every host.
- WebSocket and non-443 traffic is refused.

## To prove on staging

- A page's read in the Live Preview and Build Preview, certificates included.
- The internal gateway from a real build container.
- A secret arriving at an attached host, and only there.
