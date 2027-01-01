import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const { chooseSite, finish, leave, upload } = vi.hoisted(() => ({
  chooseSite: vi.fn(),
  upload: vi.fn(),
  finish: vi.fn(),
  leave: vi.fn(),
}));
vi.mock("@/server/store-setup/store-setup.serverFn", () => ({
  chooseSite,
  finishStoreSetup: finish,
  leaveStoreSetup: leave,
  getStoreSetup: vi.fn(),
  getSetupTasks: vi.fn(),
}));
vi.mock("@queries/currency.queries", () => ({
  currencyQueries: {
    all: () => ["currency"],
    store: () => ({
      queryKey: ["currency", "store"],
      queryFn: async () => ({
        success: true,
        data: { supportedCurrencies: [{ code: "twd", isDefault: true }] },
      }),
    }),
    available: () => ({
      queryKey: ["currency", "available"],
      queryFn: async () => ({
        success: true,
        data: [
          { code: "twd", name: "New Taiwan Dollar" },
          { code: "jpy", name: "Japanese Yen" },
        ],
      }),
    }),
  },
}));
vi.mock("@queries/region.queries", () => ({
  regionQueries: { all: () => ["regions"] },
}));

// Its own test covers the upload; here only what the guide does with it.
vi.mock("./setup-source-import", () => ({
  default: function Files({
    onStatus,
    upload: slot,
  }: {
    onStatus: (status: object) => void;
    upload: { current: unknown };
  }) {
    slot.current = upload;
    const say = (state: string) => () =>
      onStatus({ state, name: "site.zip", progress: "" });
    return (
      <>
        <button onClick={say("ready")}>choose files</button>
        <button onClick={say("blocked")}>choose bad files</button>
        <button onClick={say("empty")}>remove files</button>
      </>
    );
  },
}));

import { storeSetupQueries } from "@queries/store-setup.queries";
import SetupGuide from "./setup-guide";

let root: Root;
let client: QueryClient;

const button = (name: string) =>
  [...document.querySelectorAll("button")].find(
    (entry) => entry.textContent?.trim() === name,
  )!;
const press = (element: Element) =>
  act(async () => {
    (element as HTMLElement).click();
  });
const typeName = (value: string) =>
  act(async () => {
    const input =
      document.querySelector<HTMLInputElement>('input[name="name"]')!;
    Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      "value",
    )!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });

beforeEach(async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  finish.mockReset().mockResolvedValue({ success: true, message: "Saved" });
  upload.mockReset().mockResolvedValue(true);
  leave.mockReset().mockResolvedValue({ success: true, message: "Closed" });
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  client.setQueryData(storeSetupQueries.current().queryKey, {
    success: true,
    message: "",
    data: {
      name: null,
      stage: "guide",
      siteSource: null,
      siteFramework: null,
      commerceEnabled: true,
    },
  });
  const host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  await act(async () =>
    root.render(
      <QueryClientProvider client={client}>
        <SetupGuide />
      </QueryClientProvider>,
    ),
  );
});
afterEach(async () => {
  await act(async () => root.unmount());
  document.body.innerHTML = "";
  vi.unstubAllGlobals();
});

const stage = () => {
  const current = client.getQueryData(storeSetupQueries.current().queryKey);
  return current?.success ? current.data.stage : null;
};

it("does not leave the first step without a site name", async () => {
  await press(button("Continue"));
  expect(document.body.textContent).toContain("Site name is required");
  expect(button("Finish")).toBeUndefined();
});

it("closes on Escape, and remembers it without saving any answer", async () => {
  await typeName("Half typed");
  await act(async () => {
    document.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
    );
  });
  expect(leave).toHaveBeenCalledWith({ data: { stage: "guide" } });
  expect(finish).not.toHaveBeenCalled();
  expect(stage()).toBe("checklist");
});

it("asks a shop for its country, and a site for nothing more", async () => {
  await typeName("Studio");
  await press(button("Continue"));
  await press(button("Finish"));
  expect(finish).not.toHaveBeenCalled();
  expect(document.body.textContent).toContain("Choose where your store is");
  expect(document.body.textContent).toContain("Choose a country");

  await press(document.querySelector('[role="switch"]')!);
  expect(document.body.textContent).not.toContain("Store location");
  expect(document.body.textContent).not.toContain("Countries you sell to");
  await press(button("Finish"));
  expect(finish).toHaveBeenCalledWith({
    data: {
      name: "Studio",
      siteSource: "template",
      siteFramework: "tanstack-start",
      commerceEnabled: false,
    },
  });
});

const card = (label: string) =>
  [...document.querySelectorAll('[role="radio"]')].find((entry) =>
    entry.textContent?.startsWith(label),
  );

it("lets the template's framework be chosen, for a shop as well", async () => {
  await typeName("Shop");
  await press(card("Import my own code")!);
  expect(card("Astro")).toBeUndefined();
  await press(card("Start from the Morph template")!);
  expect(document.body.textContent).not.toContain("not ready yet");
  await press(card("Astro")!);
  expect(document.body.textContent).toContain("not ready yet");
  await press(button("Continue"));
  expect(
    document.querySelector('[role="switch"]')!.getAttribute("aria-checked"),
  ).toBe("true");
  await press(document.querySelector('[role="switch"]')!);
  await press(button("Finish"));
  expect(finish.mock.calls[0]![0].data.siteFramework).toBe("astro");
});

it("stays open with the reason when the save is refused", async () => {
  finish.mockResolvedValue({ success: false, message: "No provider" });
  await typeName("Studio");
  await press(button("Continue"));
  await press(document.querySelector('[role="switch"]')!);
  await press(button("Finish"));
  expect(stage()).toBe("guide");
  expect(button("Finish").disabled).toBe(false);
});

const chosen = (field: string) =>
  document.querySelector<HTMLInputElement>(`input[name="${field}"]`)?.value;
const chosenCurrency = () => chosen("currencyCode");
const choose = async (field: string, option: string) => {
  const box = document
    .querySelector(`input[name="${field}"]`)!
    .parentElement!.querySelector('[role="combobox"]')!;
  await press(box);
  await press(
    [...document.querySelectorAll('[role="option"]')].find(
      (entry) => entry.textContent?.trim() === option,
    )!,
  );
  // A list that takes several stays open.
  if (box.getAttribute("aria-expanded") === "true") await press(box);
};

it("follows the store's location, and sells to several countries", async () => {
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  Element.prototype.scrollIntoView ??= () => undefined;
  await typeName("Shop");
  await press(button("Continue"));
  expect(chosenCurrency()).toBe('["twd"]');
  // Where it sells says nothing about the money it is run in.
  await choose("countryCodes", "United States");
  expect(chosenCurrency()).toBe('["twd"]');
  await choose("countryCodes", "United States");
  await choose("storeCountry", "Taiwan");
  expect(chosen("countryCodes")).toBe('["tw"]');
  // Corrected: Taiwan was only there as the store's own country.
  await choose("storeCountry", "Japan");
  expect(chosen("countryCodes")).toBe('["jp"]');
  expect(chosenCurrency()).toBe('["jpy"]');
  expect(document.body.textContent).not.toContain("own currency");
  await choose("countryCodes", "France");
  expect(chosenCurrency()).toBe('["jpy"]');
  expect(document.body.textContent).toContain("every country pay in JPY");
  const toggle = (label: string) =>
    [...document.querySelectorAll('[role="switch"], [role="checkbox"]')].find(
      (entry) =>
        (
          entry.getAttribute("aria-label") ??
          entry.closest("label")?.textContent
        )?.startsWith(label),
    )!;
  await press(document.querySelectorAll('[role="switch"]')[1]!);
  // Nowhere until it is turned on, and then from the country's own rate.
  const included = (country: string) =>
    toggle(`Tax included in prices in ${country}`);
  expect(included("Japan")).toBeUndefined();
  expect(document.body.textContent).not.toMatch(/VAT|A price of 100/);
  await press(toggle("Collect tax in Japan"));
  await press(toggle("Collect tax in France"));
  // What is usual there, and each country on its own.
  expect(included("Japan").getAttribute("aria-checked")).toBe("true");
  expect(document.body.textContent).not.toContain("at checkout");
  await press(included("France"));
  expect(document.body.textContent).toContain("becomes 120 at checkout");
  expect(document.body.textContent).toContain("stays 100, tax included");
  expect(included("Japan").getAttribute("aria-checked")).toBe("true");
  expect(document.body.textContent).toContain("pay in EUR, JPY");

  await choose("currencyCode", "TWD — New Taiwan Dollar");
  expect(chosenCurrency()).toBe('["twd"]');
  await press(button("Finish"));
  expect(finish.mock.calls[0]![0].data).toMatchObject({
    currencyCode: "twd",
    countryCodes: ["fr", "jp"],
    localCurrencies: true,
    taxes: [
      { countryCode: "fr", rate: 20, includedInPrice: false },
      { countryCode: "jp", rate: 10, includedInPrice: true },
    ],
  });
});

const importSite = async (files: string) => {
  await typeName("Shop");
  await press(card("Import my own code")!);
  await vi.waitFor(() => expect(button(files)).toBeDefined());
  await press(button(files));
  await press(button("Continue"));
};

it("uploads the chosen files with the last button, before it saves", async () => {
  await importSite("choose files");
  expect(upload).not.toHaveBeenCalled();
  await press(document.querySelector('[role="switch"]')!);
  await press(button("Finish"));
  expect(upload).toHaveBeenCalledOnce();
  expect(upload.mock.invocationCallOrder[0]).toBeLessThan(
    finish.mock.invocationCallOrder[0]!,
  );
});

it("goes back to the files, saving nothing, when the upload fails", async () => {
  upload.mockResolvedValue(false);
  await importSite("choose files");
  await press(document.querySelector('[role="switch"]')!);
  await press(button("Finish"));
  expect(finish).not.toHaveBeenCalled();
  expect(button("Continue")).toBeDefined();
});

it("does not go on with files that cannot be uploaded", async () => {
  await importSite("choose bad files");
  expect(button("Finish")).toBeUndefined();
  await press(button("remove files"));
  await press(button("Continue"));
  expect(button("Finish")).toBeDefined();
});

it("asks only where the new site comes from, after the last was deleted", async () => {
  await act(async () =>
    root.render(
      <QueryClientProvider client={client}>
        <SetupGuide siteOnly />
      </QueryClientProvider>,
    ),
  );
  expect(document.body.textContent).toContain(
    "Where does your site come from?",
  );
  expect(document.body.textContent).not.toContain("Site name");
  expect(document.body.textContent).not.toContain("Commerce");
  chooseSite.mockResolvedValue({ success: true, message: "Ready", data: null });
  await press(button("Finish"));
  expect(chooseSite).toHaveBeenCalledWith({
    data: { siteSource: "template", siteFramework: "tanstack-start" },
  });
  expect(finish).not.toHaveBeenCalled();
});
