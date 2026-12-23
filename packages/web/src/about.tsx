import { MODEL_PACKS, megabytes, modelPackIds, packBytes, type ModelPackId } from "@pdfvault/engine";
import { useEffect, useState } from "react";
import { Icon } from "./icons.tsx";
import { isInstalled, removePack } from "./models.ts";

/** The downloaded OCR models, each with a Delete button. */
function StoredModels() {
  const [installed, setInstalled] = useState<Partial<Record<ModelPackId, boolean>>>({});
  const refresh = () =>
    void Promise.all(modelPackIds.map(async (id) => [id, await isInstalled(id).catch(() => false)] as const)).then((rows) =>
      setInstalled(Object.fromEntries(rows)),
    );
  useEffect(refresh, []);
  return (
    <ul className="files">
      {modelPackIds.map((id) => (
        <li key={id}>
          <span className="name">
            {MODEL_PACKS[id].title} <small className="hint">({MODEL_PACKS[id].license})</small>
          </span>
          <span className="size">{installed[id] ? megabytes(packBytes(id)) : "Not downloaded"}</span>
          {installed[id] ? (
            <button type="button" className="secondary small" onClick={() => void removePack(id).then(refresh)}>
              <Icon name="trash" /> Delete
            </button>
          ) : null}
        </li>
      ))}
    </ul>
  );
}

export function About() {
  return (
    <article className="tool prose">
      <header className="tool-head">
        <a href="#/" className="back">
          <Icon name="back" /> All tools
        </a>
        <h1>How pdfvault keeps files private</h1>
      </header>
      <h2>Nothing is uploaded</h2>
      <p>
        Every tool runs on your device: a Rust engine compiled to WebAssembly, in a worker inside this tab. Files are read
        from your disk into memory and written back as downloads. There is no server to send them to. When a job ends its
        worker is terminated, which frees all of its memory.
      </p>
      <h2>The browser enforces it</h2>
      <p>
        A Content Security Policy only lets this page connect to its own address, forbids inline and third-party scripts,
        forms and plugins, and requires Trusted Types. There are no analytics, fonts or scripts from anywhere else. Open
        your browser's network tab while you work: after the page loads, nothing goes out.
      </p>
      <h2>Offline</h2>
      <p>
        A service worker keeps the app on your device after the first visit, so it works in airplane mode. The page renderer,
        the Office converter and the fonts are cached the first time you use a tool that needs them. Installed, pdfvault can
        open PDFs, photos and Office files from your system's Open with menu or share sheet: the service worker hands them to
        the page without any server. A new version waits until you ask for it, or until every pdfvault tab is closed.
      </p>
      <h2>Stored on this device</h2>
      <p>
        Text recognition (OCR) needs a model that is not part of the app. The first time a tool needs it, pdfvault asks
        before downloading it from this site; it is checked against a fixed checksum and kept here, so OCR works offline
        afterwards. Delete it whenever you like: it is downloaded again, after asking, the next time.
      </p>
      <StoredModels />
      <h2>Verifiable</h2>
      <p>
        The site is built by GitHub Actions from the public repository, with a signed build provenance attestation you can
        check with <code>gh attestation verify</code>. The same engine powers the <code>pdfvault</code> command-line tool:{" "}
        <code>bunx pdfvault compress file.pdf</code>.
      </p>
      <h2>Limits</h2>
      <ul>
        <li>
          OCR reads 50 languages: Latin scripts with their accents, Chinese and Japanese, written horizontally. Its models are
          PP-OCRv6 (Apache-2.0, PaddlePaddle).
        </li>
        <li>The “extreme” compression level turns every page into an image: text is no longer selectable.</li>
        <li>Fonts are not subset, so text-heavy PDFs shrink less than image-heavy ones.</li>
        <li>Visual signatures are images, not cryptographic signatures.</li>
        <li>
          A changed copy of a digitally signed PDF no longer carries a valid signature, and a changed copy of a protected PDF is
          not protected any more. The result says so; your file stays as it was.
        </li>
        <li>
          Redaction also removes the document's properties and attached files, and takes the redacted words out of its bookmarks,
          comments, form values and link names. It cannot look for the words of a scan or a drawing, nor for another spelling: the
          result says what is left to check. Shapes that cross the edge of a box stay in the file, hidden under it, and an embedded
          font still holds the letters it had.
        </li>
        <li>
          Office to PDF lays Word, Excel and PowerPoint files out again with Typst (through office2pdf), so line and page breaks
          can differ from Office. Calibri and Cambria are drawn with Carlito and Caladea, which have the same metrics (SIL Open
          Font License 1.1: <a href="fonts/Carlito-OFL.txt">Carlito</a>, <a href="fonts/Caladea-OFL.txt">Caladea</a>). Legacy
          .doc, .xls and .ppt files and OpenDocument files are not read.
        </li>
        <li>
          The editor writes text with the Liberation fonts (SIL Open Font License 1.1, <a href="fonts/LICENSE.txt">licence</a>) when a
          document's own font lacks the letters. A changed paragraph reflows inside its own column; nothing below it moves.
        </li>
      </ul>
      <p>
        <a href="https://github.com/maxgfr/pdfvault" rel="noopener noreferrer">
          <Icon name="code" /> Source code on GitHub
        </a>
      </p>
    </article>
  );
}
