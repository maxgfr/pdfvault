import type { ModuleName } from "@pdfvault/engine";
import { EngineError } from "@pdfvault/engine";
import { scriptURL } from "./trusted.ts";
import type { JobMessage, JobRequest } from "./worker.ts";

export interface JobResult {
  files: { suffix: string; ext: string; bytes: Uint8Array }[];
  report: unknown;
}

const TIMEOUT_MS = 20 * 60 * 1000;
const compiled = new Map<ModuleName, Promise<WebAssembly.Module>>();
const LOADING: Record<ModuleName, string> = { core: "engine", render: "page renderer", ocr: "text recognition", office: "Office converter" };

/** Compile each wasm module once per page load; workers reuse the result. */
function compile(name: ModuleName): Promise<WebAssembly.Module> {
  let p = compiled.get(name);
  if (!p) {
    p = WebAssembly.compileStreaming(fetch(new URL(`./wasm/${name}.wasm`, location.href))).catch((e: unknown) => {
      const why = navigator.onLine ? "If pdfvault was updated since this page opened, close its tabs and open it again." : "You are offline, and this part was not used before on this device.";
      throw new EngineError("internal", `The ${LOADING[name]} could not be loaded. ${why} (${e instanceof Error ? e.message : String(e)})`);
    });
    p.catch(() => compiled.delete(name));
    compiled.set(name, p);
  }
  return p;
}

export function warmUp(name: ModuleName) {
  void compile(name).catch(() => {});
}

export async function runJob(
  toolId: string,
  inputs: Uint8Array[],
  options: JobRequest["options"],
  heavy: ModuleName[],
  onProgress: (label: string, fraction: number | null) => void,
  signal?: AbortSignal,
): Promise<JobResult> {
  const cancelled = () => new EngineError("internal", "cancelled");
  const modules: JobRequest["modules"] = {};
  for (const name of ["core", ...heavy] as ModuleName[]) {
    // Loading a module takes a while: the job may be given up in the meantime.
    if (signal?.aborted) throw cancelled();
    onProgress(name === "core" ? "Starting the engine" : `Loading the ${LOADING[name]}`, null);
    modules[name] = await compile(name);
  }
  if (signal?.aborted) throw cancelled();
  const worker = new Worker(scriptURL("./worker.js"), { type: "module", name: `pdfvault-${toolId}` });
  return new Promise<JobResult>((resolve, reject) => {
    const finish = () => {
      clearTimeout(timer);
      worker.terminate();
      signal?.removeEventListener("abort", abort);
    };
    const abort = () => {
      finish();
      reject(cancelled());
    };
    const timer = setTimeout(() => {
      finish();
      reject(new EngineError("limit", "this took more than 20 minutes and was stopped"));
    }, TIMEOUT_MS);
    signal?.addEventListener("abort", abort);
    worker.onmessage = (e: MessageEvent<JobMessage>) => {
      const m = e.data;
      if (m.type === "progress") onProgress(m.label, m.total ? m.done / m.total : null);
      else if (m.type === "loading") onProgress(`Loading ${m.module}`, null);
      else if (m.type === "done") {
        finish();
        resolve({ files: m.files, report: m.report });
      } else {
        finish();
        reject(new EngineError(m.code as EngineError["code"], m.message, m.pack));
      }
    };
    worker.onerror = (e) => {
      finish();
      reject(new EngineError("internal", e.message || "the worker crashed (out of memory?)"));
    };
    onProgress("Working", null);
    // Copies, not transfers: the page keeps its files for another run.
    worker.postMessage({ toolId, inputs: inputs.map((i) => i.slice()), options, modules } satisfies JobRequest);
  });
}

/** Argon2id (pqbox, in the Rust engine, at the vault format's costs) in a worker: the 32-byte vault key. */
export async function runKdf(passphrase: string, salt: Uint8Array): Promise<Uint8Array> {
  const result = await runJob("core:kdf", [salt], { passphrase }, [], () => {});
  const key = result.files[0]?.bytes;
  if (!key || key.length !== 32) throw new EngineError("internal", "key derivation failed");
  return key;
}

/** Pack several outputs into one ZIP (Rust's deterministic writer). */
export async function zipFiles(files: { name: string; bytes: Uint8Array }[]): Promise<Uint8Array> {
  const r = await runJob("core:zip", files.map((f) => f.bytes), { names: files.map((f) => f.name) }, [], () => {});
  return r.files[0]!.bytes;
}

/** Report-only core calls (document info before a run, metadata prefill, form fields). */
export async function coreReport<T>(op: "info" | "meta-read" | "form-fields" | "text-runs", input: Uint8Array, options: Record<string, string | undefined> = {}): Promise<T> {
  return (await runJob(`core:${op}`, [input], options, [], () => {})).report as T;
}
