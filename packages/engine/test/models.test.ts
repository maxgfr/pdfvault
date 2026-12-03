import { describe, expect, test } from "bun:test";
import { sha256Hex } from "../src/models.ts";

describe("model checksums", () => {
  test("SHA-256 through pqbox matches the FIPS 180-4 examples", async () => {
    expect(await sha256Hex(new Uint8Array())).toBe("e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
    expect(await sha256Hex(new TextEncoder().encode("abc"))).toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
  });

  test("one flipped bit gives another checksum", async () => {
    const bytes = new Uint8Array(1 << 20).fill(7);
    const pinned = await sha256Hex(bytes);
    bytes[12345]! ^= 1;
    expect(await sha256Hex(bytes)).not.toBe(pinned);
  });
});
