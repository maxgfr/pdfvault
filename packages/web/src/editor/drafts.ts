// Edits in progress, kept in memory when the editor is left for another page,
// so that coming back finds them as they were, undo included. A reload empties
// it, after a warning (main.tsx).

import type { FormField, PageObject, Paragraph } from "@pdfvault/engine";
import { useSyncExternalStore } from "react";
import type { InFile } from "../action-panel.tsx";
import { workspace } from "../workspace.ts";
import type { ExtraFont } from "./fonts.ts";
import type { History, SrcPage, StampImage } from "./model.ts";

export interface Source extends InFile {
  /** The workspace file this came from, to put the result back in its place. */
  from?: string;
}

export interface Draft {
  file: Source;
  pages: SrcPage[];
  fields: FormField[];
  paragraphs: Paragraph[];
  objects: PageObject[];
  images: StampImage[];
  extraFonts: ExtraFont[];
  history: History;
}

class Drafts {
  #kept = new Map<string, Draft>();
  #listeners = new Set<() => void>();
  /** Whether the editor on screen holds edits that are in no file yet. */
  open = false;

  keep(d: Draft) {
    this.#kept.delete(d.file.key);
    this.#kept.set(d.file.key, d);
    // The page that replaces the editor is drawn before the editor lets go.
    for (const fn of this.#listeners) fn();
  }

  subscribe(fn: () => void): () => void {
    this.#listeners.add(fn);
    return () => this.#listeners.delete(fn);
  }

  /** Whether removing or replacing this file of yours would lose edits left in the editor. */
  has(key: string): boolean {
    const d = this.#kept.get(key);
    return d !== undefined && workspace.get(key)?.bytes === d.file.bytes;
  }

  /** The draft of this file of yours, or the latest one; it is the editor's from now on. */
  take(key?: string | null): Draft | undefined {
    this.#prune();
    const d = key ? this.#kept.get(key) : [...this.#kept.values()].at(-1);
    if (d) this.#kept.delete(d.file.key);
    return d;
  }

  get unsaved(): boolean {
    this.#prune();
    return this.open || this.#kept.size > 0;
  }

  /** A file of yours that was removed or replaced takes its draft with it. */
  #prune() {
    for (const [key, d] of this.#kept) {
      if (!d.file.from || workspace.get(d.file.from)?.bytes === d.file.bytes) continue;
      this.#kept.delete(key);
      release(d);
    }
  }
}

export function release(d: Pick<Draft, "pages" | "images">) {
  for (const p of d.pages) if (p.url) URL.revokeObjectURL(p.url);
  for (const i of d.images) URL.revokeObjectURL(i.url);
}

export const drafts = new Drafts();

/** The keys of `keys` with edits left in the editor. */
export function useDrafts(keys: string[]): Set<string> {
  const found = useSyncExternalStore(
    (fn) => drafts.subscribe(fn),
    () => keys.filter((k) => drafts.has(k)).join(" "),
  );
  return new Set(found ? found.split(" ") : []);
}
