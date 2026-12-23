import { useEffect, useState, useSyncExternalStore } from "react";
import { ConfirmButton } from "./confirm-button.tsx";
import { Icon } from "./icons.tsx";
import { bytes } from "./reports.tsx";
import { download } from "./tool-page.tsx";
import { VAULT_PROBLEM, storeFailure, vault, type VaultFile, type VaultState } from "./vault.ts";

export function VaultPage() {
  const unlocked = useSyncExternalStore((fn) => vault.subscribe(fn), () => vault.unlocked);
  const [state, setState] = useState<VaultState | null>(null);
  const [pass, setPass] = useState("");
  const [pass2, setPass2] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [files, setFiles] = useState<VaultFile[] | null>(null);
  const [unreadable, setUnreadable] = useState<string[]>([]);
  const [confirmWipe, setConfirmWipe] = useState(false);

  useEffect(() => {
    const check = () => void vault.state().then(setState, (e: unknown) => setError(`this browser does not let pdfvault store files here: ${e instanceof Error ? e.message : String(e)}`));
    check();
    return vault.subscribe(check);
  }, []);
  useEffect(() => {
    if (!unlocked) {
      setUnreadable([]);
      return setFiles(null);
    }
    const refresh = () =>
      void vault.contents().then(
        (c) => {
          setFiles(c.files);
          setUnreadable(c.unreadable);
        },
        (e: unknown) => setError(`the vault could not be read: ${e instanceof Error ? e.message : String(e)}`),
      );
    refresh();
    return vault.subscribe(refresh);
  }, [unlocked]);

  const act = async (fn: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    try {
      await fn();
      setPass("");
      setPass2("");
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const add = async (list: File[]) => {
    setError(null);
    for (const [i, f] of list.entries()) {
      try {
        await vault.add(f.name, f.type, new Uint8Array(await f.arrayBuffer()));
      } catch (e) {
        const left = list.length - i - 1;
        return setError(`${f.name}: ${storeFailure(e)}${left ? `, nor ${left} after it` : ""}`);
      }
    }
  };

  const save = async (f: VaultFile) => {
    setError(null);
    try {
      download(f.name, await vault.read(f.id));
    } catch (e) {
      setError(`${f.name}: ${e instanceof Error ? e.message : String(e)}`);
    }
  };

  const remove = async (ids: string[]) => {
    setError(null);
    try {
      for (const id of ids) await vault.remove(id);
    } catch (e) {
      setError(`not deleted: ${e instanceof Error ? e.message : String(e)}`);
    }
  };

  const exists = state === "ready";

  return (
    <article className="tool vault">
      <header className="tool-head">
        <a href="#/" className="back">
          <Icon name="back" /> All tools
        </a>
        <h1>Encrypted vault</h1>
        <p>
          Optional. Keep files in this browser, encrypted on your device with XChaCha20-Poly1305 under a key derived from your
          passphrase with Argon2id, via pqbox. It locks itself after 5 minutes idle or when you leave the tab, other than to choose the files you add. Without the
          passphrase nobody, including you, can read it.
        </p>
      </header>

      {state === "older" ? (
        <p className="caution" role="status">
          A vault is already here, but {VAULT_PROBLEM.older.replace("this vault", "it")}. Creating a new vault erases it and the files in it.
        </p>
      ) : null}
      {state === "newer" || state === "damaged" ? (
        <div className="caution" role="alert">
          <p>{`${VAULT_PROBLEM[state][0]!.toUpperCase()}${VAULT_PROBLEM[state].slice(1)}.`}</p>
          {state === "newer" ? (
            <button type="button" className="secondary small" onClick={() => location.reload()}>
              Reload the page
            </button>
          ) : null}
        </div>
      ) : null}
      {(state === null || state === "newer" || state === "damaged") && error ? <p className="error-text" role="alert">{error}</p> : null}

      {state === null || state === "newer" || state === "damaged" ? null : !unlocked ? (
        <form
          className="options narrow"
          onSubmit={(e) => {
            e.preventDefault();
            if (exists) void act(() => vault.unlock(pass));
            else if (pass !== pass2) setError("the passphrases differ");
            else void act(() => vault.create(pass));
          }}
        >
          <div className="field">
            <label htmlFor="vault-pass">{exists ? "Passphrase" : "Choose a passphrase"}</label>
            <input id="vault-pass" type="password" autoComplete={exists ? "current-password" : "new-password"} value={pass} onChange={(e) => setPass(e.currentTarget.value)} minLength={exists ? 1 : 8} required />
            {!exists ? <small>At least 8 characters. It cannot be recovered.</small> : null}
          </div>
          {!exists ? (
            <div className="field">
              <label htmlFor="vault-pass2">Repeat it</label>
              <input id="vault-pass2" type="password" autoComplete="new-password" value={pass2} onChange={(e) => setPass2(e.currentTarget.value)} required />
            </div>
          ) : null}
          {error ? <p className="error-text" role="alert">{error}</p> : null}
          <div className="actions">
            <button type="submit" className="primary" disabled={busy}>
              <Icon name={exists ? "unlock" : "lock"} /> {busy ? "Deriving key…" : exists ? "Unlock" : "Create vault"}
            </button>
          </div>
        </form>
      ) : (
        <section className="options">
          <div className="actions spread">
            <label className="secondary button file-button">
              <Icon name="file" /> Add files
              <input
                type="file"
                multiple
                aria-label="Add files to the vault"
                onClick={() => vault.expectPicker()}
                ref={(el) => {
                  const closed = () => vault.pickerClosed();
                  el?.addEventListener("cancel", closed);
                  return () => el?.removeEventListener("cancel", closed);
                }}
                onChange={(e) => {
                  vault.pickerClosed();
                  void add([...(e.currentTarget.files ?? [])]);
                  // The same file can be chosen again.
                  e.currentTarget.value = "";
                }}
              />
            </label>
            <button type="button" className="secondary" onClick={() => vault.lock()}>
              <Icon name="lock" /> Lock now
            </button>
          </div>
          {error ? <p className="error-text" role="alert">{error}</p> : null}
          {unreadable.length ? (
            <div className="caution" role="status">
              <p>
                {unreadable.length === 1 ? "1 file here cannot be read: it is" : `${unreadable.length} files here cannot be read: they are`} damaged, or saved by another version of pdfvault. The others are listed below.
              </p>
              <ConfirmButton confirm={unreadable.length === 1 ? "Delete it for good" : `Delete all ${unreadable.length} for good`} onConfirm={() => void remove(unreadable)}>
                Delete what cannot be read
              </ConfirmButton>
            </div>
          ) : null}
          {files === null ? (
            <p className="note">Opening…</p>
          ) : files.length ? (
            <ul className="files out">
              {files.map((f) => (
                <li key={f.id}>
                  <span className="name">{f.name}</span>
                  <span className="size">{bytes(f.size)}</span>
                  <button type="button" className="secondary small" onClick={() => void save(f)}>
                    <Icon name="download" /> Download
                  </button>
                  <ConfirmButton className="icon" confirm="Delete for good" onConfirm={() => void remove([f.id])} aria-label={`Delete ${f.name}`}>
                    <Icon name="trash" />
                  </ConfirmButton>
                </li>
              ))}
            </ul>
          ) : (
            <p className="note">Empty. Add files here, or use “Save to vault” on any result.</p>
          )}
        </section>
      )}

      {state !== null && state !== "none" ? (
        <section className="danger">
          <h2>Emergency wipe</h2>
          <p>Deletes the vault and everything in it from this browser, immediately. There is no undo.</p>
          {confirmWipe ? (
            <div className="actions">
              <button type="button" className="danger-button" onClick={() => void act(() => vault.wipe()).then(() => setConfirmWipe(false))}>
                Yes, wipe everything
              </button>
              <button type="button" className="secondary" onClick={() => setConfirmWipe(false)}>
                Keep it
              </button>
            </div>
          ) : (
            <button type="button" className="danger-button" onClick={() => setConfirmWipe(true)}>
              <Icon name="trash" /> Wipe the vault
            </button>
          )}
        </section>
      ) : null}
    </article>
  );
}
