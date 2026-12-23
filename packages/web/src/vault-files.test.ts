import { afterAll, beforeEach, expect, mock, test } from "bun:test";
import { FakeIndexedDB } from "./fake-idb.ts";

// The runner starts the engine's worker; the key only has to depend on the passphrase and the salt.
mock.module("./runner.ts", () => ({
  runKdf: async (passphrase: string, salt: Uint8Array) => {
    const material = new Uint8Array([...new TextEncoder().encode(passphrase), ...salt]);
    return new Uint8Array(await crypto.subtle.digest("SHA-256", material));
  },
}));

const before = Object.getOwnPropertyDescriptor(globalThis, "indexedDB");
let idb: FakeIndexedDB;
beforeEach(() => {
  idb = new FakeIndexedDB();
  Object.defineProperty(globalThis, "indexedDB", { configurable: true, value: idb });
});
afterAll(() => {
  if (before) Object.defineProperty(globalThis, "indexedDB", before);
  else Reflect.deleteProperty(globalThis, "indexedDB");
});

/** One browser tab: its own copy of the vault, over the same storage. */
let tabs = 0;
async function tab(): Promise<(typeof import("./vault.ts"))["vault"]> {
  const { vault } = (await import(`./vault.ts?tab=${tabs++}`)) as typeof import("./vault.ts");
  return vault;
}

const PASS = "correct horse battery";
const data = (s: string) => new TextEncoder().encode(s);
const text = (b: Uint8Array) => new TextDecoder().decode(b);

test("a damaged file does not hide the others", async () => {
  const vault = await tab();
  await vault.create(PASS);
  const kept = await vault.add("kept.pdf", "pdf", data("kept"));
  const hurt = await vault.add("hurt.pdf", "pdf", data("hurt"));
  const record = idb.stores.files!.get(hurt.id) as { meta: Uint8Array };
  record.meta = record.meta.slice(0, -1);

  expect((await vault.list()).map((f) => f.name)).toEqual(["kept.pdf"]);
  expect(text(await vault.read(kept.id))).toBe("kept");
});

test("two tabs creating a vault at the same time: one wins, and its files stay readable", async () => {
  const [a, b] = [await tab(), await tab()];
  const made = await Promise.allSettled([a.create(PASS), b.create("another passphrase")]);
  expect(made.map((m) => m.status).sort()).toEqual(["fulfilled", "rejected"]);

  const [winner, pass] = made[0]!.status === "fulfilled" ? [a, PASS] : [b, "another passphrase"];
  const f = await winner.add("a.pdf", "pdf", data("a"));
  const later = await tab();
  await later.unlock(pass);
  expect(text(await later.read(f.id))).toBe("a");
});

test("a file is not put into a vault another tab wiped and made again", async () => {
  const [a, b] = [await tab(), await tab()];
  await a.create(PASS);
  idb.stores = { header: new Map(), files: new Map() };
  await b.create("another passphrase");

  await expect(a.add("lost.pdf", "pdf", data("lost"))).rejects.toThrow("wiped or replaced");
  expect(idb.stores.files!.size).toBe(0);
  expect(a.unlocked).toBe(false);
});

test("the files of a vault made in another tab are not taken for damaged ones, nor deleted", async () => {
  const opened = async () => {
    idb.stores = { header: new Map(), files: new Map() };
    const [a, b] = [await tab(), await tab()];
    await a.create(PASS);
    const mine = await a.add("mine.pdf", "pdf", data("mine"));
    idb.stores = { header: new Map(), files: new Map() };
    await b.create("another passphrase");
    const theirs = await b.add("theirs.pdf", "pdf", data("theirs"));
    return { a, b, mine, theirs };
  };
  for (const ask of [
    (v: Awaited<ReturnType<typeof opened>>) => v.a.contents(),
    (v: Awaited<ReturnType<typeof opened>>) => v.a.remove(v.theirs.id),
    (v: Awaited<ReturnType<typeof opened>>) => v.a.read(v.mine.id),
  ]) {
    const v = await opened();
    await expect(ask(v)).rejects.toThrow("wiped or replaced");
    expect(v.a.unlocked).toBe(false);
    expect(text(await v.b.read(v.theirs.id))).toBe("theirs");
  }
});

test("the tab that has the vault open still reads it when its header gets damaged", async () => {
  const vault = await tab();
  await vault.create(PASS);
  const f = await vault.add("a.pdf", "pdf", data("a"));
  const header = idb.stores.header!.get("header") as object;
  idb.stores.header!.set("header", { ...header, salt: "gone" });
  expect(text(await vault.read(f.id))).toBe("a");
  // But nothing more goes in: no passphrase would open it again.
  await expect(vault.add("b.pdf", "pdf", data("b"))).rejects.toThrow();
});

test("a wrong passphrase, a damaged vault and another version are three different answers", async () => {
  const vault = await tab();
  await vault.create(PASS);
  vault.lock();
  const header = idb.stores.header!.get("header") as { v: number; verifier: Uint8Array };
  const answer = async () => String(await vault.unlock("not the passphrase").catch((e: Error) => e.message));

  expect(await answer()).toBe("wrong passphrase");
  idb.stores.header!.set("header", { ...header, verifier: header.verifier.slice(0, 20) });
  expect(await answer()).toContain("damaged");
  idb.stores.header!.set("header", { ...header, v: header.v + 1 });
  expect(await answer()).toContain("newer version");
  idb.stores.header!.set("header", { ...header, v: header.v - 1 });
  expect(await answer()).toContain("earlier version");
});

test("a damaged vault is not erased by creating one over it", async () => {
  const vault = await tab();
  await vault.create(PASS);
  await vault.add("a.pdf", "pdf", data("a"));
  vault.lock();
  const header = idb.stores.header!.get("header") as object;
  idb.stores.header!.set("header", { ...header, salt: "gone" });

  await expect(vault.create(PASS)).rejects.toThrow("damaged");
  expect(idb.stores.files!.size).toBe(1);
});
