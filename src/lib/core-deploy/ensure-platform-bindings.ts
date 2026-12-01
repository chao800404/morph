import {
  CloudflareWriteError,
  type BootstrapApi,
  type WorkerDomain,
  type ZoneRoute,
} from "./cloudflare-api";
import type { DeployTarget } from "./deploy-target";
import {
  PREVIEW_DNS_RECORD,
  captureReason,
  capturedProxiedRecords,
  dnsRecordsNamed,
  isPreviewPlaceholderRecord,
  withReason,
  type InventorySnapshot,
} from "./inventory";
import {
  isInZone,
  isWildcardRoute,
  normalizeRoutePattern,
  previewDnsNames,
  routeMatchesHostname,
  routePatternHostname,
  type PlatformManifest,
} from "./platform-manifest";

/**
 * `platform:ensure` — binds Morph Core's own hostnames to its Worker, once,
 * outside an ordinary deploy (design 2, "Bootstrap and repair").
 *
 * Contract:
 * - **Create-only.** It never deletes, never moves a binding, and never
 *   adopts one: a hostname bound to another Worker, or one a storefront
 *   domain row names (even on this Worker), is refused, and nothing at all is
 *   written in a run that finds a refusal.
 * - **Resumable.** Each run reads the current state and creates only what is
 *   missing, so a run that stopped part-way is finished by running it again.
 *   It stops at the first failed write.
 * - **Re-reads after every write.** The Custom Domain attach is a PUT: an
 *   empty read followed by a PUT does not prove the PUT created anything, so
 *   each one is followed by a fresh read that must show exactly one binding
 *   for the hostname, on this Worker. An error that may have been applied is
 *   resolved the same way. A Route create that fails is re-read too: a
 *   matching Route on this Worker is accepted, anything else is a failure.
 *
 * What it cannot fence is another writer racing it between the read and the
 * PUT. The ownership assumption is stated instead: platform hostnames are
 * bound by this command only. The runtime refuses them as storefront domains
 * (`isReservedPlatformHostname`), so Settings cannot claim one; an operator
 * binding one by hand is outside the contract.
 *
 * The preview wildcard Route `*.<namespace>/*` runs this Worker for every
 * proxied host under the namespace that no Custom Domain claims, so it is
 * refused while any such proxied record exists (DNS-only records are never
 * captured). After the Route comes the wildcard DNS record `*.<namespace>`
 * (proxied AAAA `100::`), create-only: a record already at that exact name
 * is never changed, and no DNS record is ever updated or deleted. It is
 * accepted only when it is that same placeholder. Any other record there is
 * refused, and the Route with it: an unproxied one would send preview hosts
 * past the Worker, and a proxied one to an origin is an existing wildcard
 * already serving every unnamed host under the zone, which the Route would
 * silently take over. Explicit records win over a wildcard in DNS, so the
 * apex and `www` are untouched by it.
 *
 * TLS and HTTP reachability of the preview hosts are not proven by a Route
 * and a record existing; they are verified separately (DEPLOY.md).
 */

export { PREVIEW_DNS_RECORD };

export type EnsureStep = Readonly<{
  kind: "custom-domain" | "route" | "dns";
  subject: string;
  outcome: "present" | "created" | "refused" | "failed" | "drift" | "not-attempted";
  detail: string;
}>;

export type EnsureResult = Readonly<{
  status: "complete" | "refused" | "failed" | "drift";
  steps: EnsureStep[];
}>;

type Action = "present" | "create" | "refuse";
type Plan =
  | { kind: "custom-domain"; hostname: string; action: Action; detail: string }
  | { kind: "route"; pattern: string; action: Action; detail: string }
  | { kind: "dns"; name: string; action: Action; detail: string };

/** The records at the wildcard name, judged the way the inventory judges them. */
function dnsState(name: string, snapshot: InventorySnapshot): { action: Action; detail: string } {
  const present = dnsRecordsNamed(snapshot, name);
  if (present.length === 0) return { action: "create", detail: "no DNS record" };
  const describe = present.map((r) => `${r.type} ${r.content} (${r.id}, proxied=${r.proxied})`).join("; ");
  if (present.every(isPreviewPlaceholderRecord)) return { action: "present", detail: describe };
  if (present.some((record) => !record.proxied)) {
    return {
      action: "refuse",
      detail: `a record there is not proxied: ${describe}. platform:ensure never changes a DNS record; proxy or remove it by hand.`,
    };
  }
  return {
    action: "refuse",
    detail: `an existing wildcard record is already there, serving every unnamed host under it: ${describe}. The preview Route would run this Worker for those hosts instead. Decide what happens to them, then remove the record or replace it by hand with a proxied ${PREVIEW_DNS_RECORD.type} ${PREVIEW_DNS_RECORD.content}; platform:ensure never changes a DNS record.`,
  };
}

/**
 * Proxied records at a wildcard Route's own DNS name that are not Morph's
 * placeholder: an existing wildcard whose hosts the Route would capture. (An
 * unproxied one is never captured by a Route; the DNS step refuses it.)
 */
function foreignWildcardRecords(pattern: string, snapshot: InventorySnapshot) {
  if (!isWildcardRoute(pattern)) return [];
  return dnsRecordsNamed(snapshot, `*.${routePatternHostname(pattern)}`).filter(
    (record) => record.proxied && !isPreviewPlaceholderRecord(record),
  );
}

function domainIsOurs(domain: WorkerDomain, target: DeployTarget, manifest: PlatformManifest): boolean {
  return (
    domain.service === target.workerName &&
    domain.environment === target.environment &&
    domain.zoneId === manifest.zoneId
  );
}

function plan(snapshot: InventorySnapshot, target: DeployTarget, manifest: PlatformManifest): Plan[] {
  const steps: Plan[] = [];
  for (const hostname of manifest.customDomains) {
    const rows = snapshot.storefrontDomains.filter((row) => row.hostname === hostname);
    const bound = snapshot.customDomains.filter((domain) => domain.hostname === hostname);
    // A matching Route takes precedence over a Custom Domain: one that is not
    // this Worker's (an exclusion Route included) would override the binding.
    const overriding = snapshot.zoneRoutes.filter(
      (route) => route.script !== target.workerName && routeMatchesHostname(route.pattern, hostname),
    );
    if (!isInZone(hostname, snapshot.zone.name)) {
      steps.push({ kind: "custom-domain", hostname, action: "refuse", detail: `not in zone ${snapshot.zone.name}` });
    } else if (overriding.length > 0) {
      steps.push({
        kind: "custom-domain",
        hostname,
        action: "refuse",
        detail: `a Route for another Worker would override it: ${overriding.map((r) => `${r.pattern} (${r.id}, script=${r.script ?? "none"})`).join("; ")}`,
      });
    } else if (rows.length > 0) {
      steps.push({
        kind: "custom-domain",
        hostname,
        action: "refuse",
        detail: `storefront domain row ${rows.map((row) => `${row.id} (${row.status})`).join(", ")} names it; a storefront-owned binding is never adopted`,
      });
    } else if (bound.length === 0) {
      steps.push({ kind: "custom-domain", hostname, action: "create", detail: "no Custom Domain" });
    } else if (bound.length === 1 && domainIsOurs(bound[0]!, target, manifest)) {
      steps.push({ kind: "custom-domain", hostname, action: "present", detail: `bound as ${bound[0]!.id}` });
    } else {
      steps.push({
        kind: "custom-domain",
        hostname,
        action: "refuse",
        detail: `already bound: ${bound.map((d) => `${d.id} service=${d.service} environment=${d.environment} zone=${d.zoneId}`).join("; ")}`,
      });
    }
  }
  for (const { pattern } of manifest.routes) {
    // Present only on an exact match of the canonical pattern, which is what
    // strict verification looks for; a scheme-only or mixed-case equivalent is
    // a different Route (normalization is for overlap and override checks).
    const matches = snapshot.zoneRoutes.filter((route) => route.pattern === pattern);
    const overlaps = wildcardOverlaps(pattern, snapshot, target, manifest);
    const captured = capturedProxiedRecords(pattern, snapshot, (domain) => domainIsOurs(domain, target, manifest));
    if (!isInZone(routePatternHostname(pattern), snapshot.zone.name)) {
      steps.push({ kind: "route", pattern, action: "refuse", detail: `not in zone ${snapshot.zone.name}` });
    } else if (overlaps.length > 0) {
      steps.push({
        kind: "route",
        pattern,
        action: "refuse",
        detail: `it would take traffic from bindings this Core Worker does not serve: ${overlaps.join("; ")}`,
      });
    } else if (captured.length > 0) {
      steps.push({
        kind: "route",
        pattern,
        action: "refuse",
        detail: `it would capture effectively proxied records that are not Custom Domains of this Worker: ${captured.map((r) => `${r.name} (${r.type} ${r.content}, ${r.id})${withReason(captureReason(r, snapshot))}`).join("; ")}. Point them to non-CNAME DNS-only targets (or remove any ancestor proxied wildcard), connect them as storefront domains, or remove them.`,
      });
    } else if (matches.length === 0 && foreignWildcardRecords(pattern, snapshot).length > 0) {
      // The Route is what takes the hosts over, so it is refused here rather
      // than created and left for the DNS step to object to.
      steps.push({
        kind: "route",
        pattern,
        action: "refuse",
        detail: `an existing proxied wildcard record already serves every unnamed host under it (${foreignWildcardRecords(pattern, snapshot).map((r) => `${r.type} ${r.content}, ${r.id}`).join("; ")}): this Route would hand those hosts to this Worker. See the DNS step.`,
      });
    } else if (matches.length === 0) {
      steps.push({ kind: "route", pattern, action: "create", detail: "no Workers Route" });
    } else if (matches.length === 1 && matches[0]!.script === target.workerName) {
      steps.push({ kind: "route", pattern, action: "present", detail: `route ${matches[0]!.id}` });
    } else {
      steps.push({
        kind: "route",
        pattern,
        action: "refuse",
        detail: `already assigned: ${matches.map((r) => `${r.id} script=${r.script ?? "none"}`).join("; ")}`,
      });
    }
  }
  // After the Route: the namespace resolves only once something serves it.
  for (const name of previewDnsNames(manifest)) {
    steps.push({ kind: "dns", name, ...dnsState(name, snapshot) });
  }
  return steps;
}

/**
 * What a wildcard Route `*.<preview>/*` would take over or compete with.
 * Cloudflare gives a matching Route precedence over a Custom Domain, so any
 * Custom Domain under the wildcard that is not this Core Worker's (another
 * Worker, another environment, another zone) would lose its traffic; any
 * other Route under it, or a broader wildcard over it, that is not this
 * Worker's (an exclusion Route included) would compete with it.
 */
function wildcardOverlaps(
  pattern: string,
  snapshot: InventorySnapshot,
  target: DeployTarget,
  manifest: PlatformManifest,
): string[] {
  if (!normalizeRoutePattern(pattern).startsWith("*.")) return [];
  const base = routePatternHostname(pattern);
  const under = (hostname: string) => hostname.endsWith(`.${base}`);
  const found: string[] = [];
  for (const domain of snapshot.customDomains) {
    if (under(domain.hostname.toLowerCase()) && !domainIsOurs(domain, target, manifest)) {
      found.push(`Custom Domain ${domain.hostname} (${domain.id}, service=${domain.service}, environment=${domain.environment}, zone=${domain.zoneId})`);
    }
  }
  for (const route of snapshot.zoneRoutes) {
    if (route.pattern === pattern || route.script === target.workerName) continue;
    // Compared without scheme and case (https://APP.example.com/* is app.example.com).
    const host = routePatternHostname(route.pattern);
    const broader = isWildcardRoute(route.pattern) && routeMatchesHostname(route.pattern, `a.${base}`);
    if (host === base || under(host) || broader) {
      found.push(`Route ${route.pattern} (${route.id}, script=${route.script ?? "none"})`);
    }
  }
  return found;
}

function subjectOf(step: Plan): string {
  return step.kind === "custom-domain" ? step.hostname : step.kind === "route" ? step.pattern : step.name;
}

export async function ensurePlatformBindings(input: {
  target: DeployTarget;
  manifest: PlatformManifest;
  read: () => Promise<InventorySnapshot>;
  api: BootstrapApi;
  /**
   * What else must hold on every fresh read before a write: the caller's
   * inventory comparison (bootstrap mode), so that a storefront domain that
   * appears inside the preview namespace mid-run stops the Route create.
   */
  checkBeforeWrite?: (snapshot: InventorySnapshot) => string[];
}): Promise<EnsureResult> {
  const { target, manifest } = input;
  const snapshot = await input.read();
  const planned = plan(snapshot, target, manifest);

  if (planned.some((step) => step.action === "refuse")) {
    return {
      status: "refused",
      steps: planned.map((step) => ({
        kind: step.kind,
        subject: subjectOf(step),
        outcome: step.action === "refuse" ? "refused" : step.action === "present" ? "present" : "not-attempted",
        detail: step.detail,
      })),
    };
  }

  const steps: EnsureStep[] = [];
  let stopped: EnsureStep | null = null;
  let refusedMidRun = false;
  let driftMidRun = false;
  for (const step of planned) {
    const subject = subjectOf(step);
    if (stopped) {
      // After a stop, nothing from the first plan is reported as current.
      steps.push({ kind: step.kind, subject, outcome: "not-attempted", detail: `not checked after the stop (first read: ${step.detail})` });
      continue;
    }
    if (step.action === "present") {
      steps.push({ kind: step.kind, subject, outcome: "present", detail: step.detail });
      continue;
    }
    // Plan this one write again from a fresh read, immediately before it: an
    // earlier write in this run, or another writer, may have changed what the
    // first read saw. Only a step that is still "create" is written.
    let fresh: InventorySnapshot;
    try {
      fresh = await input.read();
    } catch (error) {
      stopped = {
        kind: step.kind,
        subject,
        outcome: "failed",
        detail: `the read before the write failed (${error instanceof Error ? error.message : String(error)}); run again to resume`,
      };
      steps.push(stopped);
      continue;
    }
    const replanned = plan(fresh, target, manifest);
    // A claim seen anywhere — on this step or on any other, a "present" one
    // included — stops the run before this write.
    const refusal = replanned.find((candidate) => candidate.action === "refuse");
    const blocking = input.checkBeforeWrite?.(fresh) ?? [];
    if (refusal || blocking.length > 0) {
      stopped = {
        kind: step.kind,
        subject,
        outcome: "refused",
        detail: refusal
          ? `not written: ${subjectOf(refusal)} changed since the first read: ${refusal.detail}`
          : `not written: the inventory is no longer clean: ${blocking.join("; ")}`,
      };
      steps.push(stopped);
      refusedMidRun = true;
      continue;
    }
    const again = replanned.find((candidate) => subjectOf(candidate) === subject)!;
    if (again.action !== "create") {
      const outcome: EnsureStep = {
        kind: step.kind,
        subject,
        outcome: again.action === "present" ? "present" : "refused",
        detail: `changed since the first read: ${again.detail}`,
      };
      steps.push(outcome);
      if (outcome.outcome === "refused") {
        stopped = outcome;
        refusedMidRun = true;
      }
      continue;
    }
    const outcome = step.kind === "custom-domain"
      ? await createCustomDomain(step.hostname, input)
      : step.kind === "route"
        ? await createRoute(step.pattern, input)
        : await createDnsRecord(step.name, input);
    steps.push(outcome);
    if (outcome.outcome !== "created" && outcome.outcome !== "present") stopped = outcome;
    if (outcome.outcome === "refused") refusedMidRun = true;
    if (outcome.outcome === "drift") driftMidRun = true;
  }
  return { status: refusedMidRun ? "refused" : driftMidRun ? "drift" : stopped ? "failed" : "complete", steps };
}

async function createCustomDomain(
  hostname: string,
  input: Parameters<typeof ensurePlatformBindings>[0],
): Promise<EnsureStep> {
  const { target, manifest, api } = input;
  let writeError: CloudflareWriteError | Error | null = null;
  try {
    await api.attachCustomDomain({
      hostname,
      service: target.workerName,
      environment: target.environment,
      zoneId: manifest.zoneId,
    });
  } catch (error) {
    writeError = error instanceof Error ? error : new Error(String(error));
  }
  // The answer to a PUT proves nothing about who else holds the hostname; the
  // re-read does.
  let after: InventorySnapshot;
  try {
    after = await input.read();
  } catch (error) {
    return {
      kind: "custom-domain",
      subject: hostname,
      outcome: "failed",
      detail: `re-read after the attach failed (${error instanceof Error ? error.message : String(error)}); run again to resume`,
    };
  }
  // A storefront row for the hostname, seen on the re-read, means a merchant
  // claimed it meanwhile: never adopt it, whatever the binding shows.
  const rows = after.storefrontDomains.filter((row) => row.hostname === hostname);
  if (rows.length > 0) {
    return {
      kind: "custom-domain",
      subject: hostname,
      outcome: "refused",
      detail: `the re-read shows storefront domain row ${rows.map((row) => `${row.id} (${row.status})`).join(", ")} for it; a storefront-owned binding is never adopted`,
    };
  }
  // A definite refusal is a failure even if the hostname now looks bound to
  // this Worker: whoever bound it, it was not this write.
  if (writeError && !(writeError instanceof CloudflareWriteError && writeError.ambiguous)) {
    return {
      kind: "custom-domain",
      subject: hostname,
      outcome: "failed",
      detail: `the attach was refused (${writeError.message}); run again after fixing the cause`,
    };
  }
  const bound = after.customDomains.filter((domain) => domain.hostname === hostname);
  if (bound.length === 1 && domainIsOurs(bound[0]!, target, manifest)) {
    return {
      kind: "custom-domain",
      subject: hostname,
      outcome: writeError ? "present" : "created",
      detail: writeError
        ? `the attach answered ${writeError.message}; the re-read shows ${bound[0]!.id} on this Worker`
        : `bound as ${bound[0]!.id}`,
    };
  }
  return {
    kind: "custom-domain",
    subject: hostname,
    outcome: "failed",
    detail: `${writeError ? `the attach answered ${writeError.message}; ` : ""}the re-read shows ${bound.length === 0 ? "no binding" : bound.map((d) => `${d.id} service=${d.service}`).join("; ")}`,
  };
}

async function createRoute(
  pattern: string,
  input: Parameters<typeof ensurePlatformBindings>[0],
): Promise<EnsureStep> {
  const { target, manifest, api } = input;
  let writeError: Error | null = null;
  try {
    await api.createZoneRoute(manifest.zoneId, { pattern, script: target.workerName });
  } catch (error) {
    writeError = error instanceof Error ? error : new Error(String(error));
  }
  let after: InventorySnapshot;
  try {
    after = await input.read();
  } catch (error) {
    return {
      kind: "route",
      subject: pattern,
      outcome: "failed",
      detail: `re-read after the create failed (${error instanceof Error ? error.message : String(error)}); run again to resume`,
    };
  }
  const matches: ZoneRoute[] = after.zoneRoutes.filter((route) => route.pattern === pattern);
  if (matches.length === 1 && matches[0]!.script === target.workerName) {
    // A Custom Domain someone else bound under the wildcard between the last
    // read and this create is now shadowed by it (a Route takes precedence).
    // Nothing is deleted; the run reports drift for a person to reconcile.
    // A proxied record that appeared meanwhile is captured by it the same way.
    const shadowed = [
      ...wildcardOverlaps(pattern, after, target, manifest).filter((entry) => entry.startsWith("Custom Domain")),
      ...capturedProxiedRecords(pattern, after, (domain) => domainIsOurs(domain, target, manifest)).map(
        (record) => `proxied record ${record.name} (${record.type} ${record.content}, ${record.id})${withReason(captureReason(record, after))}`,
      ),
    ];
    if (shadowed.length > 0) {
      return {
        kind: "route",
        subject: pattern,
        outcome: "drift",
        detail: `route ${matches[0]!.id} was created, and it now shadows ${shadowed.join("; ")}, which appeared during the run. Nothing was deleted: decide by hand whether the Route or that binding goes.`,
      };
    }
    return {
      kind: "route",
      subject: pattern,
      outcome: writeError ? "present" : "created",
      detail: writeError
        ? `the create answered ${writeError.message}; the re-read shows route ${matches[0]!.id} on this Worker`
        : `route ${matches[0]!.id}`,
    };
  }
  return {
    kind: "route",
    subject: pattern,
    outcome: "failed",
    detail: `${writeError ? `the create answered ${writeError.message}; ` : ""}the re-read shows ${matches.length === 0 ? "no route" : matches.map((r) => `${r.id} script=${r.script ?? "none"}`).join("; ")}`,
  };
}

async function createDnsRecord(
  name: string,
  input: Parameters<typeof ensurePlatformBindings>[0],
): Promise<EnsureStep> {
  let writeError: Error | null = null;
  try {
    await input.api.createDnsRecord(input.manifest.zoneId, {
      ...PREVIEW_DNS_RECORD,
      name,
      proxied: true,
      comment: "Morph preview namespace (created by platform:ensure)",
    });
  } catch (error) {
    writeError = error instanceof Error ? error : new Error(String(error));
  }
  let after: InventorySnapshot;
  try {
    after = await input.read();
  } catch (error) {
    return {
      kind: "dns",
      subject: name,
      outcome: "failed",
      detail: `re-read after the create failed (${error instanceof Error ? error.message : String(error)}); run again to resume`,
    };
  }
  // Any 4xx is a definite refusal: whatever is at the name now, this write did
  // not put it there.
  if (writeError && !(writeError instanceof CloudflareWriteError && writeError.ambiguous)) {
    return { kind: "dns", subject: name, outcome: "failed", detail: `the create was refused (${writeError.message}); run again after fixing the cause` };
  }
  const state = dnsState(name, after);
  if (state.action === "present") {
    return {
      kind: "dns",
      subject: name,
      outcome: writeError ? "present" : "created",
      detail: writeError ? `the create answered ${writeError.message}; the re-read shows ${state.detail}` : state.detail,
    };
  }
  return {
    kind: "dns",
    subject: name,
    outcome: "failed",
    detail: `${writeError ? `the create answered ${writeError.message}; ` : ""}the re-read shows ${state.action === "create" ? "no record" : state.detail}`,
  };
}
