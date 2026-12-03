import { describe, expect, test } from "bun:test";
import { checkVerifier, label, makeVerifier, newSalt, open, openJson, seal, sealJson } from "./vault-crypto.ts";

const key = (fill: number) => new Uint8Array(32).fill(fill);

describe("vault crypto", () => {
  test("round trip with a bound id", async () => {
    const k = key(1);
    const data = crypto.getRandomValues(new Uint8Array(5000));
    const sealed = await seal(k, "file-1", data);
    expect(await open(k, "file-1", sealed)).toEqual(data);
    const meta = await sealJson(k, "meta-1", { name: "contrat.pdf" });
    expect(await openJson(k, "meta-1", meta)).toEqual({ name: "contrat.pdf" });
  });

  test("records are pqbox XChaCha20-Poly1305 objects with a fresh nonce each", async () => {
    const a = await seal(key(1), "file-1", new Uint8Array([1, 2, 3]));
    const b = await seal(key(1), "file-1", new Uint8Array([1, 2, 3]));
    // "PQB", format version 2, AEAD object, cipher 0x01 = XChaCha20-Poly1305
    expect(Array.from(a.slice(0, 6))).toEqual([0x50, 0x51, 0x42, 0x02, 0x31, 0x01]);
    // header, 24-byte nonce, 3 bytes of ciphertext, 16-byte tag
    expect(a.length).toBe(6 + 24 + 3 + 16);
    expect(a).not.toEqual(b);
  });

  test("wrong key, wrong id or tampered data fail", async () => {
    const k = key(1);
    const sealed = await seal(k, "file-1", new Uint8Array([1, 2, 3]));
    await expect(open(key(2), "file-1", sealed)).rejects.toThrow();
    await expect(open(k, "file-2", sealed)).rejects.toThrow();
    for (let i = 0; i < sealed.length; i++) {
      const tampered = sealed.slice();
      tampered[i]! ^= 1;
      await expect(open(k, "file-1", tampered)).rejects.toThrow();
    }
    await expect(open(k, "file-1", sealed.slice(0, -1))).rejects.toThrow();
  });

  test("verifier tells a right passphrase from a wrong one", async () => {
    const v = await makeVerifier(key(3));
    expect(await checkVerifier(key(3), v)).toBe(true);
    expect(await checkVerifier(key(4), v)).toBe(false);
  });

  test("salts are random", async () => {
    const a = await newSalt();
    expect(a.length).toBe(16);
    expect(a).not.toEqual(await newSalt());
  });

  test("labels name the app, the format version and the purpose", async () => {
    expect(label("meta:1")).toBe("pdfvault/v2/meta:1");
    const k = key(1);
    // A file's metadata does not open as its data, nor as the verifier.
    const sealed = await seal(k, label("meta:1"), new Uint8Array([1]));
    await expect(open(k, label("data:1"), sealed)).rejects.toThrow();
    await expect(open(k, label("verifier"), sealed)).rejects.toThrow();
    await expect(open(k, "pdfvault/v3/meta:1", sealed)).rejects.toThrow();
    expect(await open(k, label("meta:1"), sealed)).toEqual(new Uint8Array([1]));
  });
});
