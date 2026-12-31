import { createSurface } from "@/components/dialog/create-surface";
import { DialogFooterActions } from "@/components/dialog/dialog-footer-actions";
import { RouteFullscreenSurface } from "@/components/dialog/route-fullscreen-surface";
import { useCloseOnEscape } from "@/components/dialog/route-modal-close";
import { FieldsRenderer } from "@/components/form/fields-renderer";
import { Skeleton } from "@/components/ui/skeleton";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { getCountryCatalog } from "@/lib/region/countries";
import type { SiteFramework, SiteSource } from "@/lib/store-setup/store-setup";
import { cn } from "@/lib/utils";
import type { FormField, FormFieldValue } from "@/lib/validations/form";
import {
  finishStoreSetup,
  leaveStoreSetup,
} from "@/server/store-setup/store-setup.serverFn";
import { currencyQueries } from "@queries/currency.queries";
import { regionQueries } from "@queries/region.queries";
import { storeSetupQueries } from "@queries/store-setup.queries";
import type { ImportedSource, SourceImportStatus } from "./setup-source-import";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import countryToCurrency from "country-to-currency";
import { CheckCircle2, CircleDashed } from "lucide-react";
import { lazy, Suspense, useCallback, useMemo, useState } from "react";
import type { IconType } from "react-icons";
import { SiAstro, SiTanstack } from "react-icons/si";
import { toast } from "sonner";

// Only for a site that is imported: it brings the ZIP reader and the checks.
const SetupSourceImport = lazy(() => import("./setup-source-import"));

const STEPS = ["Site", "Commerce"] as const;

type Draft = {
  name: string;
  siteSource: SiteSource;
  siteFramework: SiteFramework;
  commerceEnabled: boolean;
  /** Null once cleared; until touched, the country's, then the store's own. */
  currencyCode?: string | null;
  countryCode: string | null;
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
  icon: IconType;
  description: string;
}[] = [
  {
    value: "tanstack-start",
    label: "TanStack Start",
    icon: SiTanstack,
    description: "One React app: pages share the cart, sign-in and filters.",
  },
  {
    value: "astro",
    label: "Astro",
    icon: SiAstro,
    description:
      "Little JavaScript: only parts such as the cart run it. The template is not ready yet; your choice is saved.",
  },
];

/** Empty for a place the list does not know. */
const currencyOf = (iso2: string): string =>
  Object.entries(countryToCurrency).find(
    ([country]) => country === iso2.toUpperCase(),
  )?.[1] ?? "";

const first = (value: FormFieldValue | File[]) =>
  Array.isArray(value) && typeof value[0] === "string" ? value[0] : null;

/** The first questions, once, after the first administrator registers. */
export default function SetupGuide() {
  const queryClient = useQueryClient();
  const [step, setStep] = useState<0 | 1>(0);
  const [pending, setPending] = useState(false);
  const [showIssues, setShowIssues] = useState(false);
  const [draft, setDraft] = useState<Draft>({
    name: "",
    siteSource: "template",
    siteFramework: "tanstack-start",
    commerceEnabled: true,
    countryCode: null,
  });
  const [importStatus, setImportStatus] = useState<SourceImportStatus>("empty");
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

  const local = draft.countryCode
    ? currencyOf(draft.countryCode).toLowerCase()
    : null;
  const suggested =
    available?.success && available.data.some(({ code }) => code === local)
      ? local
      : store?.success
        ? (store.data.supportedCurrencies.find((entry) => entry.isDefault)
            ?.code ?? null)
        : null;
  const currencyCode =
    draft.currencyCode === undefined ? suggested : draft.currencyCode;

  const close = useCallback(() => {
    if (pending || importStatus === "busy") return;
    // Closed at once; the store only has to remember not to open it again.
    queryClient.setQueryData(storeSetupQueries.current().queryKey, (current) =>
      current?.success
        ? { ...current, data: { ...current.data, stage: "checklist" as const } }
        : current,
    );
    void leaveStoreSetup({ data: { stage: "guide" } })
      .then((result) => {
        if (!result.success) toast.error(result.message);
      })
      .catch(() => toast.error("Could not save that you closed the guide"));
  }, [pending, importStatus, queryClient]);
  useCloseOnEscape(close);

  const nameMissing = draft.name.trim() === "";
  const goTo = (next: 0 | 1) => {
    if (next === 1 && nameMissing) {
      setShowIssues(true);
      return;
    }
    if (next === 1 && draft.siteSource === "import") {
      if (importStatus === "busy") return;
      if (importStatus === "ready") {
        toast.error("Upload the files you chose, or remove them", {
          position: "top-center",
        });
        return;
      }
    }
    setShowIssues(false);
    setStep(next);
  };

  const submit = async () => {
    if (nameMissing) {
      setShowIssues(true);
      setStep(0);
      return;
    }
    if (draft.commerceEnabled && (!currencyCode || !draft.countryCode)) {
      setShowIssues(true);
      return;
    }
    setPending(true);
    try {
      const { name, siteSource, siteFramework } = draft;
      const result = await finishStoreSetup({
        data: draft.commerceEnabled
          ? {
              name,
              siteSource,
              siteFramework,
              commerceEnabled: true,
              currencyCode,
              countryCode: draft.countryCode,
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
        return { ...current, currencyCode: first(value) };
      }
      if (name === "countryCode") {
        return { ...current, countryCode: first(value) };
      }
      return current;
    });
  };

  const siteFields: FormField[] = [
    {
      type: "input",
      name: "name",
      label: "Site name",
      value: draft.name,
      required: true,
      autoFocus: true,
      error: showIssues && nameMissing ? "Site name is required" : undefined,
    },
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
            label: "Good to know",
            description:
              "Both can run a shop or a content site. The site's code is written in the one you choose, so it is hard to change later.",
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
            name: "countryCode",
            label: "Country you sell to",
            description:
              "Saved as your first Region. Add more in Settings > Regions.",
            choices: countries,
            maxSelected: 1,
            searchPlaceholder: "Search countries",
            value: draft.countryCode ? [draft.countryCode] : [],
            error:
              showIssues && !draft.countryCode ? "Choose a country" : undefined,
          },
          {
            type: "option-values",
            name: "currencyCode",
            label: "Currency",
            description: "Follows the country. Choose another if you need to.",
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
        ] satisfies FormField[])
      : []),
  ];

  const isLastStep = step === 1;
  return (
    <Tabs
      value={String(step)}
      onValueChange={(value) => goTo(value === "1" ? 1 : 0)}
      className="contents"
    >
      <RouteFullscreenSurface
        label="Set up your site"
        onClose={close}
        bodyClassName="overflow-y-auto"
        headerLeading={
          <TabsList variant="wizard" aria-label="Setup steps">
            {STEPS.map((label, index) => {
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
            isLoading={pending || importStatus === "busy"}
            onCancel={close}
            submitLabel={isLastStep ? "Finish" : "Continue"}
            onSubmit={isLastStep ? () => void submit() : () => goTo(1)}
          />
        }
      >
        {STEPS.map((label, index) => (
          <TabsContent key={label} value={String(index)} className="m-0 h-full">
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
                  />
                </Suspense>
              ) : null}
            </div>
          </TabsContent>
        ))}
      </RouteFullscreenSurface>
    </Tabs>
  );
}
