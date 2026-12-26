import { beforeEach, describe, expect, it, vi } from "vitest";
import { createPinia, setActivePinia } from "pinia";
import { createPoolWarmup } from "../connection/poolWarmup";
import { useConnectionStore } from "../connectionStore";
import type { ConnectionConfig } from "@/types/database";

const prewarmConnection = vi.hoisted(() => vi.fn());
vi.mock("@/lib/backend/api", async (load) => ({ ...(await load<typeof import("@/lib/backend/api")>()), prewarmConnection }));

function deferred() {
  let finish!: () => void;
  const promise = new Promise<void>((resolve) => {
    finish = resolve;
  });
  return { promise, finish };
}

describe("connection pool warm-up", () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    prewarmConnection.mockReset().mockResolvedValue(undefined);
  });

  it("does not credit the replacement pool for a disconnected pool's late warm-up", async () => {
    const store = useConnectionStore();
    const old = deferred();
    prewarmConnection.mockReturnValueOnce(old.promise);
    store.connectedIds.add("c");
    store.warmConnection("c");
    store.markConnectionOffline("c");
    store.connectedIds.add("c");
    old.finish();
    await new Promise((resolve) => setTimeout(resolve, 0));
    store.warmConnection("c");
    expect(prewarmConnection).toHaveBeenCalledTimes(2);
  });

  it("a late failed warm-up cannot evict the new pool's pending request", async () => {
    const store = useConnectionStore();
    const old = deferred();
    const current = deferred();
    prewarmConnection
      .mockReturnValueOnce(
        old.promise.then(() => {
          throw new Error("old pool closed");
        }),
      )
      .mockReturnValueOnce(current.promise);
    store.connectedIds.add("c");
    store.warmConnection("c");
    store.markConnectionOffline("c");
    store.connectedIds.add("c");
    store.warmConnection("c");
    old.finish();
    await new Promise((resolve) => setTimeout(resolve, 0));
    store.warmConnection("c");
    current.finish();
    expect(prewarmConnection).toHaveBeenCalledTimes(2);
  });

  it("coalesces the same target for 30 seconds and invalidates only the closed database", async () => {
    vi.useFakeTimers();
    try {
      const { warmConnection, clearPoolWarmup } = createPoolWarmup((id) => id !== "offline");
      const a = { database: "orders", catalog: "a", clientSessionId: "session" };
      const b = { ...a, database: "archive" };
      warmConnection("offline", a);
      warmConnection("c", a);
      warmConnection("c", a);
      warmConnection("c", b);
      warmConnection("c", { ...a, clientSessionId: "other" });
      warmConnection("c", { ...a, catalog: "other" });
      warmConnection("d", a);
      expect(prewarmConnection).toHaveBeenCalledTimes(5);
      await vi.advanceTimersByTimeAsync(0);
      clearPoolWarmup("c", "orders");
      warmConnection("c", a);
      warmConnection("c", b);
      warmConnection("d", a);
      expect(prewarmConnection).toHaveBeenCalledTimes(6);
      await vi.advanceTimersByTimeAsync(30_000);
      warmConnection("c", b);
      expect(prewarmConnection).toHaveBeenCalledTimes(7);
    } finally {
      vi.useRealTimers();
    }
  });

  it("asks the backend each time a table may need another connection", async () => {
    const { warmConnection } = createPoolWarmup((id) => id !== "offline");
    prewarmConnection.mockRejectedValueOnce(new Error("too many connections"));
    const table = { database: "orders", clientSessionId: "table-data" };
    warmConnection("offline", table);
    warmConnection("c", table);
    warmConnection("c", table);
    await new Promise((resolve) => setTimeout(resolve, 0));
    warmConnection("c", table);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(prewarmConnection.mock.calls).toEqual(Array(3).fill(["c", "orders", undefined, "table-data"]));
  });

  it("gets the connection for the first table ready once MySQL is connected", async () => {
    const store = useConnectionStore();
    const connection = { name: "c", host: "127.0.0.1", port: 3306, username: "root", password: "", save_password: true };
    // Adding an ephemeral connection marks it as connected.
    store.addEphemeralConnection({ ...connection, id: "pg", db_type: "postgres", database: "orders" } as ConnectionConfig);
    store.addEphemeralConnection({ ...connection, id: "c", db_type: "mysql", database: "orders" } as ConnectionConfig);
    // Learning that another window connected it opens nothing more.
    store.markConnectionConnected("c", false);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(prewarmConnection.mock.calls).toEqual([["c", "orders", undefined, "table-data"]]);
    // Getting it ready is optional, connecting is not.
    prewarmConnection.mockImplementation(() => {
      throw new Error("not available");
    });
    store.markConnectionConnected("c");
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(store.connectedIds.has("c")).toBe(true);
  });

  it("retries a failed warm-up and isolates Pinia instances", async () => {
    const first = useConnectionStore();
    const second = useConnectionStore(createPinia());
    for (const store of [first, second]) store.connectedIds.add("c");
    prewarmConnection.mockRejectedValueOnce(new Error("driver busy"));
    first.warmConnection("c");
    second.warmConnection("c");
    await Promise.resolve();
    first.warmConnection("c");
    second.warmConnection("c");
    expect(prewarmConnection).toHaveBeenCalledTimes(3);
  });
});
