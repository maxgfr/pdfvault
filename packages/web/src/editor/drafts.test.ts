import { expect, test } from "bun:test";
import { workspace } from "../workspace.ts";
import { drafts, type Draft } from "./drafts.ts";

const draft = (key: string, bytes: Uint8Array, from?: string): Draft => ({
  file: { key, name: "a.txt", bytes, from },
  pages: [],
  fields: [],
  paragraphs: [],
  objects: [],
  images: [],
  extraFonts: [],
  history: { past: [], present: { pages: [], blanks: [], items: [], fields: {}, flattenFields: false, redaction: "remove" }, future: [] },
});

test("a file of yours with edits left in the editor is known before it is removed or replaced", () => {
  const [a, b] = workspace.add([
    { name: "a.txt", bytes: new Uint8Array([1]) },
    { name: "b.txt", bytes: new Uint8Array([2]) },
  ]);
  let told = 0;
  const stop = drafts.subscribe(() => told++);
  drafts.keep(draft(a!.key, a!.bytes, a!.key));
  // Opened from the disk, straight in the editor: no file of yours holds it.
  drafts.keep(draft("elsewhere", new Uint8Array([3])));
  stop();

  expect(told).toBe(2);
  expect([a!.key, b!.key, "elsewhere"].map((k) => drafts.has(k))).toEqual([true, false, false]);
  workspace.replace(a!.key, "a.txt", new Uint8Array([4]));
  expect(drafts.has(a!.key)).toBe(false);
  workspace.clear();
  expect(drafts.take("elsewhere")).toBeDefined();
});
