import { describe, expect, it } from "vitest";

import {
  MEMBER_ERROR_CODES,
  MEMBER_TOKEN_SECONDS,
  memberDeleteAnswer,
  memberDeleteBody,
  memberRegisterBody,
  memberStartBody,
  memberVerifyAnswer,
  memberVerifyBody,
} from "./member.js";

const ID = "5b0a4f76-8d2e-4b52-9f43-0d8d5ec1f0a1";

describe("member contracts", () => {
  it("accepts a start body and normalises the address's surrounding space", () => {
    const parsed = memberStartBody.parse({ community: ID, email: " ada@example.com " });
    expect(parsed).toEqual({ community: ID, email: "ada@example.com" });
  });

  it("refuses a start body with an unknown field, a bad community or a bad address", () => {
    expect(memberStartBody.safeParse({ community: ID, email: "a@b.co", extra: 1 }).success).toBe(
      false,
    );
    expect(memberStartBody.safeParse({ community: "x", email: "a@b.co" }).success).toBe(false);
    expect(memberStartBody.safeParse({ community: ID, email: "nope" }).success).toBe(false);
    expect(
      memberStartBody.safeParse({ community: ID, email: `${"a".repeat(250)}@b.co` }).success,
    ).toBe(false);
  });

  it("accepts a verify body only with a six-digit code", () => {
    expect(
      memberVerifyBody.safeParse({ community: ID, email: "a@b.co", code: "123456" }).success,
    ).toBe(true);
    for (const code of ["12345", "1234567", "12345678", "12345a", "", " 12345"]) {
      expect(memberVerifyBody.safeParse({ community: ID, email: "a@b.co", code }).success).toBe(
        false,
      );
    }
  });

  it("answers a verify with the token, 30 days and the user", () => {
    expect(MEMBER_TOKEN_SECONDS).toBe(2_592_000);
    const answer = {
      token: "t",
      expiresIn: MEMBER_TOKEN_SECONDS,
      user: { id: ID, name: "Ada Lovelace", email: "ada@example.com" },
    };
    expect(memberVerifyAnswer.parse(answer)).toEqual(answer);
    expect(memberVerifyAnswer.safeParse({ ...answer, expiresIn: 900 }).success).toBe(false);
    expect(memberVerifyAnswer.safeParse({ ...answer, refreshToken: "r" }).success).toBe(false);
  });

  it("holds the register limits: name 120, address 254, phone 30", () => {
    const base = { community: ID, name: "Ada Lovelace", email: "ada@example.com" };
    expect(memberRegisterBody.safeParse(base).success).toBe(true);
    expect(memberRegisterBody.safeParse({ ...base, phone: "0400 000 000" }).success).toBe(true);
    expect(memberRegisterBody.safeParse({ ...base, name: "a".repeat(121) }).success).toBe(false);
    expect(memberRegisterBody.safeParse({ ...base, name: "a".repeat(120) }).success).toBe(true);
    expect(memberRegisterBody.safeParse({ ...base, name: "" }).success).toBe(false);
    expect(memberRegisterBody.safeParse({ ...base, phone: "1".repeat(31) }).success).toBe(false);
    expect(memberRegisterBody.safeParse({ ...base, phone: "1".repeat(30) }).success).toBe(true);
    expect(memberRegisterBody.safeParse({ ...base, extra: true }).success).toBe(false);
  });

  it("takes only the community to delete, and answers deleted true", () => {
    expect(memberDeleteBody.parse({ community: ID })).toEqual({ community: ID });
    expect(memberDeleteBody.safeParse({ community: ID, email: "a@b.co" }).success).toBe(false);
    expect(memberDeleteAnswer.parse({ deleted: true })).toEqual({ deleted: true });
    expect(memberDeleteAnswer.safeParse({ deleted: false }).success).toBe(false);
  });

  it("lists the error codes the app sees", () => {
    expect(MEMBER_ERROR_CODES).toEqual([
      "code_invalid",
      "account_blocked",
      "staff_account",
      "sole_guardian",
      "rate_limited",
    ]);
  });
});
