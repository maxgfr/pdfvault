// A new version is downloaded in the background and waits: taking over an open
// page would hand it files of two versions (its worker, its engine, a chunk it
// has not loaded yet). It starts when every pdfvault tab is closed, or here,
// when asked.

import { useSyncExternalStore } from "react";
import { scriptURL } from "./trusted.ts";
import { unsavedWork } from "./unsaved.ts";

type State = "none" | "ready" | "other-tabs" | "unsaved";

let state: State = "none";
let waiting: ServiceWorker | null = null;
const listeners = new Set<() => void>();

function set(next: State) {
  state = next;
  for (const fn of listeners) fn();
}

function arrived(worker: ServiceWorker | null) {
  // Without a controller this is the first visit: nothing to update.
  if (!worker || !navigator.serviceWorker.controller) return;
  waiting = worker;
  set("ready");
}

export async function registerServiceWorker() {
  const sw = navigator.serviceWorker;
  sw.addEventListener("message", (e: MessageEvent) => {
    if (e.data === "other-tabs") set("other-tabs");
  });
  const registration = await sw.register(scriptURL("./sw.js"), { scope: "./" });
  arrived(registration.waiting);
  registration.addEventListener("updatefound", () => {
    const worker = registration.installing;
    worker?.addEventListener("statechange", () => {
      if (worker.state === "installed") arrived(worker);
    });
  });
}

/** Start the new version, unless this tab holds work that a reload would lose. The worker refuses while other tabs are open. */
export function update() {
  if (unsavedWork()) return set("unsaved");
  navigator.serviceWorker.addEventListener("controllerchange", () => location.reload(), { once: true });
  waiting?.postMessage("update");
}

export const useUpdate = (): State =>
  useSyncExternalStore(
    (fn) => {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    () => state,
  );
