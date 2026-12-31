import { currencyDal } from "@/lib/currency/dal/currency.dal";
import { readGoogleConnection } from "@/lib/google-insights/google-connection.server";
import { regionDal } from "@/lib/region/dal/region.dal";
import { findCountry } from "@/lib/region/countries";
import { regionWriteService } from "@/lib/region/service/region-write.service";
import {
  setupTasks,
  type FinishStoreSetupInput,
  type SetupTask,
} from "./store-setup";
import { storeSetupDal } from "./store-setup.dal";

/** A refusal the guide shows as it is. */
export class StoreSetupError extends Error {}

/** The country the store sells to, as a Region: the one place it is kept. */
async function serveCountry(countryCode: string, currencyCode: string) {
  await regionDal.ensureCountryCatalog();
  const free = await regionDal.listAssignableCountries(null);
  // Another Region has it: from an earlier try, or made by hand. It stays.
  if (!free.some((country) => country.iso2 === countryCode)) return;
  const providers = await regionDal.listEnabledPaymentProviders();
  const made = await regionWriteService.create({
    name: findCountry(countryCode)?.name ?? countryCode.toUpperCase(),
    currencyCode,
    countries: [countryCode],
    paymentProviderIds: providers.map((provider) => provider.id),
  });
  if (!made.success) throw new StoreSetupError(made.message);
}

/**
 * Saves the guide's answers where Settings keeps them. Each step may run
 * twice, and the guide closes last: a failure leaves it open to try again.
 */
export async function finishStoreSetup(input: FinishStoreSetupInput) {
  if (input.commerceEnabled) {
    if (!findCountry(input.countryCode)) {
      throw new StoreSetupError("Choose a country from the list");
    }
    await currencyDal.addSupported([input.currencyCode]);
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
    await serveCountry(input.countryCode, input.currencyCode);
  }
  await storeSetupDal.finishGuide({
    siteSource: input.siteSource,
    // Imported code says its own framework, and an API has none.
    siteFramework:
      input.siteSource === "template" ? input.siteFramework : null,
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
