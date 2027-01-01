import { currencyDal } from "@/lib/currency/dal/currency.dal";
import { readGoogleConnection } from "@/lib/google-insights/google-connection.server";
import { regionDal } from "@/lib/region/dal/region.dal";
import { findCountry } from "@/lib/region/countries";
import { countriesByCurrency } from "@/lib/region/country-currency";
import { regionWriteService } from "@/lib/region/service/region-write.service";
import { taxWriteService } from "@/lib/tax/service/tax-write.service";
import {
  setupTasks,
  type FinishStoreSetupInput,
  type SetupTask,
} from "./store-setup";
import { storeSetupDal } from "./store-setup.dal";

/** A refusal the guide shows as it is. */
export class StoreSetupError extends Error {}

const MAX_NAMED = 3;
const regionName = (countryCodes: string[], currencyCode: string) =>
  countryCodes.length > MAX_NAMED
    ? `${currencyCode.toUpperCase()} countries`
    : countryCodes
        .map((code) => findCountry(code)?.name ?? code.toUpperCase())
        .join(", ");

type ShopInput = Extract<FinishStoreSetupInput, { commerceEnabled: true }>;

type NewRegion = {
  currencyCode: string;
  isTaxInclusive: boolean;
  countries: string[];
};

/**
 * A Region has one currency, with the tax in its prices or not, so there is
 * one for each pair in use. A country without tax goes with the others that
 * pay in its currency.
 */
function regionsFor(
  byCurrency: ReadonlyMap<string, string[]>,
  taxes: ShopInput["taxes"],
): NewRegion[] {
  const included = new Map(
    taxes.map((tax) => [tax.countryCode, tax.includedInPrice]),
  );
  return [...byCurrency].flatMap(([currencyCode, countryCodes]) => {
    const taxed = countryCodes.find((code) => included.has(code));
    const others = (taxed && included.get(taxed)) ?? false;
    return [true, false]
      .map((isTaxInclusive) => ({
        currencyCode,
        isTaxInclusive,
        countries: countryCodes.filter(
          (code) => (included.get(code) ?? others) === isTaxInclusive,
        ),
      }))
      .filter((region) => region.countries.length > 0);
  });
}

/** The countries the store sells to, as Regions: the one place they are kept. */
async function serveCountries(regions: NewRegion[]) {
  await regionDal.ensureCountryCatalog();
  const free = new Set(
    (await regionDal.listAssignableCountries(null)).map(({ iso2 }) => iso2),
  );
  const providers = await regionDal.listEnabledPaymentProviders();
  for (const region of regions) {
    // Another Region has it: from an earlier try, or made by hand. It stays.
    const countries = region.countries.filter((code) => free.has(code));
    if (countries.length === 0) continue;
    const made = await regionWriteService.create({
      name: regionName(countries, region.currencyCode),
      currencyCode: region.currencyCode,
      countries,
      isTaxInclusive: region.isTaxInclusive,
      paymentProviderIds: providers.map((provider) => provider.id),
    });
    if (!made.success) throw new StoreSetupError(made.message);
  }
}

async function collectTaxes(taxes: ShopInput["taxes"]) {
  for (const { countryCode, name, rate } of taxes) {
    const made = await taxWriteService.createRegion({
      countryCode,
      providerId: "tp_system",
      defaultTaxRate: {
        name,
        code: name.toUpperCase(),
        rate,
        isCombinable: false,
      },
    });
    // Made by an earlier try, or by hand: it stays as it is.
    if (!made.success && made.error !== "COUNTRY_UNAVAILABLE") {
      throw new StoreSetupError(made.message);
    }
  }
}

/**
 * Saves the guide's answers where Settings keeps them. Each step may run
 * twice, and the guide closes last: a failure leaves it open to try again.
 */
export async function finishStoreSetup(input: FinishStoreSetupInput) {
  const byCurrency = input.commerceEnabled
    ? countriesByCurrency(
        input.countryCodes,
        input.currencyCode,
        input.localCurrencies,
      )
    : new Map<string, string[]>();
  if (input.commerceEnabled) {
    if (!input.countryCodes.every((country) => findCountry(country))) {
      throw new StoreSetupError("Choose countries from the list");
    }
    if (
      input.taxes.some((tax) => !input.countryCodes.includes(tax.countryCode))
    ) {
      throw new StoreSetupError("Tax is only for the countries you sell to");
    }
    await currencyDal.addSupported([
      ...new Set([input.currencyCode, ...byCurrency.keys()]),
    ]);
  }
  const store = await currencyDal.getStoreSettings();
  const currency = input.commerceEnabled
    ? input.currencyCode
    : store.supportedCurrencies.find((entry) => entry.isDefault)?.code;
  if (!currency) throw new StoreSetupError("The store has no currency");
  await currencyDal.updateStoreGeneral({
    name: input.name,
    defaultCurrencyCode: currency,
    defaultSalesChannelId: store.defaultSalesChannelId,
  });
  if (input.commerceEnabled) {
    const regions = regionsFor(byCurrency, input.taxes);
    // The Regions decide what a cart does; the currencies in Settings > Store
    // say the same where all of theirs agree.
    for (const code of byCurrency.keys()) {
      await currencyDal.setTaxInclusive(
        code,
        regions.every(
          (region) => region.currencyCode !== code || region.isTaxInclusive,
        ),
      );
    }
    await serveCountries(regions);
    await collectTaxes(input.taxes);
  }
  await storeSetupDal.finishGuide({
    siteSource: input.siteSource,
    // Imported code says its own framework, and an API has none.
    siteFramework: input.siteSource === "template" ? input.siteFramework : null,
    commerceEnabled: input.commerceEnabled,
  });
}

export async function readSetupTasks(): Promise<SetupTask[]> {
  const [setup, settings] = await Promise.all([
    storeSetupDal.read(),
    storeSetupDal.taskSettings(),
  ]);
  const { row, site } = await storeSetupDal.progress(settings.salesChannelId);
  // A vault that cannot be read is not a connected account.
  const google = site
    ? await readGoogleConnection(site.id).catch(() => null)
    : null;
  const done = {
    publish: Boolean(site?.activeReleaseId),
    domain: Boolean(site?.domain),
    "api-key": Boolean(row?.apiKey),
    region: Boolean(row?.region),
    product: Boolean(row?.product),
    location: Boolean(row?.location),
    shipping: Boolean(row?.shipping),
    tax: Boolean(row?.tax),
    order: Boolean(row?.order),
    staff: Boolean(row?.staff),
    google: Boolean(google?.account),
  };
  return setupTasks(setup, done, settings.skipped);
}
