import { parseInput } from "@/lib/db/server-result";
import { currencyDal } from "@/lib/currency/dal/currency.dal";
import {
  addStoreCurrenciesInputSchema,
  listCurrenciesInputSchema,
  removeStoreCurrenciesInputSchema,
  storeCurrencyCodeInputSchema,
  updateStoreGeneralInputSchema,
  updateStoreCurrencyInputSchema,
} from "@/lib/validations/currency";
import { createServerFn } from "@tanstack/react-start";
import { getRequest } from "@tanstack/react-start/server";
import { isUntrustedFetchSiteRequest } from "@/server/admin-fetch-metadata";
import {
  productAdminMiddleware,
  productReadMiddleware,
} from "../middleware/auth.middleware";

export const listAvailableCurrencies = createServerFn({ method: "POST" })
  .validator((data: unknown) =>
    parseInput(listCurrenciesInputSchema, data ?? {}),
  )
  .middleware([productReadMiddleware])
  .handler(async ({ data: input }) => {
    // A rejected precondition is a client error the caller already
    // renders. Letting the ZodError escape the validator instead would
    // reach the browser as an opaque 500 with the reason stripped.
    if (!input.success) return input;
    return {
      success: true as const,
      message: "Currencies fetched successfully",
      data: await currencyDal.listAvailable(input.data.query, { skipInit: isUntrustedFetchSiteRequest(getRequest()) }),
    };
  });

export const getStoreCurrencySettings = createServerFn({ method: "GET" })
  .middleware([productReadMiddleware])
  .handler(async () => ({
    success: true,
    message: "Store currencies fetched successfully",
    data: await currencyDal.getStoreSettings({ skipInit: isUntrustedFetchSiteRequest(getRequest()) }),
  }));

export const addStoreCurrencies = createServerFn({ method: "POST" })
  .validator((data: unknown) => parseInput(addStoreCurrenciesInputSchema, data))
  .middleware([productAdminMiddleware])
  .handler(async ({ data: input }) => {
    // A rejected precondition is a client error the caller already
    // renders. Letting the ZodError escape the validator instead would
    // reach the browser as an opaque 500 with the reason stripped.
    if (!input.success) return input;
    const data = input.data;

    try {
      await currencyDal.addSupported(
        [...new Set(data.codes)],
        data.taxInclusiveCodes,
      );
      return {
        success: true,
        message: `${data.codes.length} currencies added`,
      };
    } catch (error) {
      return {
        success: false,
        message:
          error instanceof Error ? error.message : "Failed to add currencies",
      };
    }
  });

export const removeStoreCurrency = createServerFn({ method: "POST" })
  .validator((data: unknown) => parseInput(storeCurrencyCodeInputSchema, data))
  .middleware([productAdminMiddleware])
  .handler(async ({ data: input }) => {
    // A rejected precondition is a client error the caller already
    // renders. Letting the ZodError escape the validator instead would
    // reach the browser as an opaque 500 with the reason stripped.
    if (!input.success) return input;
    const data = input.data;

    try {
      await currencyDal.removeSupported(data.code);
      return { success: true, message: "Currency removed" };
    } catch (error) {
      return {
        success: false,
        message:
          error instanceof Error ? error.message : "Failed to remove currency",
      };
    }
  });

const parseCurrencyCodesFormData = (data: unknown) => {
  if (!(data instanceof FormData)) return data;
  const value = data.get("codes");
  if (typeof value !== "string") return { codes: [] };
  try {
    return { codes: JSON.parse(value) as unknown };
  } catch {
    return { codes: [] };
  }
};

export const removeStoreCurrencies = createServerFn({ method: "POST" })
  .validator((data: unknown) => parseInput(removeStoreCurrenciesInputSchema, parseCurrencyCodesFormData(data)))
  .middleware([productAdminMiddleware])
  .handler(async ({ data: input }) => {
    // A rejected precondition is a client error the caller already
    // renders. Letting the ZodError escape the validator instead would
    // reach the browser as an opaque 500 with the reason stripped.
    if (!input.success) return input;
    const data = input.data;

    try {
      await currencyDal.removeSupportedMany(data.codes);
      return {
        success: true,
        message: `${data.codes.length} currencies removed`,
      };
    } catch (error) {
      return {
        success: false,
        message:
          error instanceof Error
            ? error.message
            : "Failed to remove currencies",
      };
    }
  });

export const setDefaultStoreCurrency = createServerFn({ method: "POST" })
  .validator((data: unknown) => parseInput(storeCurrencyCodeInputSchema, data))
  .middleware([productAdminMiddleware])
  .handler(async ({ data: input }) => {
    // A rejected precondition is a client error the caller already
    // renders. Letting the ZodError escape the validator instead would
    // reach the browser as an opaque 500 with the reason stripped.
    if (!input.success) return input;
    const data = input.data;

    try {
      await currencyDal.setDefault(data.code);
      return { success: true, message: "Default currency updated" };
    } catch (error) {
      return {
        success: false,
        message:
          error instanceof Error
            ? error.message
            : "Failed to update default currency",
      };
    }
  });

export const updateStoreCurrency = createServerFn({ method: "POST" })
  .validator((data: unknown) => parseInput(updateStoreCurrencyInputSchema, data))
  .middleware([productAdminMiddleware])
  .handler(async ({ data: input }) => {
    // A rejected precondition is a client error the caller already
    // renders. Letting the ZodError escape the validator instead would
    // reach the browser as an opaque 500 with the reason stripped.
    if (!input.success) return input;
    const data = input.data;

    try {
      await currencyDal.setTaxInclusive(data.code, data.isTaxInclusive);
      return { success: true, message: "Currency settings updated" };
    } catch (error) {
      return {
        success: false,
        message:
          error instanceof Error
            ? error.message
            : "Failed to update currency settings",
      };
    }
  });

const parseStoreGeneralFormData = (data: unknown) => {
  if (!(data instanceof FormData)) return data;
  return {
    name: data.get("name"),
    defaultCurrencyCode: data.get("defaultCurrencyCode"),
    defaultSalesChannelId: data.get("defaultSalesChannelId"),
    // An unticked switch is not in the form at all.
    commerceEnabled: data.get("commerceEnabled") === "on",
  };
};

export const updateStoreGeneral = createServerFn({ method: "POST" })
  .validator((data: unknown) => parseInput(updateStoreGeneralInputSchema, parseStoreGeneralFormData(data)))
  .middleware([productAdminMiddleware])
  .handler(async ({ data: input }) => {
    // A rejected precondition is a client error the caller already
    // renders. Letting the ZodError escape the validator instead would
    // reach the browser as an opaque 500 with the reason stripped.
    if (!input.success) return input;
    const data = input.data;

    try {
      await currencyDal.updateStoreGeneral(data);
      return { success: true, message: "Store details updated" };
    } catch (error) {
      return {
        success: false,
        message:
          error instanceof Error
            ? error.message
            : "Failed to update store details",
      };
    }
  });
