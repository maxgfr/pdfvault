import { afterAll, beforeAll, expect, mock, test } from "bun:test";
import { FORMAT_VERSION } from "./vault-crypto.ts";

// The runner starts the engine's worker, which this test does not need.
mock.module("./runner.ts", () => ({ runKdf: async () => new Uint8Array(32) }));
const { vault } = await import("./vault.ts");

// The few IndexedDB calls the vault makes, over plain Maps.
const stores: Record<string, Map<string, unknown>> = { header: new Map(), files: new Map() };
const before = Object.getOwnPropertyDescriptor(globalThis, "indexedDB");

function request<T>(result: T) {
  return { result } as { result: T };
}

beforeAll(() => {
  const db = {
    close() {},
    transaction(name: string) {
      const map = stores[name]!;
      const t: { oncomplete?: () => void; objectStore: () => unknown } = {
        objectStore: () => ({
          get: (key: string) => request(map.get(key)),
          put: (value: unknown, key: string) => request(map.set(key, value) && key),
          clear: () => request(map.clear()),
        }),
      };
      queueMicrotask(() => t.oncomplete?.());
      return t;
    },
  };
  const open = () => {
    const req: { result: unknown; onsuccess?: () => void } = { result: db };
    queueMicrotask(() => req.onsuccess?.());
    return req;
  };
  Object.defineProperty(globalThis, "indexedDB", { configurable: true, value: { open } });
});

afterAll(() => {
  if (before) Object.defineProperty(globalThis, "indexedDB", before);
  else Reflect.deleteProperty(globalThis, "indexedDB");
});

test("a vault written by a newer version is not erased by creating one over it", async () => {
  const header = { v: FORMAT_VERSION + 1 };
  stores.header!.set("header", header);
  stores.files!.set("a", { v: FORMAT_VERSION + 1, id: "a" });

  await expect(vault.create("a long passphrase")).rejects.toThrow("newer version");

  expect(stores.header!.get("header")).toBe(header);
  expect(stores.files!.size).toBe(1);
});
