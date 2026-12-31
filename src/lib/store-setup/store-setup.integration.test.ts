// @vitest-environment node
/**
 * The first setup of a store, on the real D1 engine with every migration
 * applied: what the guide saves is read back where Settings reads it.
 */
import { env } from "cloudflare:workers";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { currencyDal } from "@/lib/currency/dal/currency.dal";
import { regionDal } from "@/lib/region/dal/region.dal";
import { regionWriteService } from "@/lib/region/service/region-write.service";
import { openMigratedD1 } from "@/lib/test-utils/real-d1";
import { storeSetupDal } from "./store-setup.dal";
import { finishStoreSetup, readSetupTasks } from "./store-setup.service";

let harness: Awaited<ReturnType<typeof openMigratedD1>>;
const all = async <Row>(sql: string) =>
  (await harness.d1.prepare(sql).all<Row>()).results;
const regionsMade = () =>
  all<{ name: string; currency_code: string }>(
    "SELECT name, currency_code FROM regions WHERE deleted_at IS NULL",
  );

beforeAll(async () => {
  harness = await openMigratedD1("store-setup");
  Object.assign(env, { DATABASE: harness.d1 });
}, 60_000);
beforeEach(async () => {
  // As the migrations left it: opening it again for each test takes 10 s.
  await harness.d1.batch(
    [
      "UPDATE region_countries SET region_id = NULL",
      "DELETE FROM regions",
      "DELETE FROM store_supported_currencies",
      "DELETE FROM stores",
    ].map((sql) => harness.d1.prepare(sql)),
  );
});
afterAll(async () => {
  await harness?.dispose();
});

const shop = {
  name: "Blue Door",
  siteSource: "template",
  siteFramework: "astro",
  commerceEnabled: true,
  currencyCode: "jpy",
  countryCode: "jp",
} as const;

describe("a store from before the guide", () => {
  it("is not asked anything, and keeps its shop", async () => {
    await currencyDal.getStoreSettings();
    expect(await storeSetupDal.read()).toEqual({
      name: "Morph store",
      stage: "done",
      siteSource: null,
      siteFramework: null,
      commerceEnabled: true,
    });
  });
});

describe("a new store", () => {
  it("opens the guide until it is closed, and does not open it again", async () => {
    await storeSetupDal.begin();
    expect((await storeSetupDal.read()).stage).toBe("guide");
    await storeSetupDal.leave("guide");
    expect((await storeSetupDal.read()).stage).toBe("checklist");
    // A second tab's late click on the guide does not close the list too.
    await storeSetupDal.leave("guide");
    expect((await storeSetupDal.read()).stage).toBe("checklist");
    await storeSetupDal.leave("checklist");
    expect((await storeSetupDal.read()).stage).toBe("done");
    // Nothing was decided for them.
    expect(await regionsMade()).toEqual([]);
  });

  it("saves a shop's answers where Settings keeps them", async () => {
    await storeSetupDal.begin();
    await finishStoreSetup(shop);
    const store = await currencyDal.getStoreSettings();
    expect(store.storeName).toBe("Blue Door");
    expect(store.commerceEnabled).toBe(true);
    expect(
      store.supportedCurrencies.find((currency) => currency.isDefault)?.code,
    ).toBe("jpy");
    expect(await regionsMade()).toEqual([
      { name: "Japan", currency_code: "jpy" },
    ]);
    expect(await storeSetupDal.read()).toEqual({
      name: "Blue Door",
      stage: "checklist",
      siteSource: "template",
      siteFramework: "astro",
      commerceEnabled: true,
    });
    const tasks = await readSetupTasks();
    expect(tasks.find((task) => task.id === "region")?.done).toBe(true);
    expect(tasks.find((task) => task.id === "product")?.done).toBe(false);
  });

  it("turns the shop off without making a Region", async () => {
    await storeSetupDal.begin();
    await finishStoreSetup({
      name: "Studio",
      siteSource: "api",
      siteFramework: "astro",
      commerceEnabled: false,
    });
    // Only the Morph template is written in a framework chosen here.
    expect((await storeSetupDal.read()).siteFramework).toBeNull();
    expect((await currencyDal.getStoreSettings()).commerceEnabled).toBe(false);
    expect(await regionsMade()).toEqual([]);
    expect((await readSetupTasks()).map((task) => task.id)).toEqual([
      "api-key",
      "staff",
    ]);
  });

  it("leaves out the tasks that were removed, and takes one back", async () => {
    await storeSetupDal.begin();
    await finishStoreSetup({
      name: "Studio",
      siteSource: "template",
      siteFramework: "astro",
      commerceEnabled: false,
    });
    const ids = async () => (await readSetupTasks()).map((task) => task.id);
    await Promise.all([
      storeSetupDal.setTaskSkipped("google", true),
      storeSetupDal.setTaskSkipped("staff", true),
      storeSetupDal.setTaskSkipped("staff", true),
    ]);
    expect(await ids()).toEqual(["publish", "domain"]);
    await storeSetupDal.setTaskSkipped("staff", false);
    expect(await ids()).toEqual(["publish", "domain", "staff"]);
  });

  it("stays open when a step fails, and finishes on the next try", async () => {
    await storeSetupDal.begin();
    vi.spyOn(regionWriteService, "create").mockRejectedValueOnce(
      new Error("D1 is away"),
    );
    await expect(finishStoreSetup(shop)).rejects.toThrow("D1 is away");
    expect((await storeSetupDal.read()).stage).toBe("guide");
    await finishStoreSetup(shop);
    await finishStoreSetup(shop);
    expect(await regionsMade()).toHaveLength(1);
    expect((await storeSetupDal.read()).stage).toBe("checklist");
  });

  it("refuses a country that does not exist before it saves anything", async () => {
    await storeSetupDal.begin();
    await expect(
      finishStoreSetup({ ...shop, countryCode: "zz" }),
    ).rejects.toThrow("Choose a country from the list");
    expect((await currencyDal.getStoreSettings()).storeName).toBe(
      "Morph store",
    );
  });
});

it("a store edit that says nothing about the shop leaves it as it is", async () => {
  await storeSetupDal.begin();
  await finishStoreSetup({
    name: "Studio",
    siteSource: "import",
    siteFramework: "astro",
    commerceEnabled: false,
  });
  const store = await currencyDal.getStoreSettings();
  const save = {
    name: "Studio 2",
    defaultCurrencyCode: "twd",
    defaultSalesChannelId: store.defaultSalesChannelId,
  };
  await currencyDal.updateStoreGeneral(save);
  expect((await currencyDal.getStoreSettings()).commerceEnabled).toBe(false);
  await currencyDal.updateStoreGeneral({ ...save, commerceEnabled: true });
  expect((await currencyDal.getStoreSettings()).commerceEnabled).toBe(true);
  expect(await regionDal.listAssignableCountries(null)).toBeDefined();
});
