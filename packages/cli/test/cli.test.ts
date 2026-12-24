// Runs the real CLI as a subprocess: from source by default, or the compiled
// binary when PDFVAULT_BIN points at one (CI does both).
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { cp, mkdtemp, realpath, rm, symlink } from "node:fs/promises";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";

const root = new URL("../../../", import.meta.url).pathname;
const fixtures = `${root}fixtures/generated`;
const bin = process.env.PDFVAULT_BIN ? [resolve(process.env.PDFVAULT_BIN)] : ["bun", `${root}packages/cli/src/main.ts`];
let dir: string;

beforeAll(async () => {
  dir = await realpath(await mkdtemp(join(tmpdir(), "pdfvault-cli-")));
  for (const f of ["text-3.pdf", "text-5.pdf", "traces.pdf", "photo.pdf", "corrupt.pdf", "photo.jpg", "locked.pdf", "notes.md", "sample.docx", "sample.xlsx", "sample.pptx", "legacy.doc"]) {
    await cp(`${fixtures}/${f}`, `${dir}/${f}`);
  }
});
afterAll(() => rm(dir, { recursive: true, force: true }));

function cli(args: string[], stdin?: Uint8Array, env: Record<string, string> = {}) {
  const p = Bun.spawnSync([...bin, ...args], { cwd: dir, stdin: stdin ?? "ignore", env: { ...process.env, ...env } });
  return { code: p.exitCode, stdout: p.stdout, out: p.stdout.toString(), err: p.stderr.toString() };
}

describe("usage", () => {
  test("help and version", () => {
    expect(cli([]).code).toBe(2);
    const h = cli(["--help"]);
    expect(h.code).toBe(0);
    expect(h.out).toContain("compress");
    expect(cli(["compress", "--help"]).out).toContain("--preset <lossless|balanced|strong|extreme>");
    expect(cli(["--version"]).out.trim()).toMatch(/^\d+\.\d+\.\d+/);
    expect(cli(["compress", "--help"]).out).toContain("--grayscale, --gray");
    // --force overwrites, for every command: the pages have an option of their own.
    const ocr = cli(["ocr", "--help"]).out;
    expect(ocr).toContain("  --all-pages\n");
    expect(ocr).not.toContain("  --force\n");
  });

  test("usage errors exit 2", () => {
    expect(cli(["nope"]).code).toBe(2);
    expect(cli(["compress"]).code).toBe(2);
    expect(cli(["compress", "missing.pdf"]).code).toBe(2);
    expect(cli(["compress", "text-3.pdf", "--preset", "max"]).code).toBe(2);
    expect(cli(["compress", "text-3.pdf", "--dpi", "abc"]).code).toBe(2);
    expect(cli(["compress", "text-3.pdf", "--bogus"]).code).toBe(2);
    expect(cli(["compress", "photo.jpg"]).err).toContain("is not a PDF");
    expect(cli(["watermark", "text-3.pdf"]).err).toContain("--text is required");
  });

  test("list is machine readable", () => {
    const tools = JSON.parse(cli(["list"]).out) as { id: string }[];
    expect(tools.map((t) => t.id)).toContain("to-epub");
  });
});

describe("running", () => {
  test("md2pdf turns notes.md into notes.pdf and refuses a PDF", async () => {
    const r = cli(["md2pdf", "notes.md", "--json"]);
    expect(r.code).toBe(0);
    const body = JSON.parse(r.out);
    expect(body).toMatchObject({ command: "md2pdf", ok: true });
    expect(body.results[0].outputs[0].path).toBe(join(dir, "notes.pdf"));
    expect(body.results[0].report).toMatchObject({ pages: 1 });
    const pdf = new Uint8Array(await Bun.file(`${dir}/notes.pdf`).arrayBuffer());
    expect(new TextDecoder().decode(pdf.subarray(0, 5))).toBe("%PDF-");
    expect(cli(["md2pdf", "text-3.pdf"]).err).toContain("is not a Markdown or text file");
  });

  test("compress writes next to the input and reports in --json", () => {
    const r = cli(["compress", "photo.pdf", "--json"]);
    expect(r.code).toBe(0);
    const body = JSON.parse(r.out);
    expect(body).toMatchObject({ command: "compress", ok: true });
    const res = body.results[0];
    expect(res.outputs[0].path).toBe(join(dir, "photo-compressed.pdf"));
    expect(res.report.outputBytes).toBeLessThan(res.report.inputBytes);
  });

  test("never overwrites the input, and existing outputs only with --force", () => {
    expect(cli(["compress", "text-3.pdf", "-o", "text-3.pdf"]).err).toContain("refusing to overwrite the input");
    expect(cli(["rotate", "text-3.pdf", "-o", "r.pdf"]).code).toBe(0);
    const again = cli(["rotate", "text-3.pdf", "-o", "r.pdf"]);
    expect(again.code).toBe(1);
    expect(again.err).toContain("--force");
    expect(cli(["rotate", "text-3.pdf", "-o", "r.pdf", "--force=false"]).code).toBe(1);
    expect(cli(["rotate", "text-3.pdf", "-o", "r.pdf", "--force"]).code).toBe(0);
  });

  test("no result is written over a file the command reads, nor over another result", async () => {
    const same = async (a: string, b: string) => Buffer.from(await Bun.file(`${dir}/${a}`).bytes()).equals(Buffer.from(await Bun.file(`${dir}/${b}`).bytes()));
    await cp(`${dir}/text-3.pdf`, `${dir}/a.pdf`);
    await cp(`${dir}/text-5.pdf`, `${dir}/a-compressed.pdf`);
    // The result of the first is named like the second.
    const batch = cli(["compress", "a.pdf", "a-compressed.pdf", "--force"]);
    expect(batch.code).toBe(1);
    expect(batch.err).toContain("refusing to overwrite the input a-compressed.pdf");
    expect(await same("a-compressed.pdf", "text-5.pdf")).toBe(true);
    // Through a link too.
    await symlink("text-5.pdf", `${dir}/link.pdf`);
    await cp(`${dir}/text-5.pdf`, `${dir}/copy.pdf`);
    expect(cli(["rotate", "text-5.pdf", "-o", "link.pdf", "--force"]).err).toContain("refusing to overwrite the input");
    expect(await same("text-5.pdf", "copy.pdf")).toBe(true);
    // Two inputs, one output.
    const both = cli(["rotate", "text-3.pdf", "copy.pdf", "-o", "one.pdf", "--force"]);
    expect(both.code).toBe(1);
    expect(both.err).toContain("another result of this command");
  });

  test("short aliases map to their option", () => {
    const r = cli(["compress", "photo.pdf", "--gray", "-o", "gray.pdf", "--json"]);
    expect(r.code).toBe(0);
  });

  test("a failing file exits 1 but the others still run", () => {
    const r = cli(["compress", "corrupt.pdf", "text-5.pdf", "--json", "-o", "batch/"]);
    expect(r.code).toBe(1);
    const body = JSON.parse(r.out);
    expect(body.ok).toBe(false);
    expect(body.results.map((x: { ok: boolean }) => x.ok)).toEqual([false, true]);
    expect(body.results[0].error.code).toBe("invalid_pdf");
  });

  test("globs batch every match", () => {
    const r = cli(["rotate", "text-*.pdf", "-o", "rotated/", "--json"]);
    expect(r.code).toBe(0);
    expect(JSON.parse(r.out).results).toHaveLength(2);
  });

  test("stdin to stdout", () => {
    const input = new Uint8Array(Bun.file(`${fixtures}/text-3.pdf`).size);
    const bytes = Bun.spawnSync(["cat", `${fixtures}/text-3.pdf`]).stdout;
    input.set(bytes);
    const r = cli(["extract", "-", "--pages", "2", "-o", "-"], input);
    expect(r.code).toBe(0);
    expect(r.stdout.subarray(0, 5).toString()).toBe("%PDF-");
    const info = cli(["info", "-", "--json"], new Uint8Array(r.stdout));
    expect(JSON.parse(info.out).results[0].report.pages).toBe(1);
  });

  test("two-word aliases and report-only commands", () => {
    expect(cli(["pages", "delete", "text-5.pdf", "--pages", "1", "-o", "d.pdf"]).code).toBe(0);
    expect(cli(["img", "compress", "photo.jpg", "--quality", "40", "-o", "small.jpg"]).code).toBe(0);
    const meta = cli(["meta", "text-3.pdf"]);
    expect(meta.code).toBe(0);
    expect(meta.out).toContain('"Title": "Fixture"');
  });

  test("passwords", () => {
    const locked = cli(["info", "locked.pdf", "--json"]);
    expect(JSON.parse(locked.out).results[0].report.security.needsPassword).toBe(true);
    expect(cli(["decrypt", "locked.pdf", "--password", "wrong"]).code).toBe(1);
    expect(cli(["decrypt", "locked.pdf", "--password", "secret", "-o", "open.pdf"]).code).toBe(0);
  });

  test("split writes one file per part into a directory", () => {
    const r = cli(["split", "text-5.pdf", "--every", "2", "-o", "parts/", "--json"]);
    const outs = JSON.parse(r.out).results[0].outputs.map((o: { path: string }) => o.path.split("/").pop());
    expect(outs).toEqual(["text-5-part-1-2.pdf", "text-5-part-3-4.pdf", "text-5-part-5-5.pdf"]);
  });

  test("combine takes PDFs and images in any order", () => {
    const r = cli(["combine", "photo.jpg", "text-3.pdf", "-o", "all.pdf", "--json"]);
    expect(r.code).toBe(0);
    expect(JSON.parse(r.out).results[0].report).toMatchObject({ pages: 4 });
    expect(cli(["combine", "edits-missing.txt"]).code).toBe(2);
  });

  test("office2pdf converts Word, Excel and PowerPoint files", async () => {
    const docx = cli(["office2pdf", "sample.docx", "--json"]);
    expect(docx.code).toBe(0);
    const res = JSON.parse(docx.out).results[0];
    expect(res.outputs[0].path).toBe(join(dir, "sample.pdf"));
    expect(res.report).toMatchObject({ format: "docx", pages: 1 });
    const pdf = new Uint8Array(await Bun.file(`${dir}/sample.pdf`).arrayBuffer());
    expect(new TextDecoder().decode(pdf.subarray(0, 5))).toBe("%PDF-");
    // The same name with another extension would be sample.pdf too: name them.
    const xlsx = JSON.parse(cli(["office2pdf", "sample.xlsx", "-o", "sheets.pdf", "--sheets", "Data", "--json"]).out).results[0];
    expect(xlsx.report).toMatchObject({ format: "xlsx", pages: 1 });
    const pptx = cli(["from-pptx", "sample.pptx", "-o", "deck.pdf", "--slides", "2-2"]);
    expect(pptx.code).toBe(0);
    expect(pptx.err).toContain("deck.pdf");
    expect(pptx.err).toContain("1 page");
  });

  test("office2pdf refuses legacy and non-Office files with what to do instead", async () => {
    const legacy = cli(["office2pdf", "legacy.doc"]);
    expect(legacy.code).toBe(2);
    expect(legacy.err).toContain("legacy.doc: legacy .doc, .xls and .ppt files are not supported; save as .docx, .xlsx or .pptx");
    expect(cli(["office2pdf", "text-3.pdf"]).err).toContain("is not a Word, Excel or PowerPoint file");
    // On stdin the bytes decide, and the office module gives the same reason.
    const piped = cli(["office2pdf", "-", "-o", "-"], new Uint8Array(await Bun.file(`${fixtures}/legacy.doc`).arrayBuffer()));
    expect(piped.code).toBe(1);
    expect(piped.err).toContain("legacy .doc, .xls and .ppt files are not supported");
  });

  test("combine converts an Office file in its place", () => {
    const r = cli(["combine", "sample.pptx", "text-3.pdf", "-o", "slides-and-text.pdf", "--json"]);
    expect(r.code).toBe(0);
    expect(JSON.parse(r.out).results[0].report).toMatchObject({ pages: 5 });
    expect(cli(["combine", "legacy.doc", "text-3.pdf"]).err).toContain("legacy .doc, .xls and .ppt files are not supported");
  });

  test("pdfa embeds the standard fonts and reports what it changed", async () => {
    const r = cli(["pdfa", "text-3.pdf", "--json"]);
    expect(r.code).toBe(0);
    const res = JSON.parse(r.out).results[0];
    expect(res.outputs[0].path).toBe(join(dir, "text-3-pdfa.pdf"));
    expect(res.report).toMatchObject({ pages: 3, conformant: true, blockers: [], fonts: [{ font: "Helvetica", embedded: "LiberationSans" }] });
    const out = await Bun.file(res.outputs[0].path).text();
    expect(out.startsWith("%PDF-1.7")).toBe(true);
    expect(out).toContain("<pdfaid:part>2</pdfaid:part>");
    const locked = JSON.parse(cli(["pdfa", "locked.pdf", "--json"]).out).results[0];
    expect(locked.error.code).toBe("password_required");
    expect(cli(["pdfa", "locked.pdf", "--password", "secret", "-o", "open-a.pdf"]).code).toBe(0);
  });

  test("edit reads its JSON from @file and takes images after the PDF", async () => {
    const ops = { items: [{ type: "image", page: 0, x: 72, y: 72, w: 120, h: 80, image: 0 }], order: [{ page: 1 }, { page: 0 }] };
    await Bun.write(`${dir}/edits.json`, JSON.stringify(ops));
    const r = cli(["edit", "text-3.pdf", "photo.jpg", "--ops", "@edits.json", "--json"]);
    expect(r.code).toBe(0);
    expect(JSON.parse(r.out).results[0]).toMatchObject({ ok: true, report: { drawn: 1, pages: 2 } });
    expect(cli(["edit", "text-3.pdf", "--ops", "@missing.json"]).code).toBe(2);
    expect(cli(["edit", "photo.jpg", "--ops", "{}"]).err).toContain("is not a PDF");
    expect(cli(["edit", "--help"]).out).toContain("pdfvault edit <pdf> [image or font file...]");
  });

  test("edit says what a redaction removed elsewhere and what is left to check", () => {
    const redact = (box: object) => JSON.stringify({ items: [{ type: "redact", page: 0, ...box }] });
    const name = cli(["edit", "traces.pdf", "--ops", redact({ x: 70, y: 698, w: 300, h: 14 }), "-o", "clean.pdf"]);
    expect(name.code).toBe(0);
    expect(name.err).toContain("2 attached files");
    expect(name.err).toContain("Still in the file: 3 bookmarks and 2 comments");
    const picture = cli(["edit", "photo.pdf", "--ops", redact({ x: 80, y: 80, w: 60, h: 60 }), "-o", "dark.pdf"]);
    expect(picture.err).toContain("the text under a box of page 1 could not be read");
  });

  test("edit keeps a line in its font: the installed copy, else the subset plus a close font", () => {
    // "Total 2025" in an embedded subset of Liberation Sans, as PDF producers write it.
    const add = { items: [{ type: "text", page: 0, x: 72, y: 400, text: "Total 2025", size: 18 }] };
    expect(cli(["edit", "text-3.pdf", "--ops", JSON.stringify(add), "-o", "subset.pdf"]).code).toBe(0);
    const change = JSON.stringify({ items: [{ type: "replace", page: 0, find: "2025", text: "2026" }] });
    const report = (args: string[], env: Record<string, string> = {}) => {
      const r = cli(["edit", "subset.pdf", "--ops", change, "-o", "changed.pdf", "--force", "--json", ...args], undefined, env);
      expect(r.code).toBe(0);
      return JSON.parse(r.out).results[0].report;
    };
    // The "installed" fonts: the folder holding the full Liberation Sans.
    const fonts = { PDFVAULT_FONT_DIRS: `${root}models/fonts` };
    expect(report([], fonts)).toMatchObject({ substituted: 1, mixed: 0 });
    expect(cli(["to-text", "changed.pdf", "--no-ocr", "-o", "-"]).out).toContain("Total 2026");
    expect(report(["--no-system-fonts"], fonts)).toMatchObject({ substituted: 0, mixed: 1 });
    expect(report([], { PDFVAULT_FONT_DIRS: "" })).toMatchObject({ substituted: 0, mixed: 1 });
  });

  test("edit writes text with a font file given after the PDF", async () => {
    const font = `${root}models/fonts/LiberationMono-Regular.ttf`;
    const ops = { items: [{ type: "text", page: 0, x: 72, y: 500, text: "Привет, мир", fontFile: { file: 0 } }] };
    const r = cli(["edit", "text-3.pdf", font, "--ops", JSON.stringify(ops), "-o", "mono.pdf", "--json"]);
    expect(r.code).toBe(0);
    expect(cli(["to-text", "mono.pdf", "--no-ocr", "-o", "-"]).out).toContain("Привет, мир");
  });
});

describe("OCR models", () => {
  const ocrFiles = ["ppocrv6-small-det.onnx", "ppocrv6-small-rec.onnx", "ppocrv6-small-rec.yml"];

  test("a missing model is an error that says how to get it, never a silent download", () => {
    const env = { PDFVAULT_MODELS: join(dir, "no-models") };
    const list = JSON.parse(cli(["models", "list", "--json"], undefined, env).out);
    expect(list.models).toContainEqual(expect.objectContaining({ id: "paddle", installed: false }));
    const r = cli(["ocr", "photo.pdf", "--json"], undefined, env);
    expect(r.code).toBe(1);
    const error = JSON.parse(r.out).results[0].error;
    expect(error.code).toBe("model_missing");
    expect(error.message).toContain("pdfvault models pull paddle");
  });

  test("OCR reads the model folder, and rm deletes it", async () => {
    const models = join(dir, "models");
    for (const f of ocrFiles) await cp(`${root}models/${f}`, join(models, f));
    const env = { PDFVAULT_MODELS: models };
    expect(JSON.parse(cli(["models", "--json"], undefined, env).out).models[0]).toMatchObject({ id: "paddle", installed: true });
    const r = cli(["ocr", "photo.pdf", "--json", "-o", "photo-ocr.pdf"], undefined, env);
    expect(r.code).toBe(0);
    const rm = cli(["models", "rm", "paddle"], undefined, env);
    expect(rm.code).toBe(0);
    expect(rm.err).toContain("paddle: deleted, 31 MB freed");
    for (const f of ocrFiles) expect(await Bun.file(join(models, f)).exists()).toBe(false);
    expect(cli(["models", "rm", "--all"], undefined, env).err).toContain("paddle: not downloaded");
  }, 60_000);

  test("models usage errors exit 2", () => {
    expect(cli(["models", "pull"]).code).toBe(2);
    expect(cli(["models", "pull", "nope"]).code).toBe(2);
    expect(cli(["models", "rm"]).code).toBe(2);
    expect(cli(["models", "frobnicate"]).code).toBe(2);
    expect(cli(["models", "--help"]).out).toContain("pdfvault models pull");
  });
});

describe("agent skill", () => {
  test("prints the skill that ships with this version", async () => {
    const r = cli(["skill"]);
    expect(r.code).toBe(0);
    const repo = await Bun.file(`${root}skills/pdfvault/SKILL.md`).text();
    expect(r.out.trimEnd()).toBe(repo.trimEnd());
    expect(cli(["--help"]).out).toContain("skill");
  });

  test("installing is left to npx skills; bad flags are usage errors", () => {
    const r = cli(["skill", "--install"]);
    expect(r.code).toBe(2);
    expect(r.err).toContain("npx skills add maxgfr/pdfvault");
    expect(cli(["skill", "--help"]).out).toContain("npx skills add maxgfr/pdfvault");
    expect(cli(["skill", "--dir", "x"]).code).toBe(2);
    expect(cli(["skill", "--nope"]).code).toBe(2);
  });
});
