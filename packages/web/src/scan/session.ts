// The pages of the scan in progress, kept in memory only, like the workspace:
// leaving the scanner and coming back finds them, a reload empties it.

import { useSyncExternalStore } from "react";
import { runJob } from "../runner.ts";
import { classify, isImage, isPdf, redrawAsJpeg, workspace } from "../workspace.ts";

/** Corners in pixels of the upright photo: top-left, top-right, bottom-right, bottom-left. */
export type Quad = [number, number][];
export type Filter = "color" | "gray" | "bw" | "original";
export type Turn = 0 | 90 | 180 | 270;

export interface ScanPage {
  key: string;
  bytes: Uint8Array;
  /** Object URL of the photo. */
  photo: string;
  width?: number;
  height?: number;
  corners?: Quad;
  /** Whether detection found a sheet, rather than a default frame. */
  found?: boolean;
  rotate: Turn;
  /** Object URL of the straightened, filtered page. */
  preview?: string;
  error?: string;
}

interface Detection {
  corners: Quad;
  found: boolean;
  width: number;
  height: number;
}

/** Previews are small: they only have to look right. */
const PREVIEW_SIDE = 900;

// Two jobs at a time: ten imported photos must not start twenty workers on a phone.
let running = 0;
const waiting: (() => void)[] = [];
async function queued<T>(job: () => Promise<T>): Promise<T> {
  if (running >= 2) await new Promise<void>((go) => waiting.push(go));
  running++;
  try {
    return await job();
  } finally {
    running--;
    waiting.shift()?.();
  }
}

type Listener = () => void;

class ScanSession {
  #pages: ScanPage[] = [];
  #filter: Filter = "color";
  /** The pages the last PDF was made from. */
  #exported: Uint8Array[] = [];
  #listeners = new Set<Listener>();
  /** Bumped on every change to a page, so a slow preview never overwrites a newer one. */
  #generation = new Map<string, number>();

  subscribe(fn: Listener): () => void {
    this.#listeners.add(fn);
    return () => this.#listeners.delete(fn);
  }

  get pages(): ScanPage[] {
    return this.#pages;
  }

  get filter(): Filter {
    return this.#filter;
  }

  get(key: string): ScanPage | undefined {
    return this.#pages.find((p) => p.key === key);
  }

  #set(pages: ScanPage[]) {
    this.#pages = pages;
    for (const fn of this.#listeners) fn();
  }

  #patch(key: string, patch: Partial<ScanPage>) {
    this.#set(this.#pages.map((p) => (p.key === key ? { ...p, ...patch } : p)));
  }

  /** Whether a photo, perhaps taken here and kept nowhere else, is in no PDF yet. */
  get unsaved(): boolean {
    return this.#pages.some((p) => !this.#exported.includes(p.bytes));
  }

  exported(photos: Uint8Array[]) {
    this.#exported = photos;
  }

  setFilter(filter: Filter) {
    this.#filter = filter;
    for (const fn of this.#listeners) fn();
    for (const p of this.#pages) void this.#preview(p.key);
  }

  /** Add photos; each is then searched for a sheet in the background. */
  add(photos: Uint8Array[]): ScanPage[] {
    const added = photos.map((bytes) => ({
      key: crypto.randomUUID(),
      bytes,
      photo: URL.createObjectURL(new Blob([bytes as BlobPart])),
      rotate: 0 as Turn,
    }));
    this.#set([...this.#pages, ...added]);
    for (const p of added) void this.detect(p.key);
    return added;
  }

  /** Look for the sheet again, discarding the corners set by hand. */
  async detect(key: string) {
    const page = this.get(key);
    if (!page) return;
    try {
      const r = await queued(() => runJob("core:scan-detect", [page.bytes], {}, [], () => {}));
      const d = (r.report as { pages: Detection[] }).pages[0]!;
      if (!this.get(key)) return;
      this.#patch(key, { corners: d.corners, found: d.found, width: d.width, height: d.height, error: undefined });
      await this.#preview(key);
    } catch (e) {
      this.#patch(key, { error: e instanceof Error ? e.message : String(e) });
    }
  }

  setCorners(key: string, corners: Quad) {
    this.#patch(key, { corners });
    void this.#preview(key);
  }

  /** The whole photo, for pages shot straight on or already cropped. */
  wholePhoto(key: string) {
    const p = this.get(key);
    if (!p?.width || !p.height) return;
    this.setCorners(key, [
      [0, 0],
      [p.width, 0],
      [p.width, p.height],
      [0, p.height],
    ]);
  }

  turn(key: string) {
    const p = this.get(key);
    if (!p) return;
    this.#patch(key, { rotate: ((p.rotate + 90) % 360) as Turn });
    void this.#preview(key);
  }

  move(key: string, by: number) {
    const at = this.#pages.findIndex((p) => p.key === key);
    const to = at + by;
    if (at < 0 || to < 0 || to >= this.#pages.length) return;
    const next = [...this.#pages];
    const [item] = next.splice(at, 1);
    next.splice(to, 0, item!);
    this.#set(next);
  }

  remove(key: string) {
    const p = this.get(key);
    if (!p) return;
    this.#release(p);
    this.#generation.delete(key);
    this.#set(this.#pages.filter((x) => x.key !== key));
  }

  clear() {
    for (const p of this.#pages) this.#release(p);
    this.#generation.clear();
    this.#exported = [];
    this.#set([]);
  }

  #release(p: ScanPage) {
    URL.revokeObjectURL(p.photo);
    if (p.preview) URL.revokeObjectURL(p.preview);
  }

  /** What the engine needs to make the PDF exactly as previewed. */
  settings(): { corners?: Quad; rotate: Turn }[] {
    return this.#pages.map((p) => ({ corners: p.corners, rotate: p.rotate }));
  }

  async #preview(key: string) {
    const page = this.get(key);
    if (!page?.corners) return;
    const gen = (this.#generation.get(key) ?? 0) + 1;
    this.#generation.set(key, gen);
    try {
      const r = await queued(() =>
        runJob(
          "core:scan",
          [page.bytes],
          { pages: [{ corners: page.corners, rotate: page.rotate }], filter: this.#filter, maxSide: PREVIEW_SIDE, quality: 80 },
          [],
          () => {},
        ),
      );
      if (this.#generation.get(key) !== gen) return;
      const old = this.get(key)?.preview;
      if (old) URL.revokeObjectURL(old);
      this.#patch(key, { preview: URL.createObjectURL(new Blob([r.files[0]!.bytes as BlobPart])), error: undefined });
    } catch (e) {
      if (this.#generation.get(key) === gen) this.#patch(key, { error: e instanceof Error ? e.message : String(e) });
    }
  }
}

export const session = new ScanSession();

export function useScanPages(): ScanPage[] {
  return useSyncExternalStore(
    (fn) => session.subscribe(fn),
    () => session.pages,
  );
}

export function useScanFilter(): Filter {
  return useSyncExternalStore(
    (fn) => session.subscribe(fn),
    () => session.filter,
  );
}

/**
 * Photos the engine reads go in as they are. Others (HEIC on an iPhone, say)
 * are redrawn as JPEG when this browser can decode them.
 */
export async function photoBytes(file: Blob, name: string): Promise<Uint8Array> {
  const bytes = new Uint8Array(await file.arrayBuffer());
  if (isImage(bytes)) return bytes;
  const jpeg = await redrawAsJpeg(file);
  if (jpeg) return jpeg;
  throw new Error(classify(name, bytes).problem ?? "This file is not a photo.");
}

/** Where the service worker leaves files shared to the app (see sw.ts). */
export const INBOX = "pdfvault-inbox";

/**
 * Take the files another app shared to pdfvault: photos alone join the scan;
 * a PDF or anything else among them sends them all to your files. The inbox
 * is emptied right away. Returns how many photos joined the scan.
 */
export async function takeShared(): Promise<number> {
  if (!("caches" in self)) return 0;
  const cache = await caches.open(INBOX);
  const shared: { name: string; blob: Blob; bytes: Uint8Array }[] = [];
  for (const req of await cache.keys()) {
    const res = await cache.match(req);
    if (!res) continue;
    const blob = await res.blob();
    shared.push({ name: decodeURIComponent(res.headers.get("x-name") ?? "shared"), blob, bytes: new Uint8Array(await blob.arrayBuffer()) });
  }
  await caches.delete(INBOX);
  const photos = shared.some((f) => isPdf(f.bytes)) ? [] : await Promise.all(shared.map((f) => photoBytes(f.blob, f.name))).catch(() => []);
  if (photos.length) session.add(photos);
  else if (shared.length) workspace.add(shared);
  return photos.length;
}
