import { describe, expect, it } from "vitest";
import {
  DeploymentLeaseLostError,
  withDeploymentLease,
  type DeploymentLeasePorts,
} from "./deployment-lease";

/** In-memory stand-in for the single conditional UPDATEs the DAL runs. */
function createLease(): DeploymentLeasePorts & { held: () => string | null } {
  let owner: string | null = null;
  let expires = 0;
  let phase: "preparing" | "switching" = "preparing";

  return {
    async acquire({ owner: next, expiresAt, now }) {
      if (owner !== null && !(phase === "preparing" && expires < now))
        return false;
      owner = next;
      expires = expiresAt;
      phase = "preparing";
      return true;
    },
    async beginSwitch({ owner: candidate }) {
      if (owner !== candidate || phase !== "preparing") return false;
      phase = "switching";
      return true;
    },
    async release({ owner: candidate }) {
      if (owner === candidate) {
        owner = null;
      }
    },
    held: () => owner,
  };
}

const deferred = () => {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
};

describe("withDeploymentLease", () => {
  it("runs the operation and hands the lease back", async () => {
    const lease = createLease();

    const result = await withDeploymentLease({
      storefrontId: "s1",
      owner: "a",
      ports: lease,
      operation: async () => "deployed",
    });

    expect(result).toEqual({ acquired: true, value: "deployed" });
    expect(lease.held()).toBeNull();
  });

  // A browser that closes its page cancels the request, and Cloudflare stops
  // whatever the request was doing unless it was told to finish: the release
  // was live, and its lock stayed (staging, 2026-12-23).
  it("is kept alive from the claim to the release", async () => {
    const lease = createLease();
    const kept: Promise<unknown>[] = [];
    const uploading = deferred();

    const running = withDeploymentLease({
      storefrontId: "s1",
      owner: "a",
      ports: {
        ...lease,
        acquire: async (args) => {
          expect(kept).toHaveLength(1);
          return lease.acquire(args);
        },
        keepAlive: (work) => kept.push(work),
      },
      operation: () => uploading.promise,
    });
    await Promise.resolve();
    expect(lease.held()).toBe("a");
    uploading.resolve();
    await kept[0];
    expect(lease.held()).toBeNull();
    await running;
  });

  it("does not make a failure of the operation an unhandled one", async () => {
    const lease = createLease();
    const kept: Promise<unknown>[] = [];
    await expect(
      withDeploymentLease({
        storefrontId: "s1",
        owner: "a",
        ports: { ...lease, keepAlive: (work) => kept.push(work) },
        operation: async () => {
          throw new Error("upload failed");
        },
      }),
    ).rejects.toThrow("upload failed");
    await expect(kept[0]).resolves.toBeUndefined();
    expect(lease.held()).toBeNull();
  });

  // The drift this exists to prevent: A claims the pointer and stalls
  // uploading, B passes its own CAS on the value A just wrote and deploys, then
  // A's upload lands. The pointer names B's release, the Worker runs A's.
  it("keeps a second deployment out while the first is still uploading", async () => {
    const lease = createLease();
    const uploading = deferred();
    const deployed: string[] = [];

    const first = withDeploymentLease({
      storefrontId: "s1",
      owner: "a",
      ports: lease,
      operation: async () => {
        await uploading.promise;
        deployed.push("first");
        return "first";
      },
    });

    // B arrives while A is mid-deploy.
    const second = await withDeploymentLease({
      storefrontId: "s1",
      owner: "b",
      ports: lease,
      operation: async () => {
        deployed.push("second");
        return "second";
      },
    });

    expect(second).toEqual({ acquired: false });

    uploading.resolve();
    await first;
    expect(deployed).toEqual(["first"]);
  });

  it("lets the next deployment through once the first finishes", async () => {
    const lease = createLease();

    await withDeploymentLease({
      storefrontId: "s1",
      owner: "a",
      ports: lease,
      operation: async () => "first",
    });
    const second = await withDeploymentLease({
      storefrontId: "s1",
      owner: "b",
      ports: lease,
      operation: async () => "second",
    });

    expect(second).toEqual({ acquired: true, value: "second" });
  });

  it("does not mistake elapsed TTL for proof that a switch stopped", async () => {
    const lease = createLease();
    await lease.acquire({
      storefrontId: "s1",
      owner: "crashed",
      expiresAt: 1_000,
      now: 0,
    });
    await lease.beginSwitch({ storefrontId: "s1", owner: "crashed" });

    const result = await withDeploymentLease({
      storefrontId: "s1",
      owner: "b",
      ports: lease,
      now: 2_000,
      operation: async () => "second",
    });

    expect(result).toEqual({ acquired: false });
    expect(lease.held()).toBe("crashed");
  });

  it("takes over from a deployment that stopped before it switched, which then cannot go on", async () => {
    const lease = createLease();
    const uploading = deferred();
    const live: string[] = [];
    const slow = withDeploymentLease({
      storefrontId: "s1",
      owner: "slow",
      ports: lease,
      now: 0,
      ttlMs: 1_000,
      operation: async ({ beginSwitch }) => {
        await uploading.promise;
        await beginSwitch();
        live.push("slow");
      },
    });
    await Promise.resolve();

    const next = await withDeploymentLease({
      storefrontId: "s1",
      owner: "next",
      ports: lease,
      now: 2_000,
      operation: async ({ beginSwitch }) => {
        // The slow one comes back while this one still holds the lease.
        uploading.resolve();
        await expect(slow).rejects.toBeInstanceOf(DeploymentLeaseLostError);
        expect(lease.held()).toBe("next");
        await beginSwitch();
        live.push("next");
      },
    });

    expect(next.acquired).toBe(true);
    expect(live).toEqual(["next"]);
  });

  it("asks once however many steps begin the switch, and repeats a refusal", async () => {
    const lease = createLease();
    let asked = 0;
    const run = (answer: boolean) =>
      withDeploymentLease({
        storefrontId: "s1",
        owner: "a",
        ports: {
          ...lease,
          beginSwitch: async () => {
            asked += 1;
            return answer;
          },
        },
        operation: async ({ beginSwitch }) =>
          Promise.allSettled([beginSwitch(), beginSwitch()]),
      });
    expect(await run(true)).toMatchObject({
      value: [{ status: "fulfilled" }, { status: "fulfilled" }],
    });
    expect(asked).toBe(1);
    expect(await run(false)).toMatchObject({
      value: [{ status: "rejected" }, { status: "rejected" }],
    });
    expect(asked).toBe(2);
  });

  it("releases the lease when the deployment throws", async () => {
    const lease = createLease();

    await expect(
      withDeploymentLease({
        storefrontId: "s1",
        owner: "a",
        ports: lease,
        operation: async () => {
          throw new Error("upload failed");
        },
      }),
    ).rejects.toThrow("upload failed");

    // A failed deployment still has to hand the storefront back, or one crash
    // would block publishing for the whole TTL.
    expect(lease.held()).toBeNull();
  });

  it("does not release a lease it no longer holds", async () => {
    const lease = createLease();
    await lease.acquire({
      storefrontId: "s1",
      owner: "other",
      expiresAt: 10_000,
      now: 0,
    });

    await lease.release({ storefrontId: "s1", owner: "a" });
    expect(lease.held()).toBe("other");
  });
});
