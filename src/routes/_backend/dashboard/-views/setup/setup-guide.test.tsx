import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const { finish, leave } = vi.hoisted(() => ({
  finish: vi.fn(),
  leave: vi.fn(),
}));
vi.mock("@/server/store-setup/store-setup.serverFn", () => ({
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
  default: ({ onStatus }: { onStatus: (status: string) => void }) => (
    <>
      <button onClick={() => onStatus("ready")}>choose files</button>
      <button onClick={() => onStatus("empty")}>remove files</button>
    </>
  ),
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
  expect(document.body.textContent).toContain("Choose a country");

  await press(document.querySelector('[role="switch"]')!);
  expect(document.body.textContent).not.toContain("Country you sell to");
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
  await press(card("Astro")!);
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

const chosenCurrency = () =>
  document.querySelector<HTMLInputElement>('input[name="currencyCode"]')?.value;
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
  await press(box);
};

it("offers the country's currency, and keeps one chosen by hand", async () => {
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
  await choose("countryCode", "Japan");
  expect(chosenCurrency()).toBe('["jpy"]');

  await press(document.querySelector('[aria-label^="Remove JPY"]')!);
  expect(chosenCurrency()).toBe("[]");
  await choose("currencyCode", "TWD — New Taiwan Dollar");
  await press(document.querySelector('[aria-label="Remove Japan"]')!);
  await choose("countryCode", "Japan");
  expect(chosenCurrency()).toBe('["twd"]');
});

it("does not leave chosen files behind without uploading them", async () => {
  await typeName("Shop");
  await press(card("Import my own code")!);
  await vi.waitFor(() => expect(button("choose files")).toBeDefined());
  await press(button("choose files"));
  await press(button("Continue"));
  expect(button("Finish")).toBeUndefined();
  await press(button("remove files"));
  await press(button("Continue"));
  expect(button("Finish")).toBeDefined();
});
