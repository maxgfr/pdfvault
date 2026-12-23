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

/** Where the body of the object around `at` starts: just after its "12 0 obj". */
function bodyBefore(b: Uint8Array, at: number): number {
  for (let i = at - 4; i > 0; i--) {
    const number = b[i - 1]! >= 0x30 && b[i - 1]! <= 0x39;
    if (number && b[i] === 0x20 && b[i + 1] === 0x6f && b[i + 2] === 0x62 && b[i + 3] === 0x6a) return i + 4;
  }
  return -1;
}

/**
 * Whether the name written at `target` is a key of a signature: a dictionary
 * that also has its /Contents or says it is a /Sig, in the object whose body
 * starts at `from`. Strings and comments are skipped whole: what they say is
 * not structure.
 */
function inSignature(b: Uint8Array, from: number, target: number): boolean {
  const open: { here: boolean; signature: boolean }[] = [];
  const isAt = (i: number, s: string) => [...s].every((c, j) => b[i + j] === c.charCodeAt(0));
  for (let i = from; i < b.length; ) {
    if (isAt(i, "<<")) {
      open.push({ here: false, signature: false });
      i += 2;
    } else if (isAt(i, ">>")) {
      const closed = open.pop();
      if (closed?.here) return closed.signature;
      if (!open.length) return false;
      i += 2;
    } else if (isAt(i, "(")) {
      for (let depth = 0; i < b.length; i++) {
        if (isAt(i, "\\")) i++;
        else if (isAt(i, "(")) depth++;
        else if (isAt(i, ")") && --depth === 0) break;
      }
      i++;
    } else if (isAt(i, "<")) {
      const end = b.indexOf(0x3e, i);
      if (end === -1) return false;
      i = end + 1;
    } else if (isAt(i, "%")) {
      while (i < b.length && b[i] !== 0x0a && b[i] !== 0x0d) i++;
    } else if (isAt(i, "/")) {
      const top = open.at(-1);
      if (i === target && top) top.here = true;
      const signature = /^\/(Contents\s*[<(]|Type\s*\/Sig\b)/.test(latin1(b.subarray(i, i + 32)));
      if (signature && top) top.signature = true;
      i++;
    } else if (!open.length && b[i]! > 0x20) {
      return false; // Not a dictionary.
    } else i++;
  }
  return false;
}

function isSigned(b: Uint8Array): boolean {
  // A signature is written in clear, even in an encrypted file: a dictionary
  // with the byte ranges it covers next to its value or its type.
  for (const at of after(b, "/ByteRange")) {
    const range = /^\s*\[\s*\d+\s+(\d+)\s+\d+\s+\d+\s*\]/.exec(latin1(b.subarray(at, at + 96)));
    if (!range || Number(range[1]) === 0) continue;
    const key = at - "/ByteRange".length;
    const body = bodyBefore(b, key);
    if (body !== -1 && inSignature(b, body, key)) return true;
  }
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
  // The last thing written: where the file's index is, then the end marker.
  return !/startxref\s+\d+\s+%%EOF/.test(latin1(b.subarray(Math.max(0, end - 2048), end)));
}

export function pdfMarks(b: Uint8Array): PdfMarks {
  return { signed: isSigned(b), protectedBy: handler(b), cut: isCut(b) };
}
