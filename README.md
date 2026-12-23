# pdfvault

**Private PDF and image tools that never upload your files.** Drop your PDFs, photos and Word, Excel or PowerPoint files, then compress, edit, sign, fill, redact, merge, split, protect, OCR or convert them, entirely on your device. One Rust engine compiled to WebAssembly runs both the website and the command-line tool, so they always produce the same bytes.

**→ [pdfvault.maxgfr.fr](https://pdfvault.maxgfr.fr/)** · works offline after the first visit · `bunx pdfvault --help`

[![CI](https://github.com/maxgfr/pdfvault/actions/workflows/ci.yml/badge.svg)](https://github.com/maxgfr/pdfvault/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/maxgfr/pdfvault)](https://github.com/maxgfr/pdfvault/releases)

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/home-dark.png">
  <img alt="pdfvault home page: a drop zone for PDFs and photos, with the tools below" src="docs/home-light.png" width="800">
</picture>

## Why

Online PDF tools ask you to upload contracts, payslips and scans to someone else's server. pdfvault does the same work in your browser tab, in WebAssembly, and the browser itself is told to forbid any connection to another origin. There is no backend, account, analytics or third-party script.

## How it works

Start from your files, not from a tool. Drop several PDFs, photos or a whole folder on the home page (or paste a screenshot): the page lists them with a preview (click it to read the PDF page by page) and offers what fits the selection. Compress works on a mix (each file gets the right tool), photos, PDFs and Office files combine into one PDF in the order shown, and every tool that accepts the selection is one click away. A Word, Excel or PowerPoint file (.docx, .xlsx, .pptx) converts to PDF in place, and the PDF tools take it from there. A result can replace its original in the list, so you can convert, compress, then protect, then download, without saving anything in between. An iPhone's HEIC photo becomes a JPEG where the browser can decode it (Safari); formats it cannot read (HEIC elsewhere, legacy .doc, .xls and .ppt, OpenDocument) are named with what to do instead. Once the app is installed, it is also in the system's *Open with* menu for PDFs, JPEG, PNG or WebP images and .docx, .xlsx or .pptx files, and in the share sheet: an opened file, or a shared PDF (with any photos shared alongside), lands in this list; photos shared on their own go to the scanner.

**Scan** turns a phone into a document scanner. Open the site (or the installed app: a long press on its icon offers *Scan a document*) and photograph each page. The sheet is found in the photo and straightened. Uneven light and shadows are evened out, so the paper comes out white, in color, grayscale or crisp black and white. Drag the four corners when the detection misses (a loupe shows the paper's edge under your finger), reorder or turn pages, add OCR if the text should be searchable, then share the PDF straight to Mail, Messages or Drive. On Android, photos shared from the gallery to pdfvault land in the scanner. Frames are read from the camera stream in the tab: nothing is recorded or sent.

The editor opens a PDF page by page. **Edit text**: click a paragraph of the document and change it; its old glyphs are taken out of the page and the new text reflows inside the paragraph's column (left, right, centred or justified, as it was), each character keeping the font, weight, size and colour of the one it replaces, so a bold word stays bold. Once you stop typing, the engine redraws the page with your changes: the preview is the saved result, not an approximation. **Select** also takes the page's own images and shapes: move them, resize them, delete them. A PDF usually embeds only the characters it uses: when a new character is missing (a digit in a date or an amount), the line is redrawn with the complete font installed on your device (the browser asks once for access to local fonts; the CLI looks in the system font folders), or else only that character takes the closest Liberation font (metric-compatible with Arial, Times New Roman and Courier New). Add text in any script (shaped with HarfRust, right-to-left included; for scripts the bundled fonts lack, the editor uses a font from your device or one you pick). Whiteout, boxes, freehand drawing, a drawn or imported signature, images, highlights and sticky notes (real annotations other PDF apps can edit), form filling, and reorder, rotate, duplicate, delete or insert pages from the page strip. **Redaction** removes what lies under each box from the file itself (glyphs, image pixels, shapes, annotations and form fields over it), whether the document had it or you added it since you opened it, and leaves the rest of the page as it was, text included; a second, independent reading of each redacted page (hayro) turns any page it doubts into an image. The same words then leave the bookmarks, comments, form values and link names, and the document's properties and attached files are removed; the result says what is left to check. Undo and redo cover every step. Saving runs the same `edit` command the CLI has.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/editor-dark.png">
  <img alt="The editor: a form field filled in, a highlight, added text and a sticky note on a page, with the page strip on the left" src="docs/editor-light.png" width="800">
</picture>

## Tools

| Category | Tools |
| --- | --- |
| Compress | **Compress PDF** with four levels (below), never larger than the original |
| Organize | Merge (one bookmark per file), combine PDFs, images and Office files into one PDF, split (ranges, every N pages, by bookmark), extract, delete, reorder, rotate, insert blank pages, N-up (2–16 pages per sheet) |
| Edit | **Editor**: change existing text, add text in any script, whiteout, shapes, drawing, signature and images, highlights and notes as annotations, form filling, true redaction that keeps the rest of the page selectable, page strip. **Viewer**. Crop (drag a box over the page, or type the margins), text watermark, page numbers, header and footer, visual signature (image stamp), metadata (read, edit, wipe), flatten forms, repair, compare (pixel diff per page), info |
| Security | Password protection with **AES-256** (PDF 2.0, revision 6), permissions, unlock |
| Convert | **Scan**: photos of paper → a straightened, cleaned-up PDF, Images → PDF (JPEGs embedded untouched, EXIF orientation honored), PDF → PNG/JPEG/WebP, **OCR → searchable PDF**, PDF → Markdown, text or EPUB (OCR on scanned pages), **Markdown → PDF** (headings as bookmarks, lists, tables, code; text selectable), **Office → PDF**: Word, Excel and PowerPoint (.docx, .xlsx, .pptx) laid out with Typst, text selectable (page size, orientation, which sheets or slides), **PDF/A-2b** for archiving (fonts embedded, colour profile, XMP metadata; scripts and attachments removed) |
| Images | Compress, resize, convert JPEG/PNG/WebP, strip EXIF/GPS/XMP without re-encoding, crop (drag a box over the image, or type the rectangle)/rotate/flip, in batches |

### Compression levels

| Level | What it does | Use it for |
| --- | --- | --- |
| `lossless` | Rewrites into object streams, recompresses every Flate stream at the maximum level, merges identical objects and images, drops thumbnails, metadata, XMP and JavaScript | Text, slides, vector diagrams |
| `balanced` | Plus images downsampled to 150 DPI of their real size on the page; photos to JPEG q80, flat-color art kept lossless (indexed palette) | Most documents |
| `strong` | 110 DPI, JPEG q65 | Photo-heavy files, phone scans |
| `extreme` | Every page rendered to one JPEG | Scans nothing else shrinks; text stops being selectable |

Advanced settings override the level: target DPI, JPEG quality, grayscale, keep metadata, remove attachments. An image is only replaced when the new encoding is smaller, and when the whole result is not smaller the original comes back unchanged. The report lists every image with its effective DPI and size before and after.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/compress-dark.png">
  <img alt="Compression result: −99%, 2.64 MB to 13.9 KB, with per-image details" src="docs/compress-light.png" width="640">
</picture>

## Command line

```sh
bunx pdfvault compress report.pdf --preset strong          # → report-compressed.pdf
bunx pdfvault compress "scans/*.pdf" -o small/ --json      # batch, machine-readable report
bunx pdfvault merge a.pdf b.pdf -o all.pdf
bunx pdfvault combine scan.pdf photo.jpg -o all.pdf             # PDFs and images, in order
bunx pdfvault scan page1.jpg page2.jpg --filter bw --ocr -o letter.pdf   # photos of paper → clean PDF
bunx pdfvault edit form.pdf sig.png --ops @edits.json            # the editor's JSON, see the skill
bunx pdfvault split book.pdf --mode bookmarks -o chapters/
bunx pdfvault encrypt contract.pdf --user-password '…'
bunx pdfvault pdfa thesis.pdf --json                        # → thesis-pdfa.pdf, PDF/A-2b
bunx pdfvault ocr scan.pdf && bunx pdfvault to-md scan-searchable.pdf
bunx pdfvault md2pdf "notes/*.md" -o pdf/                  # → pdf/<name>.pdf, one per file
bunx pdfvault office2pdf report.docx                       # → report.pdf (also .xlsx, .pptx)
cat in.pdf | bunx pdfvault extract - --pages 2-4 -o - > part.pdf
bunx pdfvault img strip "photos/*.jpg" -o clean/
```

OCR models are not part of the CLI. The first command that needs one asks before downloading it (31 MB for PP-OCRv6 small, checked against a pinned SHA-256; `--download` skips the question, and without a terminal the command fails with `model_missing`). It is kept in `~/.cache/pdfvault/models` (`$PDFVAULT_MODELS` moves it), and you can delete it whenever you like:

```sh
bunx pdfvault models              # what is downloaded, and where
bunx pdfvault models pull paddle  # download ahead of time
bunx pdfvault models rm paddle    # delete it (or: models rm --all)
```

Standalone binaries (macOS, Linux, Windows × arm64, x64; `brew install maxgfr/tap/pdfvault` on macOS and Linux) are on the [releases page](https://github.com/maxgfr/pdfvault/releases) with a `SHA256SUMS` file and provenance attestations (`gh attestation verify pdfvault-macos-arm64 -R maxgfr/pdfvault`).

- Every command accepts globs, `-` for stdin, `-o -` for stdout, `-o dir/` for several outputs.
- `--json` prints `{ command, ok, results: [{ input, ok, outputs, report | error }] }`. Error `code`s are stable: `invalid_pdf`, `password_required`, `wrong_password`, `limit`, `invalid_option`, `unsupported`, `image`, `model_missing`.
- Exit codes: `0` success, `1` a file failed (the others still ran), `2` usage error.
- The input is never overwritten; existing outputs only with `--force`.
- `pdfvault <command> --help` lists each command's flags; `pdfvault list` prints all commands as JSON.

## Agent skill

`skills/pdfvault/SKILL.md` teaches a coding agent to use the CLI: which level for which content, how to read the `--json` report and climb levels until a target size is met, and the limits. Install it into any agent (Claude Code, Codex, OpenCode, Cursor…) with [skills](https://github.com/vercel-labs/skills):

```sh
npx skills add maxgfr/pdfvault             # pick the agents interactively
npx skills add maxgfr/pdfvault -a codex    # or name them
```

`pdfvault skill` prints the copy that ships inside the CLI, so an agent can also read the instructions that match the installed version directly.

## How privacy is enforced

- **No network after load.** A Content Security Policy in a `<meta>` tag (GitHub Pages cannot send headers): `default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; connect-src 'self'; img-src 'self' blob: data:; worker-src 'self'; object-src 'none'; base-uri 'none'; form-action 'none'; require-trusted-types-for 'script'`, plus `referrer: no-referrer`. Trusted Types only vouch for the app's own worker and service worker. Fonts, icons, scripts and the OCR model all ship from this repository's site.
- **Checked in CI.** `scripts/check-no-network.ts` fails the build if the bundle contains an external URL that is not allowlisted with a reason, a network call to a literal URL, or a wasm module importing a network API. Playwright asserts zero cross-origin requests and zero CSP violations while every tool runs.
- **Offline.** A service worker caches the app shell on first visit; the renderer, the Office converter and the fonts are cached the first time a tool needs them. The OCR model is downloaded from the site itself only after you agree (31 MB), checked against its SHA-256 and kept in a cache app updates leave alone; the Privacy page lists it and deletes it. A new version waits until it is asked for or every pdfvault tab is closed, so a page never mixes the files of two versions. The test suite runs tools in airplane mode.
- **Memory.** Each job runs in its own Web Worker, terminated when the job ends, which frees all wasm memory. Inputs are size- and page-limited, and jobs time out.
- **Encrypted vault (optional, off by default).** Keep files in IndexedDB, encrypted on your device with XChaCha20-Poly1305 under a 256-bit key derived from your passphrase with Argon2id (64 MiB, 3 passes, 1 lane: the costs of the vault's format version, never stored), all through [pqbox](https://github.com/maxgfr/pqbox): its Rust crate derives the key in the engine's worker, its WebAssembly package encrypts each file and its name, bound to a label naming the format version and the file's id (`pdfvault/v2/data:<id>`). Records of any other format version are not read. The key stays in the page's memory while the vault is unlocked and is never stored. It locks after 5 minutes idle or when the tab is hidden (except by the file picker it opened itself), and has an emergency wipe. Without it, nothing is stored. (PDF password protection is a different thing: the PDF standard's own AES-256 encryption, which any PDF reader opens.)
- **Verifiable builds.** The site is built and tested by GitHub Actions and deployed with a build provenance attestation (`gh attestation verify index.html -R maxgfr/pdfvault` on a downloaded file). Actions are pinned by commit SHA; `cargo deny`, `osv-scanner` and a fuzzing run of the PDF parser gate every push. Frames are refused by a script guard, since `frame-ancestors` needs a header.

## Architecture

```
crates/
  core/      lopdf, image, jpeg-encoder, miniz_oxide, pqbox: every PDF and image operation;
             a content-stream interpreter for editing text and redacting, HarfRust + subsetter for writing it
  render/    hayro: rasterizing, positioned text, visual diff, the extreme level   (loaded on demand)
  ocr/       PP-OCRv6 on rten (ONNX): OCR in 50 languages                         (loaded on demand)
  office/    office2pdf (Office XML → Typst → PDF): .docx, .xlsx, .pptx to PDF     (loaded on demand;
             45 MB of wasm, 13 MB with brotli: Typst and its bundled fonts)
  wasm-*/    wasm-bindgen façades, one uniform run(op, inputs, options) each
  fixtures/  writes the generated test documents
packages/
  engine/    TypeScript API over the four wasm modules + the tool registry
  cli/       the pdfvault command (Bun), compiled per platform with bun build --compile
  web/       React 19 site bundled with Bun, Web Worker, service worker, vault
skills/pdfvault/  the agent skill
e2e/         Playwright: every tool, security, offline, CLI ↔ browser parity, vault
```

The tool registry (`packages/engine/src/tools.ts`) declares every tool once; the CLI's commands and flags and the site's forms are generated from it, so both run the same code on the same wasm. A parity test hashes the outputs of the CLI and the browser for the same input.

## Development

Requirements: Rust (pinned in `rust-toolchain.toml`, with the `wasm32-unknown-unknown` target), [wasm-pack](https://github.com/drager/wasm-pack) 0.15, [Bun](https://bun.sh) 1.2+, and `qpdf` (every PDF the Rust tests write must pass `qpdf --check`).

```sh
bun install
bun run fetch-models     # PP-OCRv6 models, Liberation, Carlito and Caladea fonts, pinned by SHA-256
bun run build:wasm       # crates → packages/engine/wasm
bun run fixtures         # generated test PDFs and images (no third-party binaries)
cargo test --workspace   # Rust, incl. qpdf --check on outputs and OCR
bun run test             # engine, CLI, vault crypto, no-network checker
bun run dev              # site at http://localhost:4173/
bun run e2e              # Playwright
bun run build:binaries macos-arm64   # standalone executable(s)
```

Fuzzing: `cd fuzz && cargo +nightly fuzz run parse`.

## Limits

- OCR reads 50 languages (Latin scripts with their accents, Chinese, Japanese), in horizontal lines; vertical text is not read.
- `extreme` turns text into pixels; run OCR on the result if it must stay searchable.
- Fonts are not subset, so text-only PDFs shrink less than image-heavy ones.
- PDF/A: the output is PDF/A-2b (not -2u or -3). A standard font that is not embedded (Helvetica, Times, Courier, Arial, Times New Roman, Courier New) is embedded as the whole Liberation font of the same metrics, about 200 KB per style; any other font that is not embedded, and an annotation without an appearance, are listed in the report's `blockers` and the file then does not claim PDF/A. Attachments are removed (PDF/A-2 allows only PDF/A attachments, which pdfvault cannot check), hidden annotations become visible and printable, device CMYK colour gets a SWOP-like CMYK profile. Check critical archives with a validator such as [veraPDF](https://verapdf.org).
- The visual signature is an image, not a cryptographic signature. A changed copy of a digitally signed PDF no longer carries a valid signature, and a changed copy of a protected PDF is not protected any more: the site says so with the result.
- A paragraph reflows inside itself, but nothing below it moves (a PDF has no flow): a paragraph made longer can run into the next one, and the editor says so. Text in vertical writing or at an angle is not offered. Bold or italic applies to a whole paragraph, not to a selection inside it.
- When a changed line needs a character its embedded font lacks and the complete font is not installed (or, in the browser, Local Font Access is unavailable or refused), that character comes from Liberation Sans, Serif or Mono, close to but not the same as fonts other than Arial, Times and Courier.
- Redaction turns a page into an image only when it cannot be sure (an image it cannot repaint, a font whose glyph positions are guessed); shapes crossing a box edge stay, hidden under it, and an embedded font still holds the letters it had (which letters, not the words).
- Redaction also removes the document's properties (Info, XMP) and every attached file, whatever they say: a title names its subject in its own words, and an attachment is often the original. Bookmarks, comments, form values, link names, link addresses and scripts lose only the redacted words (`███`; a form value is emptied, a script or an address too). A word that can still be read on a page stays there. Not found: words under the box that cannot be read (a scan without a text layer, outlined text), another spelling (initials, accents left out), the names of checkbox states, and what other pages show, in their text or drawn by their comments. The result, and the CLI's output, say how many bookmarks, comments and form fields are left to check.
- HEIC and AVIF photos are read only where the browser decodes them (Safari for HEIC): the page redraws them as JPEG. Elsewhere, and in the CLI (no HEVC decoder in pure Rust), export them as JPEG first.
- Office to PDF reads .docx, .xlsx and .pptx only. Legacy binary files (.doc, .xls, .ppt) and password-protected ones are refused with what to do instead (save as .docx, .xlsx or .pptx; remove the password), and OpenDocument (.odt, .ods, .odp) is not read yet.
- Office to PDF lays the document out again with Typst rather than with Office's own engine, so line and page breaks can differ, and some elements are approximated or left out (office2pdf lists, for example, DOCX decorative art page borders, picture crops that extend beyond the image, per-run languages); the report lists the warnings the converter gives. Fonts come from the document when it embeds them, otherwise from the bundled ones: Calibri and Cambria are drawn with the metric-compatible Carlito and Caladea, Arial, Times New Roman and Courier New with Liberation, and anything else falls back to Liberation Sans. The module is large (45 MB, 13 MB with brotli) and is downloaded the first time it is needed.
- Office to PDF output is byte-for-byte reproducible, except with PDF/A, which stamps the conversion date and time.
- The scanner finds a sheet that is lighter than what it lies on; on a white table, drag the corners. Its camera photos have the stream's resolution (often 1080p or 4K), not the camera app's. Receiving photos from the share sheet works where browsers support Web Share Target (Android), not on iOS.
- WebP output is lossless (no lossy WebP encoder in pure Rust).
- No threads in wasm: GitHub Pages cannot send the COOP/COEP headers they need.

## Credits

Built on [lopdf](https://github.com/J-F-Liu/lopdf), [hayro](https://github.com/LaurenzV/hayro), [rten](https://github.com/robertknight/rten), [image](https://github.com/image-rs/image), [jpeg-encoder](https://github.com/vstroebel/jpeg-encoder), [miniz_oxide](https://github.com/Frommi/miniz_oxide) and [pqbox](https://github.com/maxgfr/pqbox) (the vault's Argon2id and XChaCha20-Poly1305, and the model checksums), [HarfRust](https://github.com/harfbuzz/harfrust), [skrifa](https://github.com/googlefonts/fontations), [subsetter](https://github.com/typst/subsetter) and [unicode-bidi](https://github.com/servo/unicode-bidi). Office files are converted by [office2pdf](https://github.com/developer0hye/office2pdf) and laid out by [Typst](https://github.com/typst/typst). The editor writes text with the [Liberation fonts](https://github.com/liberationfonts/liberation-fonts), and Office documents use them with [Carlito](https://github.com/googlefonts/carlito) and [Caladea](https://github.com/huertatipografica/Caladea) (all SIL Open Font License 1.1). PDF/A output embeds the sRGB and CGATS 001 (SWOP-compatible) colour profiles from [Compact-ICC-Profiles](https://github.com/saucecontrol/Compact-ICC-Profiles) (CC0 1.0). The OCR models are [PP-OCRv6 small](https://huggingface.co/collections/PaddlePaddle/pp-ocrv6) by PaddlePaddle, licensed Apache-2.0, downloaded on first use. This software is based in part on the work of the Independent JPEG Group. Inspired by [PDFCraft](https://github.com/PDFCraftTool/pdfcraft) and [pdf-craft](https://github.com/oomol-lab/pdf-craft).

## License

[MIT](LICENSE)
