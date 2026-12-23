import { expect, setSystemTime, test } from "bun:test";
import { pdfMarks, redactionNotes, toolById, type Engine, type Traces } from "../src/index.ts";
import { engine, fixture } from "./loader.ts";

const pdf = (body: string, end = "startxref\n9\n%%EOF\n") => new TextEncoder().encode(`%PDF-1.7\n${body}\n${end}`);

test("a plain PDF carries no mark", () => {
  // The words in a page's text are not the keys.
  expect(pdfMarks(pdf("(About /Encrypt and /ByteRange) Tj"))).toEqual({ signed: false, protectedBy: null, cut: false });
});

test("a digital signature is seen", () => {
  expect(pdfMarks(pdf("5 0 obj\n<< /Type /Sig /ByteRange [0 10 20 30] /Contents <00> >>\nendobj")).signed).toBe(true);
});

test("words that look like a signature are not one", () => {
  const signed = (body: string) => pdfMarks(pdf(body)).signed;
  // In a text, in a comment, in the content of a page.
  expect(signed("5 0 obj\n<< /Title (how to write /ByteRange [0 10 20 30] and /Contents <00>) >>\nendobj")).toBe(false);
  expect(signed("5 0 obj\n<< /A 1 % /ByteRange [0 10 20 30] /Contents <00>\n>>\nendobj")).toBe(false);
  expect(signed("5 0 obj\n<< /Length 60 >>\nstream\n/ByteRange [0 10 20 30] /Contents <00>\nendstream\nendobj")).toBe(false);
  // A field waiting for a signature, and one whose /Contents is another dictionary's.
  expect(signed("5 0 obj\n<< /ByteRange [0 0 0 0] /Contents <00> >>\nendobj")).toBe(false);
  expect(signed("5 0 obj\n<< /Contents (a note) /V << /ByteRange [0 10 20 30] >> >>\nendobj")).toBe(false);
  // Real ones: the value first and long, or written inside its field.
  expect(signed(`5 0 obj\n<</Contents <${"0".repeat(40_000)}>/ByteRange[ 0 10 40010 30 ]/M (D:2026\\)\\(>>)>>\nendobj`)).toBe(true);
  expect(signed("5 0 obj\n<< /FT /Sig /T (it's \\) mine) /V << /Contents <00> /ByteRange [0 10 20 30] >> >>\nendobj")).toBe(true);
});

test("the kind of protection is named, from a reference or a direct dictionary", () => {
  const objects = "112 0 obj\n<< /Filter /FlateDecode >>\nendobj\n12 0 obj\n<< /CF << >> /Filter /Standard /V 5 >>\nendobj\n";
  expect(pdfMarks(pdf(`${objects}trailer << /Encrypt 12 0 R >>`)).protectedBy).toBe("Standard");
  expect(pdfMarks(pdf("trailer << /Encrypt << /Filter /Adobe.PubSec /V 4 >> >>")).protectedBy).toBe("Adobe.PubSec");
});

test("a file whose end is missing is seen, padding is not a missing end", () => {
  expect(pdfMarks(pdf("1 0 obj\n<< >>\nendobj", "").slice(0, -4)).cut).toBe(true);
  // Cut in the last lines: the word alone does not make an end.
  for (const end of ["startxref\n", "startxref\n9\n", "startxref\n9\n%%E", "%%EOF is the end\n"]) expect(pdfMarks(pdf("1 0 obj", end)).cut).toBe(true);
  expect(pdfMarks(pdf("1 0 obj", "startxref\r\n9\r\n%%EOF")).cut).toBe(false);
  expect(pdfMarks(new Uint8Array([...pdf("1 0 obj"), ...new Uint8Array(5000)])).cut).toBe(false);
});

test("what the engine writes is read back: protected or not, never cut", async () => {
  const plain = await fixture("text-3.pdf");
  const locked = (await toolById.get("encrypt")!.run(engine, [plain], { userPassword: "s3cret" })).files[0]!.bytes;
  expect(pdfMarks(plain)).toEqual({ signed: false, protectedBy: null, cut: false });
  expect(pdfMarks(locked)).toEqual({ signed: false, protectedBy: "Standard", cut: false });
});

test("a password a PDF cannot hold is refused for what it is, not as a damaged file", async () => {
  const run = toolById.get("encrypt")!.run(engine, [await fixture("text-3.pdf")], { userPassword: "pass🙂word" });
  await expect(run).rejects.toMatchObject({ code: "invalid_option", message: expect.stringContaining("choose another password") });
});

test("redacted pages are named where they are in the output", async () => {
  const fake = {
    core: async (op: string) => ({
      files: [{ suffix: "", ext: "pdf", bytes: new Uint8Array() }],
      report: op === "edit" ? { pages: 4, redactedPages: [1, 3], flatten: [] } : { fonts: [], wanted: [] },
    }),
    render: async () => ({ files: [{ suffix: "", ext: "pdf", bytes: new Uint8Array() }], report: { flattenedPages: [3] } }),
  } as unknown as Engine;
  const box = (page: number) => ({ type: "redact", page, x: 0, y: 0, w: 9, h: 9 });
  const report = async (order?: number[]) =>
    (await toolById.get("edit")!.run(fake, [new Uint8Array()], { ops: JSON.stringify({ items: [box(0), box(2)], order: order?.map((page) => ({ page })) }) })).report;
  expect(await report()).toMatchObject({ redactedPages: [1, 3], flattenedPages: [3] });
  // Page 3 first and again last, page 1 left out.
  expect(await report([2, 1, 3, 2])).toMatchObject({ pages: 4, redactedPages: [1, 4], flattenedPages: [1, 4] });
});

test("an edit is told which pages the order leaves out: their words are not on show", async () => {
  const given: Record<string, unknown>[] = [];
  const fake = {
    core: async (op: string, _: Uint8Array[], options: Record<string, unknown>) => {
      if (op === "edit") given.push(options);
      return { files: [{ suffix: "", ext: "pdf", bytes: new Uint8Array() }], report: { pages: 3, flatten: [], fonts: [], wanted: [] } };
    },
  } as unknown as Engine;
  for (const order of [undefined, [{ page: 2 }, { page: 0, rotate: 90 }]]) await toolById.get("edit")!.run(fake, [new Uint8Array()], { ops: JSON.stringify({ order }) });
  expect(given.map((o) => o.kept)).toEqual([undefined, [2, 0]]);
});

test("the default date of a header is the user's day, not the one in Greenwich", async () => {
  const before = process.env.TZ;
  process.env.TZ = "Pacific/Kiritimati";
  let sent: { date?: string } = {};
  const fake = { core: async (_op: string, _in: Uint8Array[], o: { date?: string }) => ((sent = o), { files: [], report: null }) } as unknown as Engine;
  try {
    setSystemTime(new Date("2026-03-01T11:00:00Z")); // already 2 March, 01:00, in Kiritimati
    await toolById.get("header-footer")!.run(fake, [new Uint8Array()], { headerLeft: "{date}" });
  } finally {
    setSystemTime();
    if (before === undefined) delete process.env.TZ;
    else process.env.TZ = before;
  }
  expect(sent.date).toBe("2026-03-02");
});

test("a redaction says what it did outside of the pages and what is left to read", () => {
  const none = { bookmarks: 0, comments: 0, fields: 0, destinations: 0, other: 0 };
  const notes = (t: Partial<Traces>) =>
    redactionNotes({ traces: { metadata: false, attachments: 0, cleaned: none, left: none, unreadPages: [], ...t } }).join("\n");
  expect(redactionNotes({})).toEqual([]);
  expect(notes({})).toBe("");
  expect(notes({ metadata: true, attachments: 2 })).toContain("properties (title, author, dates) and 2 attached files");
  expect(notes({ cleaned: { ...none, bookmarks: 1, comments: 3, other: 1 } })).toContain("1 bookmark, 3 comments and 1 other place");
  expect(notes({ left: { ...none, fields: 1 } })).toContain("Still in the file: 1 form field.");
  const unread = notes({ unreadPages: [2, 5], left: { ...none, bookmarks: 4 } });
  expect(unread).toContain("pages 2 and 5 could not be read");
  expect(unread).toContain("Read the 4 bookmarks");
});

test("a page only the second reading doubts counts as unread, where it is in the output", async () => {
  const none = { bookmarks: 0, comments: 0, fields: 0, destinations: 0, other: 0 };
  const traces = { metadata: true, attachments: 0, cleaned: none, left: none, unreadPages: [1] };
  const file = { files: [{ suffix: "", ext: "pdf", bytes: new Uint8Array() }] };
  const fake = {
    core: async (op: string) => ({ ...file, report: op === "edit" ? { pages: 3, redactedPages: [1, 2, 3], flatten: [1], traces } : { fonts: [], wanted: [] } }),
    render: async () => ({ ...file, report: { flattenedPages: [2, 3] } }),
  } as unknown as Engine;
  const items = [0, 1, 2].map((page) => ({ type: "redact", page, x: 0, y: 0, w: 9, h: 9 }));
  const order = [{ page: 2 }, { page: 1 }, { page: 0 }];
  const r = await toolById.get("edit")!.run(fake, [new Uint8Array()], { ops: JSON.stringify({ items, order }) });
  // Page 2 was already given up on by the first reading, which said what it read there.
  expect(r.report).toMatchObject({ traces: { metadata: true, unreadPages: [1, 3] } });
});
