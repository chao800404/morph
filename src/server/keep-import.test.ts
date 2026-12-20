// @vitest-environment node
import { describe, expect, it, vi } from "vitest";
import { keepImport } from "./keep-import";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("keepImport", () => {
  it("loads nothing until it is first called", () => {
    const load = vi.fn(async () => ({ value: 1 }));
    keepImport(load);
    expect(load).not.toHaveBeenCalled();
  });

  it("loads once and keeps the resolved module without reusing the same promise", async () => {
    const module = { value: 1 };
    const load = vi.fn(async () => module);
    const get = keepImport(load);
    const first = get();
    expect(await first).toBe(module);
    const second = get();
    expect(second).not.toBe(first);
    expect(await second).toBe(module);
    expect(load).toHaveBeenCalledTimes(1);
  });

  it("does not share a pending load across concurrent callers when the first never settles", async () => {
    const canceled = deferred<{ value: number }>();
    const recovered = { value: 2 };
    const load = vi
      .fn<() => Promise<{ value: number }>>()
      .mockReturnValueOnce(canceled.promise)
      .mockResolvedValueOnce(recovered);
    const get = keepImport(load);

    // Simulate a canceled workerd request whose pending load never settles.
    void get();
    const second = await get();
    expect(second).toBe(recovered);
    expect(load).toHaveBeenCalledTimes(2);

    // Once resolved, later callers reuse the kept module without loading again.
    expect(await get()).toBe(recovered);
    expect(load).toHaveBeenCalledTimes(2);
  });

  it("does not keep a failed load, so the next call tries again", async () => {
    const load = vi
      .fn<() => Promise<{ value: number }>>()
      .mockRejectedValueOnce(new Error("unavailable"))
      .mockResolvedValueOnce({ value: 3 });
    const get = keepImport(load);
    await expect(get()).rejects.toThrow("unavailable");
    await expect(get()).resolves.toEqual({ value: 3 });
    expect(load).toHaveBeenCalledTimes(2);
  });

  it("isolates a failed concurrent load from other callers and recovers", async () => {
    const pending = deferred<{ value: number }>();
    const recovered = { value: 4 };
    const load = vi
      .fn<() => Promise<{ value: number }>>()
      .mockReturnValueOnce(pending.promise)
      .mockResolvedValueOnce(recovered);
    const get = keepImport(load);
    const first = get();
    const second = get();
    pending.reject(new Error("unavailable"));
    await expect(first).rejects.toThrow("unavailable");
    await expect(second).resolves.toBe(recovered);
    await expect(get()).resolves.toBe(recovered);
    expect(load).toHaveBeenCalledTimes(2);
  });

  it("keeps the retry's module once an earlier load has failed", async () => {
    const older = deferred<{ value: number }>();
    const newer = deferred<{ value: number }>();
    const load = vi
      .fn<() => Promise<{ value: number }>>()
      .mockReturnValueOnce(older.promise)
      .mockReturnValueOnce(newer.promise)
      .mockResolvedValue({ value: 99 });
    const get = keepImport(load);

    const first = get();
    older.reject(new Error("unavailable"));
    await expect(first).rejects.toThrow("unavailable");
    const second = get();
    newer.resolve({ value: 5 });
    await expect(second).resolves.toEqual({ value: 5 });

    // The newer resolved module is the one kept; nothing loads again.
    await expect(get()).resolves.toEqual({ value: 5 });
    expect(load).toHaveBeenCalledTimes(2);
  });
});
