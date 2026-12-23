// Facts read off a PDF's raw bytes, without opening it: whether it carries a
// digital signature, what protects it, and whether its end is missing. The
// interface uses them to say what a tool is about to undo.

export interface PdfMarks {
  /** Digitally signed: any change made to the file breaks that signature. */
  signed: boolean;
  /** The security handler that encrypts it: "Standard" is the password kind, the only one the engine opens. */
  protectedBy: string | null;
  /** Its end is missing, as after an interrupted download: pages may be gone. */
  cut: boolean;
}

const latin1 = (b: Uint8Array) => {
  let s = "";
  for (const c of b) s += String.fromCharCode(c);
  return s;
};

/** Offsets just after each occurrence of `needle` (ASCII). */
function* after(b: Uint8Array, needle: string): Generator<number> {
  const first = needle.charCodeAt(0);
  for (let at = b.indexOf(first); at !== -1; at = b.indexOf(first, at + 1)) {
    let i = 1;
    while (i < needle.length && b[at + i] === needle.charCodeAt(i)) i++;
    if (i === needle.length) yield at + i;
  }
}

function isSigned(b: Uint8Array): boolean {
  // A signature's byte ranges are written in clear, even in an encrypted file.
  for (const at of after(b, "/ByteRange")) if (/^\s*\[/.test(latin1(b.subarray(at, at + 32)))) return true;
  return false;
}

function handler(b: Uint8Array): string | null {
  const filter = (at: number) => /\/Filter\s*\/([\w.]+)/.exec(latin1(b.subarray(at, at + 4096)))?.[1] ?? "Standard";
  for (const at of after(b, "/Encrypt")) {
    const value = latin1(b.subarray(at, at + 40));
    if (/^\s*<</.test(value)) return filter(at);
    const ref = /^\s*(\d+)\s+(\d+)\s+R/.exec(value);
    if (!ref) continue;
    for (const obj of after(b, `${ref[1]} ${ref[2]} obj`)) {
      const before = b[obj - `${ref[1]} ${ref[2]} obj`.length - 1];
      // "12 0 obj" also ends "112 0 obj".
      if (before === undefined || before < 0x30 || before > 0x39) return filter(obj);
    }
    return "Standard";
  }
  return null;
}

function isCut(b: Uint8Array): boolean {
  let end = b.length;
  // Some systems pad files with zeros.
  while (end > 0 && b[end - 1]! <= 0x20) end--;
  return !/%%EOF|startxref/.test(latin1(b.subarray(Math.max(0, end - 2048), end)));
}

export function pdfMarks(b: Uint8Array): PdfMarks {
  return { signed: isSigned(b), protectedBy: handler(b), cut: isCut(b) };
}
