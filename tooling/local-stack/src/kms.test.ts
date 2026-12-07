import { describe, expect, it } from "vitest";

import { createInMemoryKms } from "./kms.js";

const ctx = { key_kind: "org", org_id: "org-1", key_version: "v1" } as const;

describe("in-memory KMS", () => {
  it("round-trips a data key", async () => {
    const kms = createInMemoryKms();
    const { plaintext, blob } = await kms.generateDataKey("key-a", ctx);
    expect(plaintext.byteLength).toBe(32);
    expect(await kms.decrypt("key-a", blob, ctx)).toEqual(plaintext);
  });

  it("rejects a wrong context", async () => {
    const kms = createInMemoryKms();
    const { blob } = await kms.generateDataKey("key-a", ctx);
    await expect(kms.decrypt("key-a", blob, { ...ctx, org_id: "org-2" })).rejects.toThrow();
    await expect(kms.decrypt("key-a", blob, { ...ctx, key_version: "v2" })).rejects.toThrow();
    await expect(
      kms.decrypt("key-a", blob, { key_kind: "identity", region: "au", key_version: "v1" }),
    ).rejects.toThrow();
  });

  it("rejects a wrong key id", async () => {
    const kms = createInMemoryKms();
    const { blob } = await kms.generateDataKey("key-a", ctx);
    await expect(kms.decrypt("key-b", blob, ctx)).rejects.toThrow();
  });

  it("rejects a tampered or truncated blob", async () => {
    const kms = createInMemoryKms();
    const { blob } = await kms.generateDataKey("key-a", ctx);
    const bad = Uint8Array.from(blob);
    bad[bad.length - 1] = (bad[bad.length - 1] ?? 0) ^ 1;
    await expect(kms.decrypt("key-a", bad, ctx)).rejects.toThrow();
    await expect(kms.decrypt("key-a", blob.slice(0, 5), ctx)).rejects.toThrow();
  });

  it("uses a key per process instance: another instance cannot decrypt", async () => {
    const { blob } = await createInMemoryKms().generateDataKey("key-a", ctx);
    await expect(createInMemoryKms().decrypt("key-a", blob, ctx)).rejects.toThrow();
  });

  it("makes a fresh data key every time", async () => {
    const kms = createInMemoryKms();
    const a = await kms.generateDataKey("key-a", ctx);
    const b = await kms.generateDataKey("key-a", ctx);
    expect(a.plaintext).not.toEqual(b.plaintext);
  });
});
