import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";

import { extensionFor, fileKey, isPublicKey, publicKey, uploadKey } from "./keys.js";

const scope = { orgId: randomUUID(), communityId: randomUUID() };

describe("key builders", () => {
  it("build keys from UUIDs", () => {
    const id = randomUUID();
    expect(uploadKey(scope, id)).toBe(`uploads/${scope.orgId}/${scope.communityId}/${id}`);
    expect(fileKey(scope, id)).toBe(`files/${scope.orgId}/${scope.communityId}/${id}`);
    expect(publicKey(id)).toBe(`p/${id}.pdf`);
    expect(isPublicKey(publicKey(id))).toBe(true);
  });

  it("refuse a path, an empty string and a non-UUID", () => {
    for (const bad of ["../x", "", "not-a-uuid", `${randomUUID()}/..`, "a/b"]) {
      expect(() => uploadKey(scope, bad), bad).toThrow();
      expect(() => fileKey(scope, bad), bad).toThrow();
      expect(() => publicKey(bad), bad).toThrow();
    }
    expect(() => uploadKey({ ...scope, orgId: "../x" }, randomUUID())).toThrow();
    expect(() => fileKey({ ...scope, communityId: "" }, randomUUID())).toThrow();
  });

  it("builds a public key with an extension for each image type, and refuses another", () => {
    const id = randomUUID();
    expect(publicKey(id, "png")).toBe(`p/${id}.png`);
    expect(publicKey(id, "jpg")).toBe(`p/${id}.jpg`);
    expect(publicKey(id, "webp")).toBe(`p/${id}.webp`);
    for (const ext of ["png", "jpg", "webp"] as const) {
      expect(isPublicKey(publicKey(id, ext))).toBe(true);
    }
    expect(() => publicKey(id, "svg" as never)).toThrow();
    expect(isPublicKey(`p/${id}.svg`)).toBe(false);
    expect(isPublicKey(`p/${id}.png.exe`)).toBe(false);
    expect(extensionFor("image/jpeg")).toBe("jpg");
    expect(extensionFor("image/svg+xml")).toBeNull();
    expect(extensionFor("constructor")).toBeNull();
  });

  it("recognises only well-formed public keys", () => {
    expect(isPublicKey("p/../x.pdf")).toBe(false);
    expect(isPublicKey(`files/${randomUUID()}`)).toBe(false);
  });
});
