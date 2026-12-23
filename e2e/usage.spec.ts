// The site as a person uses it: work that must not be lost, and answers that
// must say what really happened.
import { expect, test, type Page } from "@playwright/test";
import { execFileSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { fixture, isPdf, runTool, watch } from "./helpers.ts";

const PASS = "correct horse battery";

/** A one-page PDF saying `text`, with `extra` objects in its file. */
function pdf(text: string, extra: string[] = []): Buffer {
  const content = `BT /F1 24 Tf 72 700 Td (${text}) Tj ET`;
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>",
    `<< /Length ${content.length} >>\nstream\n${content}\nendstream`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    ...extra,
  ];
  let out = "%PDF-1.7\n";
  const offsets = objects.map((body, i) => {
    const at = out.length;
    out += `${i + 1} 0 obj\n${body}\nendobj\n`;
    return at;
  });
  const xref = out.length;
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map((o) => `${String(o).padStart(10, "0")} 00000 n \n`).join("")}`;
  return Buffer.from(`${out}trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`, "latin1");
}

const file = (name: string, buffer: Buffer | Uint8Array) => ({ name, mimeType: "application/pdf", buffer: Buffer.from(buffer) });

async function drop(page: Page, files: ReturnType<typeof file>[]) {
  await page.getByLabel(/^(Files to work on|Add files)$/).first().setInputFiles(files);
}

const card = (page: Page, name: string) => page.locator(".ws-file").filter({ hasText: name });

async function openInEditor(page: Page, name: string) {
  await page.goto("./#/edit");
  await page.getByLabel("PDF to edit").setInputFiles(fixture(name));
  await expect(page.getByRole("region", { name: "Pages" }).getByRole("img", { name: "Page 1" })).toBeVisible({ timeout: 90_000 });
}

async function createVault(page: Page) {
  await page.goto("./#/vault");
  await page.getByLabel("Choose a passphrase").fill(PASS);
  await page.getByLabel("Repeat it").fill(PASS);
  await page.getByRole("button", { name: "Create vault" }).click();
  await expect(page.getByRole("button", { name: "Lock now" })).toBeVisible({ timeout: 30_000 });
}

/** Keeps the engine from starting jobs of one tool, after the first `free` ones, until the returned function is called. */
async function hold(page: Page, tool: string, free = 0) {
  await page.addInitScript(
    ([name, free]) => {
      const held: (() => void)[] = [];
      let jobs = 0;
      const Real = window.Worker;
      window.Worker = class extends Real {
        constructor(url: string | URL, options?: WorkerOptions) {
          super(url, options);
          if (options?.name !== name || jobs++ < Number(free)) return;
          const post = this.postMessage.bind(this) as (message: unknown) => void;
          this.postMessage = (message: unknown) => void held.push(() => post(message));
        }
      };
      Object.assign(window, { letGo: () => held.splice(0).forEach((go) => go()) });
    },
    [`pdfvault-${tool}`, free] as const,
  );
  return () => page.evaluate(() => (window as unknown as { letGo: () => void }).letGo());
}

test("the skip link goes to the content of the page shown", async ({ page }) => {
  await page.goto("./#/privacy");
  const title = page.getByRole("heading", { level: 1, name: "How pdfvault keeps files private" });
  await expect(title).toBeVisible();
  await page.getByRole("link", { name: "Skip to content" }).press("Enter");
  await expect(page.locator("main")).toBeFocused();
  await expect(page).toHaveURL(/#\/privacy$/);
  await expect(title).toBeVisible();
});

test("a file with edits left in the editor is not removed without asking", async ({ page }) => {
  await page.goto("./");
  await drop(page, [file("letter.pdf", await readFile(fixture("text-3.pdf"))), file("other.pdf", pdf("Other"))]);
  const letter = card(page, "letter.pdf");
  await letter.getByRole("checkbox").check();
  await card(page, "other.pdf").getByRole("checkbox").uncheck();
  await page.getByRole("button", { name: /^Edit/ }).first().click();
  const order = page.getByRole("navigation", { name: "Page order" });
  await order.getByRole("button", { name: "Delete page 3" }).click({ timeout: 90_000 });

  await page.getByRole("link", { name: "Your files", exact: true }).click();
  await expect(letter).toContainText("Being edited");
  await letter.getByRole("button", { name: "Remove letter.pdf" }).click();
  await expect(letter.getByRole("button", { name: "Remove, edits in progress too" })).toBeVisible();
  await page.getByRole("button", { name: "Clear all" }).click();
  await expect(page.getByRole("button", { name: "Clear all, edits in progress too" })).toBeVisible();
  // The other file has nothing to lose.
  await card(page, "other.pdf").getByRole("button", { name: "Remove other.pdf" }).click();
  await expect(page.locator(".ws-file")).toHaveCount(1);

  await page.goto("./#/edit");
  await expect(page.getByText("Your edits are as you left them.")).toBeVisible();
  await expect(order.getByRole("button", { name: "Go to page 3" })).toHaveCount(0);
});

test("the ZIP of a batch waits for its last file", async ({ page }) => {
  const letGo = await hold(page, "rotate", 2);
  await page.goto("./");
  await drop(page, ["One", "Two", "Three"].map((name) => file(`${name}.pdf`, pdf(name))));
  await page.locator(".ws-more summary").click();
  await page.locator(".ws-more").getByRole("button", { name: "Rotate pages" }).click();
  const panel = page.locator(".ws-panel");
  await panel.getByRole("button", { name: "Rotate pages", exact: true }).click();
  await expect(panel.locator(".outcome")).toHaveCount(2, { timeout: 90_000 });
  const zip = panel.getByRole("button", { name: "Download all as ZIP" });
  await expect(zip).toBeDisabled();

  // The last job may still be on its way to where it is held.
  await expect(async () => {
    await letGo();
    await expect(panel.locator(".outcome")).toHaveCount(3, { timeout: 1000 });
  }).toPass({ timeout: 90_000 });
  const [dl] = await Promise.all([page.waitForEvent("download"), zip.click()]);
  expect(execFileSync("unzip", ["-Z1", (await dl.path())!]).toString().trim().split("\n")).toHaveLength(3);
});

test("a photo added while the PDF is being made is not left out of it in silence", async ({ page }) => {
  const letGo = await hold(page, "scan");
  await page.goto("./#/scan");
  const photos = page.getByLabel("Photos to scan");
  const previews = page.getByRole("list", { name: "Pages" }).locator("img");
  await photos.setInputFiles([fixture("photo.jpg")]);
  await expect(previews).toHaveCount(1, { timeout: 30_000 });
  await page.getByRole("button", { name: "Make the PDF (1 page)" }).click();
  await expect(page.getByRole("button", { name: "Cancel" })).toBeVisible();
  await photos.setInputFiles([fixture("photo.png")]);
  await expect(previews).toHaveCount(2, { timeout: 30_000 });
  await letGo();

  await expect(page.getByText("Something changed while the PDF was being made")).toBeVisible();
  await expect(page.getByRole("button", { name: "Cancel" })).toHaveCount(0);
  await expect(page.getByRole("region", { name: "Result" })).toHaveCount(0);
  await page.getByRole("button", { name: "Make the PDF (2 pages)" }).click();
  await expect(async () => {
    await letGo();
    await expect(page.getByRole("region", { name: "Result" })).toBeVisible({ timeout: 1000 });
  }).toPass({ timeout: 60_000 });
  await expect(page.getByRole("link", { name: /Your files/ })).toContainText("1");
});

test("edits are still there after a visit to another page, and closing the tab asks first", async ({ page }) => {
  const w = await watch(page);
  await openInEditor(page, "text-3.pdf");
  const order = page.getByRole("navigation", { name: "Page order" });
  await order.getByRole("button", { name: "Delete page 3" }).click();

  await page.getByRole("link", { name: "Privacy" }).click();
  await expect(page.getByRole("heading", { level: 1, name: "How pdfvault keeps files private" })).toBeVisible();
  const asked = page.waitForEvent("dialog");
  await page.close({ runBeforeUnload: true });
  const dialog = await asked;
  expect(dialog.type()).toBe("beforeunload");
  await dialog.dismiss();

  await page.goto("./#/edit");
  await expect(page.getByText("Your edits are as you left them.")).toBeVisible();
  await expect(order.getByRole("button", { name: "Go to page 2" })).toBeVisible();
  await expect(order.getByRole("button", { name: "Go to page 3" })).toHaveCount(0);
  await page.getByRole("button", { name: "Undo" }).click();
  await expect(order.getByRole("button", { name: "Go to page 3" })).toBeVisible();
  await w.assertClean();
});

test("a PDF saved before the last edit is not offered as the edited one", async ({ page }) => {
  await openInEditor(page, "text-3.pdf");
  const order = page.getByRole("navigation", { name: "Page order" });
  await order.getByRole("button", { name: "Delete page 3" }).click();
  await page.getByRole("button", { name: "Save PDF" }).click();
  const result = page.locator(".ed-result");
  await expect(result).toContainText("2 pages", { timeout: 90_000 });

  await order.getByRole("button", { name: "Delete page 2" }).click();
  await expect(page.getByText("The document has changed since it was saved.")).toBeVisible();
  await expect(result).toHaveCount(0);
  await page.getByRole("button", { name: "Save PDF" }).click();
  await expect(result).toContainText("1 page", { timeout: 90_000 });
});

test("a result says that it lost the signature its file had", async ({ page }) => {
  await page.goto("./");
  await drop(page, [file("contract.pdf", pdf("Contract", ["<< /Type /Sig /Filter /Adobe.PPKLite /ByteRange [0 10 20 30] /Contents <00> >>"]))]);
  await expect(card(page, "contract.pdf").getByText("Signed", { exact: true })).toBeVisible();
  await page.locator(".ws-more summary").click();
  await page.locator(".ws-more").getByRole("button", { name: "Rotate pages" }).click();
  await page.locator(".ws-panel").getByRole("button", { name: "Rotate pages", exact: true }).click();
  await expect(page.getByRole("region", { name: "Results" })).toContainText("contract.pdf is digitally signed. This is a changed copy", { timeout: 90_000 });
});

test("two results of the same name both reach the ZIP and your files", async ({ page }) => {
  await page.goto("./");
  await drop(page, [file("scan.pdf", pdf("From the first folder")), file("scan.pdf", pdf("From the second folder"))]);
  await page.locator(".ws-more summary").click();
  await page.locator(".ws-more").getByRole("button", { name: "Rotate pages" }).click();
  const panel = page.locator(".ws-panel");
  await panel.getByRole("button", { name: "Rotate pages", exact: true }).click();
  await expect(panel.locator(".outcome")).toHaveCount(2, { timeout: 90_000 });

  const [dl] = await Promise.all([page.waitForEvent("download"), panel.getByRole("button", { name: "Download all as ZIP" }).click()]);
  const names = execFileSync("unzip", ["-Z1", (await dl.path())!]).toString().trim().split("\n");
  expect(names).toEqual(["scan-rotated.pdf", "scan-rotated (2).pdf"]);

  await panel.getByRole("button", { name: "Keep all results in your files" }).click();
  await expect(page.locator(".ws-file .badge", { hasText: "Changed" })).toHaveCount(2);
});

test("protected PDFs merge, each opened with its own password, and the copy says it is not protected", async ({ page }) => {
  const locked = [];
  for (const [name, password] of [["one", "first-pass"], ["two", "second-pass"]] as const) {
    const { bytes } = await runTool(page, "encrypt", "Protect with password", [["text-3.pdf"]], { "Password to open": password });
    locked.push(file(`${name}.pdf`, bytes!));
  }
  await page.goto("./#/");
  await drop(page, locked);
  for (const [name, password] of [["one.pdf", "first-pass"], ["two.pdf", "second-pass"]] as const) {
    const c = card(page, name);
    await c.getByLabel("Password").fill(password, { timeout: 60_000 });
    await c.getByRole("button", { name: "Unlock" }).click();
    await expect(c).toContainText("3 pages", { timeout: 60_000 });
  }
  await page.getByRole("button", { name: "Combine into one PDF" }).first().click();
  const panel = page.locator(".ws-panel");
  await panel.getByRole("button", { name: "Combine into one PDF", exact: true }).click();
  const results = panel.getByRole("region", { name: "Results" });
  await expect(results).toContainText("one.pdf is protected. This copy is not", { timeout: 90_000 });
  const [dl] = await Promise.all([page.waitForEvent("download"), results.getByRole("button", { name: "Download", exact: true }).click()]);
  expect(isPdf(new Uint8Array(await readFile((await dl.path())!)))).toBe(true);
});

test("a vault of a newer version is named, not offered as an empty place", async ({ page }) => {
  await createVault(page);
  await page.evaluate(
    () =>
      new Promise<void>((resolve, reject) => {
        const req = indexedDB.open("pdfvault-vault");
        req.onsuccess = () => {
          const t = req.result.transaction("header", "readwrite");
          t.objectStore("header").put({ v: 99 }, "header");
          t.oncomplete = () => {
            req.result.close();
            resolve();
          };
          t.onerror = () => reject(t.error);
        };
      }),
  );
  await page.reload();
  await expect(page.getByText("This vault was saved by a newer version of pdfvault")).toBeVisible();
  await expect(page.getByLabel("Choose a passphrase")).toHaveCount(0);
});

test("choosing files on a phone does not lock the vault, and deleting one asks first", async ({ page }) => {
  await createVault(page);
  const visibility = (value: string) =>
    page.evaluate((v) => {
      Object.defineProperty(document, "visibilityState", { value: v, configurable: true });
      document.dispatchEvent(new Event("visibilitychange"));
    }, value);
  const [chooser] = await Promise.all([page.waitForEvent("filechooser"), page.locator("label.file-button").click()]);
  // The system's picker covers the page while the file is chosen.
  await visibility("hidden");
  await visibility("visible");
  await chooser.setFiles([file("notes.pdf", pdf("Notes"))]);
  await expect(page.getByText("notes.pdf")).toBeVisible();

  await page.getByRole("button", { name: "Delete notes.pdf" }).click();
  await page.getByRole("button", { name: "Delete for good" }).press("Escape");
  await expect(page.getByText("notes.pdf")).toBeVisible();
  await page.getByRole("button", { name: "Delete notes.pdf" }).click();
  await page.getByRole("button", { name: "Delete for good" }).click();
  await expect(page.getByText("notes.pdf")).toHaveCount(0);

  // Leaving for anything else still locks it.
  await visibility("hidden");
  await expect(page.getByRole("button", { name: "Unlock" })).toBeVisible();
});

test("a new version waits until it is asked for", async ({ page }) => {
  test.skip(Boolean(process.env.PDFVAULT_URL), "needs the local build");
  const dist = new URL("../packages/web/dist/", import.meta.url).pathname;
  const types: Record<string, string> = { html: "text/html", js: "text/javascript", css: "text/css", wasm: "application/wasm", svg: "image/svg+xml", webmanifest: "application/manifest+json" };
  let next = false;
  const server = createServer((req, res) => {
    const path = new URL(req.url ?? "/", "http://localhost").pathname.replace(/^\/pdfvault\//, "") || "index.html";
    void readFile(dist + path).then(
      (bytes) => {
        let body: Buffer | string = bytes;
        if (next && path === "index.html") body = bytes.toString().replace("</head>", '<meta name="generation" content="next"></head>');
        // The version is the hash of the files: another one is another service worker.
        if (next && path === "sw.js") body = bytes.toString().replace(/(["'`])[0-9a-f]{16}\1/, '"fedcba9876543210"');
        res.writeHead(200, { "content-type": types[path.split(".").pop() ?? ""] ?? "application/octet-stream" }).end(body);
      },
      () => res.writeHead(404).end(),
    );
  });
  await new Promise<void>((go) => server.listen(0, "localhost", go));
  try {
    await page.goto(`http://localhost:${(server.address() as AddressInfo).port}/pdfvault/`);
    await page.waitForFunction(() => navigator.serviceWorker.controller !== null, null, { timeout: 30_000 });
    next = true;
    await page.reload();
    await expect(page.getByText("A new version is ready.")).toBeVisible({ timeout: 30_000 });
    await expect(page.locator('meta[name="generation"]')).toHaveCount(0);
    await page.getByRole("button", { name: "Update now" }).click();
    await expect(page.locator('meta[name="generation"]')).toHaveCount(1, { timeout: 30_000 });
  } finally {
    server.closeAllConnections();
    await new Promise((done) => server.close(done));
  }
});
