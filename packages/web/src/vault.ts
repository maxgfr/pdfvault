// Encrypted workspace: files kept in IndexedDB, sealed with XChaCha20-Poly1305
// (pqbox) under a key derived from a passphrase with Argon2id. Off by default;
// while locked the key does not exist anywhere, and names are encrypted along
// with contents.

import { runKdf } from "./runner.ts";
import {
  FORMAT_VERSION,
  VERIFIER,
  checkVerifier,
  label,
  makeVerifier,
  newSalt,
  open,
  openJson,
  seal,
  sealJson,
  sealedLooksRight,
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

/**
 * What is on this device: no vault, one this version opens, one written by an
 * `older` or `newer` version, or one whose header is `damaged`, which no
 * passphrase can open.
 */
export type VaultState = "none" | "ready" | "older" | "newer" | "damaged";

function stateOf(header: unknown): VaultState {
  if (header === undefined) return "none";
  const h = (header ?? {}) as Partial<Record<keyof Header, unknown>>;
  if (typeof h.v === "number" && h.v < FORMAT_VERSION) return "older";
  if (typeof h.v === "number" && h.v > FORMAT_VERSION) return "newer";
  const whole = h.v === FORMAT_VERSION && h.salt instanceof Uint8Array && h.salt.length === 16 && sealedLooksRight(h.verifier, VERIFIER.length);
  return whole ? "ready" : "damaged";
}

/** Why a vault in this state cannot be opened or written to. */
export const VAULT_PROBLEM: Record<Exclude<VaultState, "none" | "ready">, string> = {
  older: "this vault was saved by an earlier version of pdfvault, in a format this version cannot open",
  newer: "this vault was saved by a newer version of pdfvault: reload the page to update",
  damaged: "this vault is damaged: the part every passphrase is checked against cannot be read, so no passphrase can open it",
};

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

/**
 * Look at the header, then read or write, in one transaction: another tab
 * cannot create, replace or wipe the vault in between. `act` throws to do nothing.
 */
async function withHeader(mode: IDBTransactionMode, act: (header: unknown, t: IDBTransaction) => void): Promise<void> {
  const db = await idb();
  try {
    await new Promise<void>((resolve, reject) => {
      const t = db.transaction(["header", "files"], mode);
      let refused: unknown;
      const read = t.objectStore("header").get("header");
      read.onsuccess = () => {
        try {
          act(read.result, t);
        } catch (e) {
          refused = e;
          t.abort();
        }
      };
      t.oncomplete = () => resolve();
      t.onerror = () => reject(t.error);
      t.onabort = () => reject(refused ?? t.error);
    });
  } finally {
    db.close();
  }
}

const sameBytes = (a: Uint8Array, b: unknown) => b instanceof Uint8Array && a.length === b.length && a.every((x, i) => x === b[i]);

/** Whether the vault on this device is no longer the one of `salt`: wiped, or made again, in another tab. */
function replaced(header: unknown, salt: Uint8Array): boolean {
  const h = (header ?? {}) as Partial<Record<keyof Header, unknown>>;
  // A damaged salt tells nothing: the files may still be the ones this tab's key opens.
  if (h.v === FORMAT_VERSION && !(h.salt instanceof Uint8Array && h.salt.length === 16)) return false;
  return h.v !== FORMAT_VERSION || !sameBytes(salt, h.salt);
}

/** What to tell the user when a file could not be kept in the vault. */
export function storeFailure(e: unknown): string {
  const name = e instanceof DOMException || e instanceof Error ? e.name : "";
  if (name === "QuotaExceededError") return "storage for this site is full: the file was not saved to the vault";
  return `the file was not saved to the vault: ${e instanceof Error ? e.message : String(e)}`;
}

class VaultReplaced extends Error {
  constructor() {
    super("this vault was wiped or replaced in another tab");
  }
}

type Listener = () => void;

class Vault {
  #key: Uint8Array | null = null;
  /** The salt of the vault this key opens: tells it from one created since in another tab. */
  #salt: Uint8Array | null = null;
  /** The system's file picker is open for the vault: on a phone it hides the page. */
  #picking = false;
  #seen = 0;
  #timer: ReturnType<typeof setTimeout> | undefined;
  #listeners = new Set<Listener>();

  constructor() {
    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", () => {
        if (document.visibilityState !== "hidden") {
          // Timers stand still while a phone shows its file picker.
          if (this.#picking && Date.now() - this.#seen > AUTO_LOCK_MS) this.lock();
          this.#picking = false;
        } else if (!this.#picking) this.lock();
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
    this.#seen = Date.now();
    clearTimeout(this.#timer);
    this.#timer = setTimeout(() => this.lock(), AUTO_LOCK_MS);
  }

  get unlocked(): boolean {
    return this.#key !== null;
  }

  async #header(): Promise<unknown> {
    return tx<unknown>("header", "readonly", (s) => s.get("header"));
  }

  async state(): Promise<VaultState> {
    return stateOf(await this.#header());
  }

  /** The next time the page is hidden, it is by the file picker the vault opened: do not lock for it. */
  expectPicker() {
    this.#picking = true;
  }

  pickerClosed() {
    this.#picking = false;
  }

  #open(key: Uint8Array, salt: Uint8Array) {
    this.#key = key;
    this.#salt = salt;
    this.#touch();
    this.#emit();
  }

  async create(passphrase: string): Promise<void> {
    if (passphrase.length < 8) throw new Error("use at least 8 characters");
    const refuse = (state: VaultState) => {
      if (state === "ready") throw new Error("a vault already exists here");
      // Written by a newer version of the app (this page is out of date), or damaged: never erase it from here.
      if (state === "newer" || state === "damaged") throw new Error(VAULT_PROBLEM[state]);
    };
    refuse(await this.state());
    const salt = await newSalt();
    const key = await runKdf(passphrase, salt);
    const header: Header = { v: FORMAT_VERSION, salt, verifier: await makeVerifier(key) };
    await withHeader("readwrite", (old, t) => {
      // Another tab may have created one while the key was derived.
      refuse(stateOf(old));
      // A vault in an earlier format cannot be opened any more, and the page says so: start clean.
      if (old !== undefined) t.objectStore("files").clear();
      t.objectStore("header").put(header, "header");
    });
    this.#open(key, salt);
  }

  async unlock(passphrase: string): Promise<void> {
    const header = await this.#header();
    const state = stateOf(header);
    if (state === "none") throw new Error("there is no vault on this device");
    if (state !== "ready") throw new Error(VAULT_PROBLEM[state]);
    const { salt, verifier } = header as Header;
    const key = await runKdf(passphrase, salt);
    if (!(await checkVerifier(key, verifier))) {
      key.fill(0);
      throw new Error("wrong passphrase");
    }
    this.#open(key, salt);
  }

  lock() {
    if (!this.#key) return;
    // Dropped, not overwritten: a save still in flight keeps the bytes it was given.
    this.#key = null;
    this.#salt = null;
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
    const salt = this.#salt;
    const id = crypto.randomUUID();
    const file: VaultFile = { id, name, type, size: bytes.length, added: Date.now() };
    const stored: StoredFile = {
      v: FORMAT_VERSION,
      id,
      meta: await sealJson(key, label(`meta:${id}`), file),
      data: await seal(key, label(`data:${id}`), bytes),
    };
    // Sealed with this tab's key: in a vault made since, or whose header is damaged, nobody could open it.
    await this.#files("readwrite", (s) => s.put(stored), salt, (header) => stateOf(header) === "ready");
    this.#emit();
    return file;
  }

  /**
   * Ask the vault's files something, once sure they are the ones this tab's key
   * opens. When they are not, the tab locks: the files of the vault made since
   * would all look damaged here, and be offered for deletion.
   */
  async #files<T>(
    mode: IDBTransactionMode,
    ask: (files: IDBObjectStore) => IDBRequest<T>,
    salt = this.#salt,
    fit: (header: unknown) => boolean = () => true,
  ): Promise<T> {
    let answer: IDBRequest<T> | undefined;
    try {
      await withHeader(mode, (header, t) => {
        if (!salt || replaced(header, salt) || !fit(header)) throw new VaultReplaced();
        answer = ask(t.objectStore("files"));
      });
    } catch (e) {
      if (e instanceof VaultReplaced && this.#salt === salt) this.lock();
      throw e;
    }
    return answer!.result;
  }

  /** The files, newest first, and the ids of those that cannot be read: one of them must not hide the others. */
  async contents(): Promise<{ files: VaultFile[]; unreadable: string[] }> {
    const key = this.#need();
    const all = await this.#files<unknown[]>("readonly", (s) => s.getAll());
    const files: VaultFile[] = [];
    const unreadable: string[] = [];
    for (const record of all) {
      const id = String((record as { id?: unknown }).id);
      try {
        const f = current<StoredFile>(record);
        if (!f) throw new Error("saved by another version");
        files.push(await openJson<VaultFile>(key, label(`meta:${id}`), f.meta));
      } catch {
        unreadable.push(id);
      }
    }
    return { files: files.sort((a, b) => b.added - a.added), unreadable };
  }

  async list(): Promise<VaultFile[]> {
    return (await this.contents()).files;
  }

  async read(id: string): Promise<Uint8Array> {
    const key = this.#need();
    const f = current<StoredFile>(await this.#files<unknown>("readonly", (s) => s.get(id)));
    if (!f) throw new Error("this file is no longer in the vault");
    try {
      return await open(key, label(`data:${id}`), f.data);
    } catch {
      throw new Error("this file is damaged in the vault and cannot be opened");
    }
  }

  async remove(id: string): Promise<void> {
    this.#need();
    await this.#files("readwrite", (s) => s.delete(id));
    this.#emit();
  }

  /** Emergency wipe: forget the key and delete the whole database. */
  async wipe(): Promise<void> {
    this.#key = null;
    this.#salt = null;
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
