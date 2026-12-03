import { expect, test } from "@playwright/test";
import { runTool } from "./helpers.ts";

test("create, save, lock, unlock, wipe", async ({ page }) => {
  await page.goto("./#/vault");
  await page.getByLabel("Choose a passphrase").fill("correct horse battery");
  await page.getByLabel("Repeat it").fill("correct horse battery");
  await page.getByRole("button", { name: "Create vault" }).click();
  await expect(page.getByRole("button", { name: "Lock now" })).toBeVisible({ timeout: 30_000 });

  await runTool(page, "rotate", "Rotate pages", [["text-3.pdf"]], {}, { download: false });
  await page.getByRole("button", { name: "Save to vault" }).click();
  await expect(page.getByRole("button", { name: "Saved" })).toBeDisabled();

  // Nothing readable is stored: the name only exists encrypted.
  const plaintextLeak = await page.evaluate(
    () =>
      new Promise<boolean>((resolve) => {
        const req = indexedDB.open("pdfvault-vault");
        req.onsuccess = () => {
          const all = req.result.transaction("files").objectStore("files").getAll();
          all.onsuccess = () => {
            req.result.close();
            resolve(JSON.stringify(all.result, (_k, v) => (v instanceof Uint8Array ? Array.from(v) : v)).includes("rotated"));
          };
        };
      }),
  );
  expect(plaintextLeak).toBe(false);

  // Format version 2: the header holds a salt and the verifier, no key derivation cost; files carry their version.
  const stored = await page.evaluate(
    () =>
      new Promise<{ header: string[]; files: unknown[] }>((resolve) => {
        const req = indexedDB.open("pdfvault-vault");
        req.onsuccess = () => {
          const t = req.result.transaction(["header", "files"]);
          const h = t.objectStore("header").get("header");
          const f = t.objectStore("files").getAll();
          t.oncomplete = () => {
            req.result.close();
            resolve({ header: Object.keys(h.result).sort(), files: f.result.map((x: { v: unknown }) => x.v) });
          };
        };
      }),
  );
  expect(stored).toEqual({ header: ["salt", "v", "verifier"], files: [2] });

  await page.goto("./#/vault");
  await expect(page.getByText("text-3-rotated.pdf")).toBeVisible();
  await page.getByRole("button", { name: "Lock now" }).click();
  await page.getByLabel("Passphrase").fill("wrong passphrase");
  await page.getByRole("button", { name: "Unlock" }).click();
  await expect(page.getByText("wrong passphrase")).toBeVisible({ timeout: 30_000 });
  await page.getByLabel("Passphrase").fill("correct horse battery");
  await page.getByRole("button", { name: "Unlock" }).click();
  await expect(page.getByText("text-3-rotated.pdf")).toBeVisible({ timeout: 30_000 });

  // Leaving the tab locks it.
  await page.evaluate(() => {
    Object.defineProperty(document, "visibilityState", { value: "hidden", configurable: true });
    document.dispatchEvent(new Event("visibilitychange"));
  });
  await expect(page.getByRole("button", { name: "Unlock" })).toBeVisible();

  await page.getByRole("button", { name: "Wipe the vault" }).click();
  await page.getByRole("button", { name: "Yes, wipe everything" }).click();
  await expect(page.getByRole("button", { name: "Create vault" })).toBeVisible();
});

test("a vault in an earlier or unknown format is not opened, and creating one starts clean", async ({ page }) => {
  await page.goto("./#/vault");
  await expect(page.getByRole("button", { name: "Create vault" })).toBeVisible();
  // As an earlier version left it: PBKDF2 parameters and AES-GCM records.
  await page.evaluate(
    () =>
      new Promise<void>((resolve, reject) => {
        const req = indexedDB.open("pdfvault-vault", 1);
        req.onupgradeneeded = () => {
          req.result.createObjectStore("header");
          req.result.createObjectStore("files", { keyPath: "id" });
        };
        req.onsuccess = () => {
          const t = req.result.transaction(["header", "files"], "readwrite");
          t.objectStore("header").put({ v: 1, salt: new Uint8Array(16), kdf: { iterations: 600000 }, verifier: new Uint8Array(28) }, "header");
          t.objectStore("files").put({ id: "old", meta: new Uint8Array(40), data: new Uint8Array(40) });
          t.oncomplete = () => {
            req.result.close();
            resolve();
          };
          t.onerror = () => reject(t.error);
        };
      }),
  );
  await page.reload();
  await page.goto("./#/vault");
  await expect(page.getByRole("button", { name: "Create vault" })).toBeVisible();
  await page.getByLabel("Choose a passphrase").fill("correct horse battery");
  await page.getByLabel("Repeat it").fill("correct horse battery");
  await page.getByRole("button", { name: "Create vault" }).click();
  await expect(page.getByRole("button", { name: "Lock now" })).toBeVisible({ timeout: 30_000 });
  const ids = await page.evaluate(
    () =>
      new Promise<unknown[]>((resolve) => {
        const req = indexedDB.open("pdfvault-vault");
        req.onsuccess = () => {
          const all = req.result.transaction("files").objectStore("files").getAllKeys();
          all.onsuccess = () => {
            req.result.close();
            resolve(all.result);
          };
        };
      }),
  );
  expect(ids).toEqual([]);
});
