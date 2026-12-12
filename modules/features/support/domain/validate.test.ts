import { describe, expect, it } from "vitest";

import { decodeCursor, encodeCursor } from "./cursor.js";
import { SupportError } from "./error.js";
import {
  parseCategory,
  parseMessage,
  parseRequestId,
  parseSubject,
  SUPPORT_CATEGORIES,
} from "./validate.js";

function codeOf(run: () => unknown): string {
  try {
    run();
  } catch (error) {
    return error instanceof SupportError ? error.code : `other:${String(error)}`;
  }
  return "none";
}

const EMOJI = "\u{1F600}";

describe("support input", () => {
  it("pin 22: a subject takes 150 code points and a message 5,000, and emoji count as one", () => {
    expect(Array.from(parseSubject("a".repeat(150)))).toHaveLength(150);
    expect(codeOf(() => parseSubject("a".repeat(151)))).toBe("invalid_input");
    expect(Array.from(parseSubject(EMOJI.repeat(150)))).toHaveLength(150);
    expect(codeOf(() => parseSubject(EMOJI.repeat(151)))).toBe("invalid_input");

    expect(Array.from(parseMessage("b".repeat(5000)))).toHaveLength(5000);
    expect(codeOf(() => parseMessage("b".repeat(5001)))).toBe("invalid_input");
    expect(Array.from(parseMessage(EMOJI.repeat(5000)))).toHaveLength(5000);
    expect(codeOf(() => parseMessage(EMOJI.repeat(5001)))).toBe("invalid_input");
  });

  it("trims, and refuses a value that is empty once trimmed", () => {
    expect(parseSubject("  Groups list  ")).toBe("Groups list");
    expect(parseMessage("\n  Hello there \n")).toBe("Hello there");
    for (const empty of ["", "   ", "\n\t "]) {
      expect(codeOf(() => parseSubject(empty))).toBe("invalid_input");
      expect(codeOf(() => parseMessage(empty))).toBe("invalid_input");
    }
  });

  it("pin 23: control characters are refused and line breaks are normalised", () => {
    expect(parseMessage("one\r\ntwo\nthree")).toBe("one\ntwo\nthree");
    for (const control of [
      "\u0000",
      "\u0007",
      "\u001B",
      "\u007F",
      "\u0085",
      "\u2028",
      "\t",
      "\r",
    ]) {
      expect(
        codeOf(() => parseMessage(`before${control}after`)),
        JSON.stringify(control),
      ).toBe("invalid_input");
      expect(
        codeOf(() => parseSubject(`before${control}after`)),
        JSON.stringify(control),
      ).toBe("invalid_input");
    }
    // A subject is one line.
    expect(codeOf(() => parseSubject("one\ntwo"))).toBe("invalid_input");
  });

  it("refuses anything that is not text", () => {
    for (const value of [undefined, null, 5, {}, ["a"]]) {
      expect(codeOf(() => parseSubject(value))).toBe("invalid_input");
      expect(codeOf(() => parseMessage(value))).toBe("invalid_input");
    }
  });

  it("takes the five categories and nothing else", () => {
    for (const category of SUPPORT_CATEGORIES) {
      expect(parseCategory(category)).toBe(category);
    }
    expect(SUPPORT_CATEGORIES).toEqual(["question", "problem", "access", "billing", "other"]);
    for (const bad of ["Question", "feedback", "", " other", null, 3]) {
      expect(codeOf(() => parseCategory(bad))).toBe("invalid_input");
    }
  });

  it("takes a request id only when it is a uuid", () => {
    const id = "0b1b6a38-5e0e-4c2a-9d1f-3f6b8f7a1c2d";
    expect(parseRequestId(id)).toBe(id);
    for (const bad of ["", "1", `${id}0`, "' or 1=1 --", null, 4]) {
      expect(codeOf(() => parseRequestId(bad))).toBe("invalid_input");
    }
  });

  it("a cursor round-trips, and a tampered one is refused before it reaches SQL", () => {
    const cursor = {
      createdAt: new Date("2031-03-04T05:06:07.089Z"),
      id: "0b1b6a38-5e0e-4c2a-9d1f-3f6b8f7a1c2d",
    };
    const encoded = encodeCursor(cursor);
    expect(encoded).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(decodeCursor(encoded)).toEqual(cursor);

    const forged = (payload: unknown) => Buffer.from(JSON.stringify(payload)).toString("base64url");
    const tampered = [
      "",
      "not a cursor",
      "AAAA",
      `${encoded}x`,
      encoded.slice(0, -4),
      forged({ c: "2031-03-04", i: cursor.id }),
      forged({ c: cursor.createdAt.toISOString(), i: "1; drop table app.support_requests" }),
      forged({ c: "2031-13-45T00:00:00.000Z", i: cursor.id }),
      forged({ c: cursor.createdAt.toISOString() }),
      forged([cursor.id]),
      forged("text"),
      "a".repeat(1025),
      42,
    ];
    for (const value of tampered) {
      expect(
        codeOf(() => decodeCursor(value)),
        JSON.stringify(value),
      ).toBe("invalid_input");
    }
  });
});
