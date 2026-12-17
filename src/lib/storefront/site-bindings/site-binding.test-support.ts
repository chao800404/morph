import { serializeMorphSelfResources, type MorphSelfResources } from "./morph-self-resources";
import type {
  SiteBindingInsert,
  SiteBindingInsertResult,
  SiteBindingRecord,
  SiteBindingStore,
} from "./site-binding-store";
import type {
  EmailSendingDomainState,
  SiteD1Database,
  SiteKvNamespace,
  SiteR2Bucket,
  SiteResourceCloudflareApi,
} from "./site-resource-cloudflare-api";

/** Core's own resources as a staging Core's generated var would list them. */
export const CORE_SELF: MorphSelfResources = {
  d1Ids: ["core-d1-0000-4000-8000-000000000001"],
  d1Names: ["morph-stg-d1"],
  kvIds: ["d59ec872000000000000000000000000"],
  r2Names: ["morph-stg-r2"],
  queueNames: ["morph-stg-queue"],
  ratelimitNamespaceIds: ["900001"],
  workerNames: ["morph-stg-m1"],
};
export const CORE_SELF_RAW = serializeMorphSelfResources(CORE_SELF);

/** In-memory `storefront_site_bindings`, with the table's two unique indexes. */
export class FakeSiteBindingStore implements SiteBindingStore {
  rows: SiteBindingRecord[] = [];
  removed: SiteBindingRecord[] = [];
  /** Set to make the next insert lose a race on this binding name. */
  raceOnBinding: { name: string; winner: SiteBindingRecord } | null = null;

  async list(storefrontId: string, environment: string) {
    return this.rows.filter((row) => row.storefrontId === storefrontId && row.environment === environment);
  }
  async listRatelimitNamespaceIds() {
    return this.listMappedResourceIds("ratelimit");
  }
  async listMappedResourceIds(type: string) {
    return this.rows.filter((row) => row.type === type).map((row) => row.resourceId);
  }
  async insert(record: SiteBindingInsert): Promise<SiteBindingInsertResult> {
    if (this.raceOnBinding && this.raceOnBinding.name === record.bindingName) {
      this.rows.push(this.raceOnBinding.winner);
      this.raceOnBinding = null;
      return "binding-taken";
    }
    if (
      this.rows.some(
        (row) =>
          row.storefrontId === record.storefrontId &&
          row.environment === record.environment &&
          row.bindingName === record.bindingName,
      )
    ) {
      return "binding-taken";
    }
    if (this.rows.some((row) => row.type === record.type && row.resourceId === record.resourceId)) {
      return "resource-taken";
    }
    this.rows.push({ ...record, updatedAt: record.createdAt });
    return "inserted";
  }
  async remove(id: string, storefrontId: string) {
    const index = this.rows.findIndex((row) => row.id === id && row.storefrontId === storefrontId);
    if (index < 0) return false;
    this.removed.push(...this.rows.splice(index, 1));
    return true;
  }
}

type Failure = Error | null;

/** In-memory Cloudflare account. Every call is recorded; any method can be made to throw. */
export class FakeCloudflareAccount implements SiteResourceCloudflareApi {
  d1: SiteD1Database[] = [];
  kv: SiteKvNamespace[] = [];
  r2: SiteR2Bucket[] = [];
  /** Domains with Email Sending enabled. */
  emailDomains = new Set<string>();
  calls: string[] = [];
  fail: Partial<Record<keyof SiteResourceCloudflareApi, Failure>> = {};
  private counter = 0;

  private check(method: keyof SiteResourceCloudflareApi, detail: string) {
    this.calls.push(`${method} ${detail}`);
    const failure = this.fail[method];
    if (failure) throw failure;
  }
  get creates() {
    return this.calls.filter((call) => call.startsWith("create"));
  }
  async getD1(id: string) {
    this.check("getD1", id);
    return this.d1.find((database) => database.id === id) ?? null;
  }
  async findD1ByName(name: string) {
    this.check("findD1ByName", name);
    return this.d1.find((database) => database.name === name) ?? null;
  }
  async createD1(name: string) {
    this.check("createD1", name);
    const made = { id: `d1-${++this.counter}-0000-4000-8000-000000000000`, name };
    this.d1.push(made);
    return made;
  }
  async listD1() {
    this.check("listD1", "");
    return [...this.d1];
  }
  async getKv(id: string) {
    this.check("getKv", id);
    return this.kv.find((namespace) => namespace.id === id) ?? null;
  }
  async findKvByTitle(title: string) {
    this.check("findKvByTitle", title);
    return this.kv.find((namespace) => namespace.title === title) ?? null;
  }
  async createKv(title: string) {
    this.check("createKv", title);
    const made = { id: `kv${++this.counter}`.padEnd(32, "0"), title };
    this.kv.push(made);
    return made;
  }
  async listKv() {
    this.check("listKv", "");
    return [...this.kv];
  }
  async getR2(name: string) {
    this.check("getR2", name);
    return this.r2.find((bucket) => bucket.name === name) ?? null;
  }
  async createR2(name: string) {
    this.check("createR2", name);
    const made = { name };
    this.r2.push(made);
    return made;
  }
  async listR2() {
    this.check("listR2", "");
    return [...this.r2];
  }
  async emailSendingDomainState(domain: string): Promise<EmailSendingDomainState> {
    this.check("emailSendingDomainState", domain);
    return this.emailDomains.has(domain) ? "enabled" : "not-onboarded";
  }
}
