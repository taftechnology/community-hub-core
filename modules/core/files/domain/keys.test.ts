import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";

import { fileKey, isPublicKey, publicKey, uploadKey } from "./keys.js";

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

  it("recognises only well-formed public keys", () => {
    expect(isPublicKey("p/../x.pdf")).toBe(false);
    expect(isPublicKey(`files/${randomUUID()}`)).toBe(false);
  });
});
