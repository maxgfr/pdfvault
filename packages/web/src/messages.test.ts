import { expect, test } from "bun:test";
import { EngineError } from "@pdfvault/engine";
import { distinctNames, explain, lost } from "./messages.ts";

const pdf = (body: string) => new TextEncoder().encode(`%PDF-1.7\n${body}\nstartxref\n9\n%%EOF\n`);
const plain = pdf("1 0 obj << >> endobj");
const locked = pdf("trailer << /Encrypt << /Filter /Standard >> >>");
const certificate = pdf("trailer << /Encrypt << /Filter /Adobe.PubSec >> >>");
const signed = pdf("5 0 obj << /Type /Sig /ByteRange [0 1 2 3] >> endobj");

test("a wrong password, a damaged file and an unknown protection are three different answers", () => {
  const wrong = new EngineError("wrong_password", "wrong password");
  const damaged = new EngineError("invalid_pdf", "not a readable PDF: invalid file trailer");
  expect(explain(wrong, locked).message).toBe("That password is not right.");
  expect(explain(damaged, plain).message).toBe("This PDF is damaged (invalid file trailer). Repair PDF may recover it.");
  // The engine can only say the password is wrong: none would open it.
  expect(explain(wrong, certificate)).toEqual({ code: "unsupported", message: expect.stringContaining("Adobe.PubSec") });
});

test("a result says when it lost the signature or the password of its file", () => {
  const out = [{ ext: "pdf", bytes: plain }];
  expect(lost("compress", [{ name: "a.pdf", bytes: signed }], out)).toEqual([expect.stringContaining("digitally signed")]);
  expect(lost("compress", [{ name: "a.pdf", bytes: locked }], out)).toEqual([expect.stringContaining("without a password")]);
  expect(lost("decrypt", [{ name: "a.pdf", bytes: locked }], out)).toEqual([]);
  // The original handed back, or something that is not a PDF: nothing was lost.
  expect(lost("compress", [{ name: "a.pdf", bytes: signed }], [{ ext: "pdf", bytes: signed }])).toEqual([]);
  expect(lost("to-text", [{ name: "a.pdf", bytes: signed }], [{ ext: "txt", bytes: plain }])).toEqual([]);
});

test("no two files of a ZIP share a name", () => {
  expect(distinctNames(["scan.pdf", "Scan.pdf", "scan (2).pdf", "note", "note", ".x"])).toEqual(["scan.pdf", "Scan (2).pdf", "scan (2) (2).pdf", "note", "note (2)", ".x"]);
});
