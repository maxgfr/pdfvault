// The part of IndexedDB the vault uses, in memory, for its tests: a transaction
// reaches the stores when it completes, and one started after it waits for it.

type Stores = Record<string, Map<string, unknown>>;
type Handler = (() => void) | null;

class Request {
  result: unknown;
  error: unknown = null;
  onsuccess: Handler = null;
  onerror: Handler = null;
}

class Transaction {
  error: unknown = null;
  oncomplete: Handler = null;
  onerror: Handler = null;
  onabort: Handler = null;
  #work: { req: Request; run: (s: Stores) => unknown }[] = [];
  #aborted = false;

  constructor(
    private readonly db: FakeIndexedDB,
    private readonly names: string[],
  ) {
    db.last = db.last.then(() => this.#play());
  }

  abort() {
    this.#aborted = true;
  }

  objectStore(name: string) {
    if (!this.names.includes(name)) throw new Error(`${name} is not in this transaction`);
    const ask = (run: (m: Map<string, unknown>) => unknown) => {
      const req = new Request();
      this.#work.push({ req, run: (s) => run(s[name]!) });
      return req;
    };
    return {
      get: (key: string) => ask((m) => m.get(key)),
      getAll: () => ask((m) => [...m.values()]),
      put: (value: { id?: string }, key?: string) => ask((m) => m.set((key ?? value.id)!, value) && key),
      delete: (key: string) => ask((m) => void m.delete(key)),
      clear: () => ask((m) => m.clear()),
    };
  }

  async #play() {
    await Promise.resolve();
    const copy: Stores = Object.fromEntries(Object.entries(this.db.stores).map(([k, m]) => [k, new Map(m)]));
    for (let next = this.#work.shift(); next && !this.#aborted; next = this.#work.shift()) {
      next.req.result = next.run(copy);
      next.req.onsuccess?.();
      await Promise.resolve();
    }
    if (this.#aborted) return this.onabort?.();
    for (const name of this.names) this.db.stores[name] = copy[name]!;
    this.oncomplete?.();
  }
}

export class FakeIndexedDB {
  stores: Stores = { header: new Map(), files: new Map() };
  last: Promise<void> = Promise.resolve();

  open() {
    const req = new Request();
    req.result = { close() {}, transaction: (names: string | string[]) => new Transaction(this, [names].flat()) };
    queueMicrotask(() => req.onsuccess?.());
    return req;
  }
}
