// What to tell the user about a file: why it did not open, and what a tool's
// result no longer has that the file did.

import { EngineError, pdfMarks } from "@pdfvault/engine";
import { isPdf } from "./pdf.ts";

/** Encrypted by something other than a password, such as a certificate: no password opens it. */
export function foreignProtection(file: Uint8Array): string | null {
  if (!isPdf(file)) return null;
  const by = pdfMarks(file).protectedBy;
  return by !== null && by !== "Standard"
    ? `This PDF is protected by “${by}”, not by a password: only the app it was made for opens it.`
    : null;
}

/** A failure in words: a wrong password, a damaged file and a protection we do not read are three different things. */
export function explain(e: unknown, file?: Uint8Array): { code: string; message: string } {
  const err = e instanceof EngineError ? e : new EngineError("internal", e instanceof Error ? e.message : String(e));
  if (file && (err.code === "password_required" || err.code === "wrong_password" || err.code === "invalid_pdf")) {
    const other = foreignProtection(file);
    if (other) return { code: "unsupported", message: other };
  }
  switch (err.code) {
    case "password_required":
      return { code: err.code, message: "This PDF is locked. Type its password." };
    case "wrong_password":
      return { code: err.code, message: "That password is not right." };
    case "invalid_pdf":
      return { code: err.code, message: `This PDF is damaged (${err.message.replace(/^not a readable PDF: /, "")}). Repair PDF may recover it.` };
    default:
      return { code: err.code, message: err.message };
  }
}

const same = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((x, i) => x === b[i]);

/** Tools meant to change the protection: they need no warning about it. */
const PROTECTION = new Set(["decrypt", "encrypt", "permissions"]);

/** What the inputs had and the result does not: a digital signature, a password. */
export function lost(toolId: string, inputs: { name: string; bytes: Uint8Array }[], outputs: { ext: string; bytes: Uint8Array }[]): string[] {
  const out = outputs[0];
  if (!out || out.ext !== "pdf") return [];
  const after = pdfMarks(out.bytes);
  return inputs.flatMap((f) => {
    if (!isPdf(f.bytes) || same(f.bytes, out.bytes)) return [];
    const before = pdfMarks(f.bytes);
    const notes: string[] = [];
    if (before.signed) notes.push(`${f.name} is digitally signed. This is a changed copy, so the signature does not count for it: keep the signed file.`);
    if (before.protectedBy && !after.protectedBy && !PROTECTION.has(toolId)) {
      notes.push(`${f.name} is protected. This copy is not: it opens without a password, with no restriction. Use Protect with password to lock it again.`);
    }
    return notes;
  });
}

/** Names without two alike, for a ZIP: the second "scan.pdf" becomes "scan (2).pdf". */
export function distinctNames(names: string[]): string[] {
  const taken = new Set<string>();
  return names.map((name) => {
    const [, base, ext] = /^(.*?)(\.[^.]*)?$/s.exec(name)!;
    let free = name;
    // macOS and Windows take "Scan.pdf" and "scan.pdf" for the same file.
    for (let n = 2; taken.has(free.toLowerCase()); n++) free = `${base} (${n})${ext ?? ""}`;
    taken.add(free.toLowerCase());
    return free;
  });
}
