import { afterEach, beforeEach, expect, test } from "bun:test";

// The query keeps other tests' stand-in for the runner out of this one.
const { runJob } = (await import(`./runner.ts?own=${process.pid}`)) as typeof import("./runner.ts");

const given = Object.fromEntries(["location", "fetch", "Worker"].map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)]));
const compileStreaming = WebAssembly.compileStreaming;
let started: string[];
let load: () => void;

beforeEach(() => {
  started = [];
  const loaded = new Promise<void>((resolve) => (load = resolve));
  const stand = (key: string, value: unknown) => Object.defineProperty(globalThis, key, { configurable: true, value });
  stand("location", new URL("http://localhost/pdfvault/"));
  stand("fetch", async (url: URL) => url.pathname);
  stand(
    "Worker",
    class {
      onmessage: ((e: { data: unknown }) => void) | null = null;
      constructor(_url: string, o: { name: string }) {
        started.push(o.name);
      }
      postMessage() {
        queueMicrotask(() => this.onmessage?.({ data: { type: "done", files: [], report: null } }));
      }
      terminate() {}
    },
  );
  WebAssembly.compileStreaming = async () => {
    await loaded;
    return {} as WebAssembly.Module;
  };
});
afterEach(() => {
  WebAssembly.compileStreaming = compileStreaming;
  for (const [key, was] of Object.entries(given)) {
    if (was) Object.defineProperty(globalThis, key, was);
    else Reflect.deleteProperty(globalThis, key);
  }
});

test("a job given up while its module loads never starts, and says nothing more", async () => {
  const ctrl = new AbortController();
  const said: string[] = [];
  const job = runJob("pdf2img", [new Uint8Array()], {}, ["render"], (label) => said.push(label), ctrl.signal);
  ctrl.abort();
  load();
  await expect(job).rejects.toThrow("cancelled");
  expect(started).toEqual([]);
  expect(said).toEqual(["Starting the engine"]);

  expect((await runJob("pdf2img", [new Uint8Array()], {}, ["render"], () => {})).files).toEqual([]);
  expect(started).toEqual(["pdfvault-pdf2img"]);
});
