// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { watchStylesheets } from "./stylesheet-watch";

const sheetOf = (link: HTMLLinkElement, sheet: unknown) =>
  Object.defineProperty(link, "sheet", { value: sheet, configurable: true });
function addLink(rel = "stylesheet") {
  const link = document.createElement("link");
  link.rel = rel;
  sheetOf(link, null);
  document.head.appendChild(link);
  return link;
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  vi.useRealTimers();
  document.head.replaceChildren();
});

it("waits for a stylesheet put in place of another, and says when it is in", () => {
  const settled = vi.fn();
  const watch = watchStylesheets(settled);
  expect(watch.isWaiting()).toBe(false);
  const one = addLink();
  const other = addLink();
  expect(watch.isWaiting()).toBe(true);
  sheetOf(one, {});
  one.dispatchEvent(new Event("load"));
  expect(settled).not.toHaveBeenCalled();
  sheetOf(other, {});
  other.dispatchEvent(new Event("load"));
  expect(settled).toHaveBeenCalledTimes(1);
  expect(watch.isWaiting()).toBe(false);
  watch.dispose();
});

it("does not wait for one that failed, or that is not applied", () => {
  const settled = vi.fn();
  const watch = watchStylesheets(settled);
  addLink("alternate stylesheet");
  addLink("preload");
  expect(watch.isWaiting()).toBe(false);
  const link = addLink();
  expect(watch.isWaiting()).toBe(true);
  link.dispatchEvent(new Event("error"));
  expect(settled).toHaveBeenCalledTimes(1);
  expect(watch.isWaiting()).toBe(false);
  watch.dispose();
});

it("goes on without one that never answers", () => {
  const settled = vi.fn();
  const watch = watchStylesheets(settled);
  addLink();
  expect(watch.isWaiting()).toBe(true);
  vi.advanceTimersByTime(3_000);
  expect(settled).toHaveBeenCalledTimes(1);
  expect(watch.isWaiting()).toBe(false);
  watch.dispose();
});

it("waits for a later one also after one that never answers", () => {
  const settled = vi.fn();
  const watch = watchStylesheets(settled);
  addLink();
  expect(watch.isWaiting()).toBe(true);
  vi.advanceTimersByTime(3_000);
  expect(watch.isWaiting()).toBe(false);
  const later = addLink();
  expect(watch.isWaiting()).toBe(true);
  sheetOf(later, {});
  later.dispatchEvent(new Event("load"));
  expect(settled).toHaveBeenCalledTimes(2);
  expect(watch.isWaiting()).toBe(false);
  watch.dispose();
});

it("gives a stylesheet that comes later its own time", () => {
  const settled = vi.fn();
  const watch = watchStylesheets(settled);
  addLink();
  watch.isWaiting();
  vi.advanceTimersByTime(2_000);
  addLink();
  watch.isWaiting();
  vi.advanceTimersByTime(1_500);
  expect(settled).not.toHaveBeenCalled();
  vi.advanceTimersByTime(1_500);
  expect(settled).toHaveBeenCalledTimes(1);
  watch.dispose();
});
