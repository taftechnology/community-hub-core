import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import type { Page, Response } from "@playwright/test";
import { describe, expect, it } from "vitest";

import {
  captureBackupCodes,
  captureTotpStart,
  parseBackupCodes,
  parseTotpStart,
} from "./capture.js";
import { SecretStore } from "./secrets.js";

const SECRET = "JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP";

function fakeResponse(url: string, method: string, body: unknown): Response {
  return {
    url: () => url,
    request: () => ({ method: () => method }),
    json: () => Promise.resolve(body),
  } as unknown as Response;
}

function fakePage(responses: Response[]): Page {
  return {
    waitForResponse: async (predicate: (response: Response) => boolean) => {
      const found = responses.find((response) => predicate(response));
      if (found === undefined) {
        throw new Error("no matching response");
      }
      return found;
    },
  } as unknown as Page;
}

describe("capture parsers", () => {
  it("reads the secret from the TOTP start response", () => {
    expect(parseTotpStart({ secret: SECRET, otpauthUri: "otpauth://totp/x" })).toBe(SECRET);
  });

  it.each([null, "text", {}, { secret: "" }, { secret: 7 }, { otpauthUri: "x" }])(
    "refuses an unexpected start shape %#",
    (body) => {
      expect(() => parseTotpStart(body)).toThrow();
    },
  );

  it("reads the backup codes from the confirm response", () => {
    expect(parseBackupCodes({ backupCodes: ["AAAA", "BBBB"] })).toEqual(["AAAA", "BBBB"]);
  });

  it.each([null, {}, { backupCodes: [] }, { backupCodes: "AAAA" }, { backupCodes: ["A", 3] }])(
    "refuses an unexpected confirm shape %#",
    (body) => {
      expect(() => parseBackupCodes(body)).toThrow();
    },
  );

  it("never puts the body in the error", () => {
    try {
      parseTotpStart({ secret: 7, other: "visible-leak" });
      expect.unreachable();
    } catch (error) {
      expect((error as Error).message).not.toContain("visible-leak");
    }
  });
});

describe("capture from a page", () => {
  it("stores the TOTP secret for the identity", async () => {
    const store = new SecretStore();
    const page = fakePage([
      fakeResponse("x://h/v1/auth/second-factor/totp/start", "POST", {
        secret: SECRET,
        otpauthUri: "otpauth://totp/x",
      }),
    ]);
    await captureTotpStart(page, store, "owner", () => Promise.resolve());
    expect(store.getSecret("owner", "totpSecret")).toBe(SECRET);
  });

  it("stores the backup codes for the identity", async () => {
    const store = new SecretStore();
    const page = fakePage([
      fakeResponse("x://h/v1/auth/second-factor/totp/confirm", "POST", {
        backupCodes: ["AAAAAAAAAAAA"],
      }),
    ]);
    await captureBackupCodes(page, store, "owner", () => Promise.resolve());
    expect(store.backupCodesLeft("owner")).toBe(1);
  });

  it("refuses an unexpected shape and stores nothing", async () => {
    const store = new SecretStore();
    const page = fakePage([
      fakeResponse("x://h/v1/auth/second-factor/totp/start", "POST", { nope: true }),
    ]);
    await expect(captureTotpStart(page, store, "owner", () => Promise.resolve())).rejects.toThrow();
    expect(store.getSecret("owner", "totpSecret")).toBeUndefined();
  });
});

describe("the admin still answers in the shapes capture expects", () => {
  const source = readFileSync(
    fileURLToPath(new URL("../../../apps/admin/src/second-factor.tsx", import.meta.url)),
    "utf8",
  );

  it("reads the same fields and calls the same paths", () => {
    expect(source).toContain("body.secret");
    expect(source).toContain("body.otpauthUri");
    expect(source).toContain("body.backupCodes");
    expect(source).toContain("/v1/auth/second-factor/totp/start");
    expect(source).toContain("/v1/auth/second-factor/totp/confirm");
  });
});
