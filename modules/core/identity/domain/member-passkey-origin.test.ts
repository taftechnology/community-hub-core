import { describe, expect, it } from "vitest";

import { IdentityError } from "./error.js";
import { androidApkKeyHashOrigin } from "./member-passkey-origin.js";

describe("androidApkKeyHashOrigin", () => {
  it("is the fingerprint's bytes in base64url without padding", () => {
    const bytes = Array.from({ length: 32 }, (_, index) => (index * 37 + 251) % 256);
    const fingerprint = bytes.map((b) => b.toString(16).padStart(2, "0").toUpperCase()).join(":");
    const encoded = Buffer.from(bytes).toString("base64url");
    expect(encoded).not.toContain("=");
    expect(androidApkKeyHashOrigin(fingerprint)).toBe(`android:apk-key-hash:${encoded}`);
  });

  it.each(["", "AA:BB", "AA".repeat(32), `${"AA:".repeat(31)}GG`, `${"AA:".repeat(32)}AA`])(
    "refuses %j",
    (fingerprint) => {
      expect(() => androidApkKeyHashOrigin(fingerprint)).toThrow(IdentityError);
    },
  );
});
