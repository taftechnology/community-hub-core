import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";

import {
  INLINE_CONTENT_TYPES,
  PUBLIC_EXTENSIONS,
  dispositionFor,
  downloadExtensionFor,
  extensionFor,
  fileKey,
  isPublicKey,
  publicKey,
  uploadKey,
} from "./keys.js";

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

describe("download names and dispositions (Task 8)", () => {
  const ELEVEN: Record<string, string> = {
    "application/pdf": "pdf",
    "image/png": "png",
    "image/jpeg": "jpg",
    "image/gif": "gif",
    "image/webp": "webp",
    "application/msword": "doc",
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document": "docx",
    "application/vnd.ms-excel": "xls",
    "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": "xlsx",
    "text/plain": "txt",
    "text/csv": "csv",
  };

  it("FU-66 maps each of the eleven types to its download extension, jpeg to jpg", () => {
    expect(Object.keys(ELEVEN)).toHaveLength(11);
    for (const [contentType, ext] of Object.entries(ELEVEN)) {
      expect(downloadExtensionFor(contentType), contentType).toBe(ext);
    }
    expect(downloadExtensionFor("image/svg+xml")).toBeNull();
    expect(downloadExtensionFor("application/zip")).toBeNull();
    expect(downloadExtensionFor("constructor")).toBeNull();
  });

  it("FU-66 leaves the public-copy map alone: the new types still have no public extension", () => {
    for (const contentType of ["image/gif", "text/csv", "text/plain", "application/msword"]) {
      expect(extensionFor(contentType), contentType).toBeNull();
    }
    expect(PUBLIC_EXTENSIONS).toEqual(["pdf", "png", "jpg", "webp"]);
  });

  it("FU-66 shows inline only the pdf and the four images, and saves everything else", () => {
    for (const contentType of [
      "application/pdf",
      "image/png",
      "image/jpeg",
      "image/gif",
      "image/webp",
    ]) {
      expect(dispositionFor(contentType, "inline"), contentType).toBe("inline");
      expect(dispositionFor(contentType, "attachment"), contentType).toBe("attachment");
    }
    for (const contentType of Object.keys(ELEVEN).filter(
      (type) => !INLINE_CONTENT_TYPES.includes(type),
    )) {
      expect(dispositionFor(contentType, "inline"), contentType).toBe("attachment");
    }
    expect(dispositionFor("text/html", "inline")).toBe("attachment");
  });
});
