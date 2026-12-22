// Encrypted workspace: files kept in IndexedDB, sealed with XChaCha20-Poly1305
// (pqbox) under a key derived from a passphrase with Argon2id. Off by default;
// while locked the key does not exist anywhere, and names are encrypted along
// with contents.

import { runKdf } from "./runner.ts";
import {
  FORMAT_VERSION,
  checkVerifier,
  label,
  makeVerifier,
  newSalt,
  open,
  openJson,
  seal,
  sealJson,
  type Sealed,
} from "./vault-crypto.ts";

const DB = "pdfvault-vault";
const AUTO_LOCK_MS = 5 * 60 * 1000;

/**
 * The vault's header. Version 2: pqbox (Argon2id at the version's costs,
 * 64 MiB, 3 passes, 1 lane, never stored; XChaCha20-Poly1305).
 */
interface Header {
  v: typeof FORMAT_VERSION;
  salt: Uint8Array;
  verifier: Sealed;
}

/** A stored record of this format version; any other version (earlier or unknown) is not read. */
function current<T extends { v: number }>(record: unknown): T | undefined {
  return typeof record === "object" && record !== null && (record as { v?: unknown }).v === FORMAT_VERSION
    ? (record as T)
    : undefined;
}

interface StoredFile {
  v: typeof FORMAT_VERSION;
  id: string;
  meta: Sealed;
  data: Sealed;
}

export interface VaultFile {
  id: string;
  name: string;
  type: string;
  size: number;
  added: number;
}

function idb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB, 1);
    req.onupgradeneeded = () => {
      req.result.createObjectStore("header");
      req.result.createObjectStore("files", { keyPath: "id" });
    };
    req.onsuccess = () => {
      // Let a wipe from another tab proceed.
      req.result.onversionchange = () => req.result.close();
      resolve(req.result);
    };
    req.onerror = () => reject(req.error);
  });
}

async function tx<T>(store: string, mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  const db = await idb();
  try {
    return await new Promise<T>((resolve, reject) => {
      const t = db.transaction(store, mode);
      const req = fn(t.objectStore(store));
      t.oncomplete = () => resolve(req.result);
      t.onerror = () => reject(t.error);
      t.onabort = () => reject(t.error);
    });
  } finally {
    db.close();
  }
}

/** What to tell the user when a file could not be kept in the vault. */
export function storeFailure(e: unknown): string {
  const name = e instanceof DOMException || e instanceof Error ? e.name : "";
  if (name === "QuotaExceededError") return "storage for this site is full: the file was not saved to the vault";
  return `the file was not saved to the vault: ${e instanceof Error ? e.message : String(e)}`;
}

type Listener = () => void;

class Vault {
  #key: Uint8Array | null = null;
  #timer: ReturnType<typeof setTimeout> | undefined;
  #listeners = new Set<Listener>();

  constructor() {
    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", () => {
        if (document.visibilityState === "hidden") this.lock();
      });
      for (const ev of ["pointerdown", "keydown"]) addEventListener(ev, () => this.#touch(), { passive: true });
    }
  }

  subscribe(fn: Listener): () => void {
    this.#listeners.add(fn);
    return () => this.#listeners.delete(fn);
  }

  #emit() {
    for (const fn of this.#listeners) fn();
  }

  #touch() {
    if (!this.#key) return;
    clearTimeout(this.#timer);
    this.#timer = setTimeout(() => this.lock(), AUTO_LOCK_MS);
  }

  get unlocked(): boolean {
    return this.#key !== null;
  }

  async #header(): Promise<unknown> {
    return tx<unknown>("header", "readonly", (s) => s.get("header"));
  }

  async exists(): Promise<boolean> {
    return current<Header>(await this.#header()) !== undefined;
  }

  async create(passphrase: string): Promise<void> {
    if (passphrase.length < 8) throw new Error("use at least 8 characters");
    const old = await this.#header();
    if (current<Header>(old)) throw new Error("a vault already exists here");
    // Written by a newer version of the app (this page is out of date): never erase it.
    const version = (old as { v?: unknown } | undefined)?.v;
    if (typeof version === "number" && version > FORMAT_VERSION) {
      throw new Error("this vault was saved by a newer version of pdfvault: reload the page to update");
    }
    // A vault in an earlier format cannot be opened any more: start clean.
    if (old !== undefined) await tx("files", "readwrite", (s) => s.clear());
    const salt = await newSalt();
    const key = await runKdf(passphrase, salt);
    const header: Header = { v: FORMAT_VERSION, salt, verifier: await makeVerifier(key) };
    await tx("header", "readwrite", (s) => s.put(header, "header"));
    this.#key = key;
    this.#touch();
    this.#emit();
  }

  async unlock(passphrase: string): Promise<void> {
    const header = current<Header>(await this.#header());
    if (!header) throw new Error("there is no vault on this device");
    const key = await runKdf(passphrase, header.salt);
    if (!(await checkVerifier(key, header.verifier))) {
      key.fill(0);
      throw new Error("wrong passphrase");
    }
    this.#key = key;
    this.#touch();
    this.#emit();
  }

  lock() {
    if (!this.#key) return;
    // Dropped, not overwritten: a save still in flight keeps the bytes it was given.
    this.#key = null;
    clearTimeout(this.#timer);
    this.#emit();
  }

  #need(): Uint8Array {
    if (!this.#key) throw new Error("the vault is locked");
    this.#touch();
    return this.#key;
  }

  /**
   * Encrypt and keep a file. Rejects when IndexedDB refuses it: the origin
   * (maxgfr.github.io) is shared with every other app on it, so its quota can
   * be full of someone else's data. Callers say so with `storeFailure`.
   */
  async add(name: string, type: string, bytes: Uint8Array): Promise<VaultFile> {
    const key = this.#need();
    const id = crypto.randomUUID();
    const file: VaultFile = { id, name, type, size: bytes.length, added: Date.now() };
    const stored: StoredFile = {
      v: FORMAT_VERSION,
      id,
      meta: await sealJson(key, label(`meta:${id}`), file),
      data: await seal(key, label(`data:${id}`), bytes),
    };
    await tx("files", "readwrite", (s) => s.put(stored));
    this.#emit();
    return file;
  }

  async list(): Promise<VaultFile[]> {
    const key = this.#need();
    const all = await tx<unknown[]>("files", "readonly", (s) => s.getAll());
    const readable = all.map((f) => current<StoredFile>(f)).filter((f) => f !== undefined);
    const files = await Promise.all(readable.map((f) => openJson<VaultFile>(key, label(`meta:${f.id}`), f.meta)));
    return files.sort((a, b) => b.added - a.added);
  }

  async read(id: string): Promise<Uint8Array> {
    const key = this.#need();
    const f = current<StoredFile>(await tx<unknown>("files", "readonly", (s) => s.get(id)));
    if (!f) throw new Error("file not found");
    return open(key, label(`data:${id}`), f.data);
  }

  async remove(id: string): Promise<void> {
    this.#need();
    await tx("files", "readwrite", (s) => s.delete(id));
    this.#emit();
  }

  /** Emergency wipe: forget the key and delete the whole database. */
  async wipe(): Promise<void> {
    this.#key = null;
    clearTimeout(this.#timer);
    await new Promise<void>((resolve, reject) => {
      const req = indexedDB.deleteDatabase(DB);
      let stuck: ReturnType<typeof setTimeout> | undefined;
      req.onsuccess = () => {
        clearTimeout(stuck);
        resolve();
      };
      req.onerror = () => reject(req.error);
      // Another tab holding the database open delays the delete until it closes.
      req.onblocked = () => {
        stuck = setTimeout(() => reject(new Error("close other pdfvault tabs to finish the wipe")), 5000);
      };
    });
    this.#emit();
  }
}

export const vault = new Vault();
