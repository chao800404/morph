import { createSurface } from "@/components/dialog/create-surface";
import { UploadFileRow } from "@/components/upload/upload-file-row";
import { DialogFooterActions } from "@/components/dialog/dialog-footer-actions";
import { RouteFullscreenSurface } from "@/components/dialog/route-fullscreen-surface";
import { useCloseOnEscape } from "@/components/dialog/route-modal-close";
import { FieldsRenderer } from "@/components/form/fields-renderer";
import { Skeleton } from "@/components/ui/skeleton";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import {
  countriesByCurrency,
  countryCurrency,
} from "@/lib/region/country-currency";
import { getCountryCatalog } from "@/lib/region/countries";
import { suggestedTaxRate } from "@/lib/tax/suggested-tax-rate";
import type { SiteFramework, SiteSource } from "@/lib/store-setup/store-setup";
import { cn } from "@/lib/utils";
import type { FormField, FormFieldValue } from "@/lib/validations/form";
import {
  chooseSite,
  finishStoreSetup,
  leaveStoreSetup,
} from "@/server/store-setup/store-setup.serverFn";
import { currencyQueries } from "@queries/currency.queries";
import { regionQueries } from "@queries/region.queries";
import { storeSetupQueries } from "@queries/store-setup.queries";
import { SetupTaxes, taxRateOf, type TaxDraft } from "./setup-taxes";
import type { ImportedSource, SourceImportStatus } from "./setup-source-import";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { CheckCircle2, CircleDashed } from "lucide-react";
import { lazy, Suspense, useCallback, useMemo, useRef, useState } from "react";
import { toast } from "sonner";

// Only for a site that is imported: it brings the ZIP reader and the checks.
const SetupSourceImport = lazy(() => import("./setup-source-import"));

const STEPS = ["Site", "Commerce"] as const;

type Draft = {
  name: string;
  siteSource: SiteSource;
  siteFramework: SiteFramework;
  commerceEnabled: boolean;
  /** Where the store is. Not saved: it fills in the answers below. */
  storeCountry: string | null;
  /** Null once cleared; until touched, the store's own country's. */
  currencyCode?: string | null;
  countryCodes: string[];
  localCurrencies: boolean;
  taxes: TaxDraft;
};

const SOURCES: { value: SiteSource; label: string; description: string }[] = [
  {
    value: "template",
    label: "Start from the Morph template",
    description: "A ready site you change in the visual editor.",
  },
  {
    value: "import",
    label: "Import my own code",
    description:
      "An Astro or TanStack Start site. Other frameworks do not work yet.",
  },
  {
    value: "api",
    label: "Use the API only",
    description:
      "Your site lives elsewhere and reads products and orders through the Admin API. Pages and articles are not in it yet.",
  },
];

const FRAMEWORKS: {
  value: SiteFramework;
  label: string;
  icon: SiteFramework;
  /** Shown below the tiles for the one that is chosen. */
  about: string;
}[] = [
  {
    value: "tanstack-start",
    label: "TanStack Start",
    icon: "tanstack-start",
    about: "One React app: pages share the cart, sign-in and filters.",
  },
  {
    value: "astro",
    label: "Astro",
    icon: "astro",
    about:
      "Pages send little JavaScript; only parts such as the cart run it. The Morph template for Astro is not ready yet, and your choice is saved.",
  },
];

const strings = (value: FormFieldValue | File[]) =>
  Array.isArray(value)
    ? value.filter((entry) => typeof entry === "string")
    : [];

/**
 * The first questions, once, after the first administrator registers. With
 * `siteOnly`, just where the site comes from: its front end was deleted.
 */
export default function SetupGuide({
  siteOnly = false,
}: {
  siteOnly?: boolean;
}) {
  const queryClient = useQueryClient();
  const [step, setStep] = useState<0 | 1>(0);
  const [pending, setPending] = useState(false);
  const [showIssues, setShowIssues] = useState(false);
  const [draft, setDraft] = useState<Draft>({
    name: "",
    siteSource: "template",
    siteFramework: "tanstack-start",
    commerceEnabled: true,
    storeCountry: null,
    countryCodes: [],
    localCurrencies: false,
    taxes: {},
  });
  const [importStatus, setImportStatus] = useState<SourceImportStatus | null>(
    null,
  );
  const upload = useRef<(() => Promise<boolean>) | null>(null);
  const reading = importStatus?.state === "busy";
  const [imported, setImported] = useState<ImportedSource | null>(null);
  const store = useQuery(currencyQueries.store()).data;
  const available = useQuery(currencyQueries.available()).data;
  const countries = useMemo(
    () =>
      getCountryCatalog().map((country) => ({
        id: country.iso2,
        value: country.name,
      })),
    [],
  );

  const local = draft.storeCountry ? countryCurrency(draft.storeCountry) : null;
  const suggested =
    available?.success && available.data.some(({ code }) => code === local)
      ? local
      : store?.success
        ? (store.data.supportedCurrencies.find((entry) => entry.isDefault)
            ?.code ?? null)
        : null;
  const currencyCode =
    draft.currencyCode === undefined ? suggested : draft.currencyCode;
  /** What the countries pay in at home, when it is not all the store's. */
  const localCodes = currencyCode
    ? [...countriesByCurrency(draft.countryCodes, currencyCode, true).keys()]
    : [];
  const foreign = localCodes.some((code) => code !== currencyCode);
  /** A country taken out of the list keeps what was typed, and is not sent. */
  const taxes = draft.countryCodes.flatMap((countryCode) => {
    const typed = draft.taxes[countryCode];
    return typed === undefined
      ? []
      : [
          {
            countryCode,
            name: suggestedTaxRate(countryCode).name,
            rate: taxRateOf(typed.rate),
            includedInPrice: typed.includedInPrice,
          },
        ];
  });

  const close = useCallback(() => {
    if (pending || reading) return;
    // Closed at once; the store only has to remember not to open it again.
    queryClient.setQueryData(storeSetupQueries.current().queryKey, (current) =>
      current?.success
        ? { ...current, data: { ...current.data, stage: "checklist" as const } }
        : current,
    );
    void leaveStoreSetup({ data: { stage: siteOnly ? "site" : "guide" } })
      .then((result) => {
        if (!result.success) toast.error(result.message);
      })
      .catch(() => toast.error("Could not save that you closed the guide"));
  }, [pending, reading, queryClient, siteOnly]);
  useCloseOnEscape(close);

  const nameMissing = !siteOnly && draft.name.trim() === "";
  const filesRefused = () => {
    if (draft.siteSource !== "import" || importStatus?.state !== "blocked") {
      return false;
    }
    toast.error("Fix the files you chose, or remove them", {
      position: "top-center",
    });
    return true;
  };
  const goTo = (next: 0 | 1) => {
    if (pending || reading) return;
    if (next === 1 && nameMissing) {
      setShowIssues(true);
      return;
    }
    if (next === 1 && filesRefused()) return;
    setShowIssues(false);
    setStep(next);
  };

  const submit = async () => {
    if (nameMissing) {
      setShowIssues(true);
      setStep(0);
      return;
    }
    if (siteOnly && filesRefused()) return;
    const rated = taxes.flatMap(({ rate, ...tax }) =>
      rate === null ? [] : [{ ...tax, rate }],
    );
    if (
      !siteOnly &&
      draft.commerceEnabled &&
      (!draft.storeCountry ||
        !currencyCode ||
        draft.countryCodes.length === 0 ||
        rated.length < taxes.length)
    ) {
      setShowIssues(true);
      return;
    }
    setPending(true);
    try {
      const { name, siteSource, siteFramework } = draft;
      // First, while the guide is still open to say what went wrong. Once
      // uploaded, another try only saves the answers.
      if (siteSource === "import" && importStatus?.state === "ready") {
        if (!(await upload.current?.())) {
          toast.error("Your site could not be uploaded", {
            position: "top-center",
          });
          setStep(0);
          return;
        }
      }
      const result = siteOnly
        ? await chooseSite({ data: { siteSource, siteFramework } })
        : await finishStoreSetup({
            data: draft.commerceEnabled
              ? {
                  name,
                  siteSource,
                  siteFramework,
                  commerceEnabled: true,
                  currencyCode,
                  countryCodes: draft.countryCodes,
                  localCurrencies: foreign && draft.localCurrencies,
                  taxes: rated,
                }
              : { name, siteSource, siteFramework, commerceEnabled: false },
          });
      if (!result.success) {
        toast.error(result.message, { position: "top-center" });
        return;
      }
      void queryClient.invalidateQueries({ queryKey: currencyQueries.all() });
      void queryClient.invalidateQueries({ queryKey: regionQueries.all() });
      await queryClient.invalidateQueries({
        queryKey: storeSetupQueries.all(),
      });
      toast.success(result.message, { position: "top-center" });
    } catch {
      toast.error("The setup could not be saved. Try again.", {
        position: "top-center",
      });
    } finally {
      setPending(false);
    }
  };

  const change = (name: string, value: FormFieldValue | File[]) => {
    setDraft((current) => {
      if (name === "name" && typeof value === "string") {
        return { ...current, name: value };
      }
      if (name === "siteSource") {
        const source = SOURCES.find((entry) => entry.value === value);
        return source ? { ...current, siteSource: source.value } : current;
      }
      if (name === "siteFramework") {
        const framework = FRAMEWORKS.find((entry) => entry.value === value);
        return framework
          ? { ...current, siteFramework: framework.value }
          : current;
      }
      if (name === "commerceEnabled" && typeof value === "boolean") {
        return { ...current, commerceEnabled: value };
      }
      if (name === "currencyCode") {
        return { ...current, currencyCode: strings(value)[0] ?? null };
      }
      if (name === "storeCountry") {
        const storeCountry = strings(value)[0] ?? null;
        // It sells at home; a corrected home takes the place of the last one.
        const sold = new Set(current.countryCodes);
        if (current.storeCountry) sold.delete(current.storeCountry);
        if (storeCountry) sold.add(storeCountry);
        return {
          ...current,
          storeCountry,
          currencyCode: undefined,
          countryCodes: countries
            .map(({ id }) => id)
            .filter((code) => sold.has(code)),
        };
      }
      if (name === "countryCodes") {
        return { ...current, countryCodes: strings(value) };
      }
      if (name === "localCurrencies" && typeof value === "boolean") {
        return { ...current, localCurrencies: value };
      }
      return current;
    });
  };

  const siteFields: FormField[] = [
    ...(siteOnly
      ? []
      : ([
          {
            type: "input",
            name: "name",
            label: "Site name",
            value: draft.name,
            required: true,
            autoFocus: true,
            error:
              showIssues && nameMissing ? "Site name is required" : undefined,
          },
        ] satisfies FormField[])),
    {
      type: "choice-cards",
      name: "siteSource",
      label: "Where does your site come from?",
      value: draft.siteSource,
      options: SOURCES,
    },
    ...(draft.siteSource === "template"
      ? ([
          {
            type: "choice-cards",
            name: "siteFramework",
            label: "Framework",
            value: draft.siteFramework,
            options: FRAMEWORKS,
          },
          {
            type: "tip",
            name: "siteFrameworkTip",
            label: FRAMEWORKS.find(
              (entry) => entry.value === draft.siteFramework,
            )?.label,
            description: `${
              FRAMEWORKS.find((entry) => entry.value === draft.siteFramework)
                ?.about
            } Both can run a shop or a content site. It is hard to change later.`,
          },
        ] satisfies FormField[])
      : []),
  ];
  const commerceFields: FormField[] = [
    {
      type: "switch",
      name: "commerceEnabled",
      label: "Sell products",
      description:
        "Turn this off for a site without a shop: the menus for products, orders, promotions, shipping and taxes are hidden. You can turn it on again in Settings > Store.",
      value: draft.commerceEnabled,
    },
    ...(draft.commerceEnabled
      ? ([
          {
            type: "option-values",
            name: "storeCountry",
            label: "Store location",
            description:
              "The country your business is in. It sets the currency and the first country you sell to.",
            choices: countries,
            maxSelected: 1,
            searchPlaceholder: "Search countries",
            value: draft.storeCountry ? [draft.storeCountry] : [],
            error:
              showIssues && !draft.storeCountry
                ? "Choose where your store is"
                : undefined,
          },
          {
            type: "option-values",
            name: "countryCodes",
            label: "Countries you sell to",
            description:
              "Saved as your Regions. Change them in Settings > Regions.",
            choices: countries,
            searchPlaceholder: "Search countries",
            value: draft.countryCodes,
            error:
              showIssues && draft.countryCodes.length === 0
                ? "Choose a country"
                : undefined,
          },
          {
            type: "option-values",
            name: "currencyCode",
            label: "Store currency",
            description:
              "Your main currency. It follows your store location, and comes first when you set prices and create orders.",
            choices: available?.success
              ? available.data.map((currency) => ({
                  id: currency.code,
                  value: `${currency.code.toUpperCase()} — ${currency.name}`,
                }))
              : [],
            maxSelected: 1,
            searchPlaceholder: "Search currencies",
            value: currencyCode ? [currencyCode] : [],
            error:
              showIssues && !currencyCode ? "Choose a currency" : undefined,
          },
          ...(foreign && currencyCode
            ? ([
                {
                  type: "switch",
                  name: "localCurrencies",
                  label: "Sell in each country's own currency",
                  description: draft.localCurrencies
                    ? `Customers pay in ${localCodes
                        .map((code) => code.toUpperCase())
                        .join(
                          ", ",
                        )}. Set the prices of each product in each of them: they are not converted.`
                    : `Off: customers in every country pay in ${currencyCode.toUpperCase()}.`,
                  value: draft.localCurrencies,
                },
              ] satisfies FormField[])
            : []),
        ] satisfies FormField[])
      : []),
  ];

  const steps = siteOnly ? STEPS.slice(0, 1) : STEPS;
  const isLastStep = step === steps.length - 1;
  return (
    <Tabs
      value={String(step)}
      onValueChange={(value) => goTo(value === "1" ? 1 : 0)}
      className="contents"
    >
      <RouteFullscreenSurface
        label={siteOnly ? "Choose your new site" : "Set up your site"}
        onClose={close}
        bodyClassName="overflow-y-auto"
        headerLeading={
          <TabsList variant="wizard" aria-label="Setup steps">
            {steps.map((label, index) => {
              const isActive = index === step;
              return (
                <TabsTrigger
                  key={label}
                  value={String(index)}
                  variant="wizard"
                  aria-current={isActive ? "step" : undefined}
                >
                  {index < step ? (
                    <CheckCircle2 className="size-4 text-emerald-500 dark:text-emerald-400" />
                  ) : (
                    <CircleDashed
                      className={cn("size-4", isActive && "text-primary")}
                    />
                  )}
                  <span>{label}</span>
                </TabsTrigger>
              );
            })}
          </TabsList>
        }
        footer={
          <DialogFooterActions
            isSheet={false}
            isLoading={pending || reading}
            onCancel={close}
            submitLabel={isLastStep ? "Finish" : "Continue"}
            onSubmit={isLastStep ? () => void submit() : () => goTo(1)}
          />
        }
      >
        {steps.map((label, index) => (
          <TabsContent
            key={label}
            value={String(index)}
            // Kept while the next step is open: it holds the chosen files.
            forceMount={index === 0 ? true : undefined}
            className="m-0 h-full data-[state=inactive]:hidden"
          >
            <div
              className={cn(
                createSurface.content,
                "flex w-full flex-col gap-8",
              )}
            >
              <h2 className="text-lg font-medium text-foreground">{label}</h2>
              <FieldsRenderer
                fields={index === 0 ? siteFields : commerceFields}
                className="grid-cols-1"
                onChange={change}
              />
              {index === 0 && draft.siteSource === "import" ? (
                <Suspense fallback={<Skeleton className="h-40 w-full" />}>
                  <SetupSourceImport
                    imported={imported}
                    onImported={setImported}
                    onStatus={setImportStatus}
                    upload={upload}
                  />
                </Suspense>
              ) : null}
              {index === 1 &&
              draft.commerceEnabled &&
              draft.countryCodes.length > 0 ? (
                <SetupTaxes
                  countryCodes={draft.countryCodes}
                  taxes={draft.taxes}
                  onTaxes={(next) =>
                    setDraft((current) => ({ ...current, taxes: next }))
                  }
                  showIssues={showIssues}
                />
              ) : null}
              {index === 1 && pending && reading ? (
                <UploadFileRow
                  name={importStatus.name}
                  detail={importStatus.progress}
                  status="busy"
                />
              ) : null}
            </div>
          </TabsContent>
        ))}
      </RouteFullscreenSurface>
    </Tabs>
  );
}
