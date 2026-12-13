import { describe, expect, it } from "vitest";

import { decodeCursor, decodeInboxCursor, encodeCursor, encodeInboxCursor } from "./cursor.js";
import { SupportError } from "./error.js";

function codeOf(run: () => unknown): string {
  try {
    run();
  } catch (error) {
    return error instanceof SupportError ? error.code : `other:${String(error)}`;
  }
  return "none";
}

describe("the inbox cursor", () => {
  const cursor = {
    updatedAt: new Date("2031-03-04T05:06:07.089Z"),
    id: "0190f2b4-7c1e-7a3b-9d2e-4f6a8b0c1d2e",
  };

  it("round trips and is opaque", () => {
    const encoded = encodeInboxCursor(cursor);
    expect(encoded).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(decodeInboxCursor(encoded)).toEqual(cursor);
  });

  it("is not interchangeable with the list cursor", () => {
    const list = encodeCursor({ createdAt: cursor.updatedAt, id: cursor.id });
    expect(codeOf(() => decodeInboxCursor(list))).toBe("invalid_input");
    expect(codeOf(() => decodeCursor(encodeInboxCursor(cursor)))).toBe("invalid_input");
  });

  it("refuses anything this module did not make", () => {
    const encoded = encodeInboxCursor(cursor);
    const forged = (payload: unknown) => Buffer.from(JSON.stringify(payload)).toString("base64url");
    const tampered = [
      "",
      "not a cursor",
      "AAAA",
      `${encoded}x`,
      encoded.slice(0, -4),
      forged({ u: "2031-03-04", i: cursor.id }),
      forged({ u: cursor.updatedAt.toISOString(), i: "1; drop table app.support_requests" }),
      forged({ u: cursor.updatedAt.toISOString() }),
      forged(null),
      42,
      null,
    ];
    for (const value of tampered) {
      expect(
        codeOf(() => decodeInboxCursor(value)),
        JSON.stringify(value),
      ).toBe("invalid_input");
    }
  });
});
