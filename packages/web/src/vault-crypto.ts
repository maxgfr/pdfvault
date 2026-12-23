// Encrypted workspace crypto, all through pqbox (https://github.com/maxgfr/pqbox).
// The passphrase goes through Argon2id (pqbox in the Rust engine, in a
// worker, at the costs of the format version); the 32 derived bytes are the
// XChaCha20-Poly1305 key, held in this page's memory while the vault is
// unlocked. Every record is a pqbox AEAD object (header, random 192-bit nonce,
// ciphertext, tag) bound to a label `pdfvault/v2/<purpose>` (with the record's
// id) as additional data, so records cannot be swapped around or taken for
// another kind. pqbox (its WebAssembly embedded) is loaded the first time the
// vault needs it.

/** The vault's format version: the only one this version writes and reads. */
export const FORMAT_VERSION = 2;

/** `pdfvault/v2/<purpose>`: authenticated with what it seals. */
export const label = (purpose: string) => `pdfvault/v${FORMAT_VERSION}/${purpose}`;

export const VERIFIER = "pdfvault-vault";

/** A record sealed with the vault key: pqbox's ciphertext object. */
export type Sealed = Uint8Array;

/**
 * Whether a stored value has the shape of what `seal` writes for `plainLength`
 * bytes: "PQB", format 2, AEAD, XChaCha20-Poly1305, 24-byte nonce, ciphertext,
 * 16-byte tag. A value that does not is damaged, whatever the passphrase.
 */
export function sealedLooksRight(sealed: unknown, plainLength: number): boolean {
  return sealed instanceof Uint8Array && sealed.length === 6 + 24 + plainLength + 16 && [0x50, 0x51, 0x42, 0x02, 0x31, 0x01].every((b, i) => sealed[i] === b);
}

type Pqbox = typeof import("pqbox");
let loading: Promise<Pqbox> | undefined;

export function pqbox(): Promise<Pqbox> {
  loading ??= import("pqbox");
  return loading;
}

/** A random 16-byte salt for the passphrase's Argon2id. */
export async function newSalt(): Promise<Uint8Array> {
  return (await pqbox()).passwordGenerateSalt();
}

export async function seal(key: Uint8Array, aad: string, plain: Uint8Array): Promise<Sealed> {
  const { encrypt } = await pqbox();
  return encrypt(key, plain, { aad: new TextEncoder().encode(aad) });
}

/** Throws if the key is wrong, the label is another one or a single bit was altered. */
export async function open(key: Uint8Array, aad: string, sealed: Sealed): Promise<Uint8Array> {
  const { decrypt } = await pqbox();
  return decrypt(key, sealed, { aad: new TextEncoder().encode(aad) });
}

export const sealJson = (key: Uint8Array, aad: string, value: unknown) =>
  seal(key, aad, new TextEncoder().encode(JSON.stringify(value)));

export async function openJson<T>(key: Uint8Array, aad: string, sealed: Sealed): Promise<T> {
  return JSON.parse(new TextDecoder().decode(await open(key, aad, sealed))) as T;
}

export const makeVerifier = (key: Uint8Array) => seal(key, label("verifier"), new TextEncoder().encode(VERIFIER));

export async function checkVerifier(key: Uint8Array, sealed: Sealed): Promise<boolean> {
  try {
    return new TextDecoder().decode(await open(key, label("verifier"), sealed)) === VERIFIER;
  } catch {
    return false;
  }
}
