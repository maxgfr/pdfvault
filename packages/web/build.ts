// Build the site into dist/: bundle the app, the worker and the service
// worker, copy the wasm modules, models and fonts, and write the offline manifest.
// `--serve` then serves dist/ at the root, like GitHub Pages does on the site's own domain.
import { createHash } from "node:crypto";
import { cp, mkdir, readdir, rm, stat } from "node:fs/promises";
import { join, relative } from "node:path";
import { servedFiles } from "../engine/src/models.ts";

const here = new URL(".", import.meta.url).pathname;
const root = new URL("../../", import.meta.url).pathname;
const dist = `${here}dist`;
const serve = process.argv.includes("--serve");
const BASE = "/";

await rm(dist, { recursive: true, force: true });

function check(result: Awaited<ReturnType<typeof Bun.build>>) {
  if (!result.success) {
    for (const log of result.logs) console.error(log);
    process.exit(1);
  }
}

check(
  await Bun.build({
    entrypoints: [`${here}index.html`],
    outdir: dist,
    minify: true,
    // Code loaded with import() gets its own chunk: pqbox (the vault's crypto) only when the vault is used.
    splitting: true,
    // Absolute: a chunk loaded with import() is resolved from the chunk that imports it (in assets/),
    // so a relative "./assets/…" would point at assets/assets/.
    publicPath: BASE,
    naming: { entry: "[name].[ext]", chunk: "assets/[name]-[hash].[ext]", asset: "assets/[name]-[hash].[ext]" },
    define: { "process.env.NODE_ENV": '"production"' },
  }),
);
check(
  await Bun.build({
    entrypoints: [`${here}src/worker.ts`],
    outdir: dist,
    minify: true,
    target: "browser",
    format: "esm",
    naming: "worker.js",
  }),
);

await cp(`${here}public`, dist, { recursive: true });
// Links to files under public/ are added after bundling: the HTML bundler
// would otherwise try to resolve and rename them.
const html = await Bun.file(`${dist}/index.html`).text();
await Bun.write(
  `${dist}/index.html`,
  html.replace(
    "</head>",
    '<link rel="icon" href="./icon.svg" type="image/svg+xml"><link rel="apple-touch-icon" href="./icon-192.png"><link rel="manifest" href="./manifest.webmanifest"></head>',
  ),
);
for (const name of ["core", "render", "ocr", "office"]) {
  await mkdir(`${dist}/wasm`, { recursive: true });
  await cp(`${root}packages/engine/wasm/${name}/${name}_bg.wasm`, `${dist}/wasm/${name}.wasm`);
}
// The OCR models, served for users to download when they first need OCR.
await mkdir(`${dist}/models`, { recursive: true });
for (const { name } of servedFiles) await cp(`${root}models/${name}`, `${dist}/models/${name}`);
// The fonts the editor and the Office converter write text with (SIL OFL 1.1, licences alongside).
await mkdir(`${dist}/fonts`, { recursive: true });
for (const f of await readdir(`${root}models/fonts`)) {
  if (f.endsWith(".ttf") || f.endsWith("-OFL.txt")) await cp(`${root}models/fonts/${f}`, `${dist}/fonts/${f}`);
}
await cp(`${root}models/fonts/LICENSE`, `${dist}/fonts/LICENSE.txt`);
await Bun.write(`${dist}/.nojekyll`, "");

async function* walk(dir: string): AsyncGenerator<string> {
  for (const e of await readdir(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) yield* walk(p);
    else yield p;
  }
}

// Read by visitors and search engines, never by the app: published, but left out of the offline manifest.
const NOT_APP = /^(?:about\/|(?:robots\.txt|sitemap\.xml|og\.png)$)/;
const files: string[] = [];
const hash = createHash("sha256");
for await (const p of walk(dist)) {
  const rel = relative(dist, p);
  if (rel === ".nojekyll" || NOT_APP.test(rel)) continue;
  files.push(rel);
  hash.update(rel).update(new Uint8Array(await Bun.file(p).arrayBuffer()));
}
files.sort();
const lazy = files.filter((f) => f.startsWith("fonts/") || f === "wasm/render.wasm" || f === "wasm/ocr.wasm" || f === "wasm/office.wasm");
// Models stay out of both lists: only the user's "Download" puts them on the device.
// So does move.html, which copies the data of the old address and needs the network anyway.
const precache = ["./", ...files.filter((f) => f !== "index.html" && f !== "move.html" && !f.startsWith("models/") && !lazy.includes(f))];
// The names of the lazy files are the same in every version: their hash tells the versions apart.
const integrity = async (f: string) => `sha256-${createHash("sha256").update(new Uint8Array(await Bun.file(`${dist}/${f}`).arrayBuffer())).digest("base64")}`;
const manifest = { version: hash.digest("hex").slice(0, 16), precache, lazy: await Promise.all(lazy.map(async (f) => [f, await integrity(f)])) };

check(
  await Bun.build({
    entrypoints: [`${here}src/sw.ts`],
    outdir: dist,
    minify: true,
    target: "browser",
    naming: "sw.js",
    define: { __MANIFEST__: JSON.stringify(manifest) },
  }),
);

let total = 0;
for (const f of files) total += (await stat(`${dist}/${f}`)).size;
console.log(`site: ${files.length + 1} files, ${(total / 1048576).toFixed(1)} MiB, version ${manifest.version}`);

if (serve) {
  const port = Number(process.env.PORT ?? 4173);
  const types: Record<string, string> = { wasm: "application/wasm", webmanifest: "application/manifest+json" };
  Bun.serve({
    port,
    async fetch(req) {
      const url = new URL(req.url);
      if (!url.pathname.startsWith(BASE)) return Response.redirect(`${url.origin}${BASE}`, 302);
      let path = url.pathname.slice(BASE.length) || "index.html";
      if (path.endsWith("/")) path += "index.html";
      const file = Bun.file(join(dist, path));
      if (!(await file.exists())) return new Response("not found", { status: 404 });
      const ext = path.split(".").pop() ?? "";
      return new Response(file, types[ext] ? { headers: { "content-type": types[ext] } } : undefined);
    },
  });
  console.log(`serving http://localhost:${port}${BASE}`);
}
