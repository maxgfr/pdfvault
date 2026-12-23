import { drafts } from "./editor/drafts.ts";
import { session } from "./scan/session.ts";
import { workspace } from "./workspace.ts";

/** Results not downloaded, edits and scans in progress live in this tab only. */
export const unsavedWork = () => workspace.unsaved || drafts.unsaved || session.unsaved;

/** Whatever page is open, ask before closing the tab or reloading it. */
export function guardUnsavedWork() {
  addEventListener("beforeunload", (e) => {
    if (unsavedWork()) e.preventDefault();
  });
}
