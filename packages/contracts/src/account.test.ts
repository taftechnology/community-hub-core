import { describe, expect, it } from "vitest";

import {
  ACCOUNT_ERROR_CODES,
  accountErrorBody,
  cancelEmailChangeBody,
  confirmEmailChangeBody,
  confirmEmailChangeResponse,
  endAllSessionsBody,
  readAccountProfileBody,
  readAccountProfileResponse,
  startEmailChangeBody,
  startEmailChangeResponse,
  updateAccountNameBody,
  updateAccountNameResponse,
} from "./account.js";

const USER_ID = "00000000-0000-4000-8000-000000000002";

describe("account contracts", () => {
  it("accepts valid empty bodies and rejects unknown keys on empty-body routes", () => {
    for (const schema of [readAccountProfileBody, cancelEmailChangeBody, endAllSessionsBody]) {
      expect(schema.safeParse({}).success).toBe(true);
      expect(schema.safeParse({ userId: USER_ID }).success).toBe(false);
      expect(schema.safeParse({ extra: true }).success).toBe(false);
    }
  });

  it("validates updateAccountNameBody strictly while allowing string values for domain validation", () => {
    expect(updateAccountNameBody.safeParse({ name: "Ada Lovelace" }).success).toBe(true);
    expect(updateAccountNameBody.safeParse({ name: "" }).success).toBe(true);
    expect(updateAccountNameBody.safeParse({}).success).toBe(false);
    expect(updateAccountNameBody.safeParse({ name: 123 }).success).toBe(false);
    expect(updateAccountNameBody.safeParse({ name: null }).success).toBe(false);
    expect(updateAccountNameBody.safeParse({ name: "Ada", userId: USER_ID }).success).toBe(false);
  });

  it("validates startEmailChangeBody strictly while allowing string values for format validation", () => {
    expect(startEmailChangeBody.safeParse({ newEmail: "ada@example.test" }).success).toBe(true);
    expect(startEmailChangeBody.safeParse({ newEmail: "not-an-email" }).success).toBe(true);
    expect(startEmailChangeBody.safeParse({}).success).toBe(false);
    expect(startEmailChangeBody.safeParse({ newEmail: 123 }).success).toBe(false);
    expect(
      startEmailChangeBody.safeParse({ newEmail: "ada@example.test", userId: USER_ID }).success,
    ).toBe(false);
  });

  it("validates confirmEmailChangeBody strictly while allowing string values for code validation", () => {
    expect(confirmEmailChangeBody.safeParse({ code: "12345678" }).success).toBe(true);
    expect(confirmEmailChangeBody.safeParse({ code: "bad" }).success).toBe(true);
    expect(confirmEmailChangeBody.safeParse({}).success).toBe(false);
    expect(confirmEmailChangeBody.safeParse({ code: 12345678 }).success).toBe(false);
    expect(confirmEmailChangeBody.safeParse({ code: "12345678", userId: USER_ID }).success).toBe(
      false,
    );
  });

  it("validates account response schemas strictly", () => {
    expect(
      readAccountProfileResponse.safeParse({ name: null, email: "ada@example.test" }).success,
    ).toBe(true);
    expect(
      readAccountProfileResponse.safeParse({ name: "Ada", email: "ada@example.test" }).success,
    ).toBe(true);
    expect(
      readAccountProfileResponse.safeParse({ name: null, email: "ada@example.test", extra: 1 })
        .success,
    ).toBe(false);
    expect(readAccountProfileResponse.safeParse({ email: "ada@example.test" }).success).toBe(false);

    expect(updateAccountNameResponse.safeParse({ name: "Ada" }).success).toBe(true);
    expect(updateAccountNameResponse.safeParse({ name: null }).success).toBe(false);
    expect(updateAccountNameResponse.safeParse({ name: "Ada", extra: 1 }).success).toBe(false);

    expect(startEmailChangeResponse.safeParse({}).success).toBe(true);
    expect(startEmailChangeResponse.safeParse({ sent: true }).success).toBe(false);

    expect(confirmEmailChangeResponse.safeParse({ email: "ada@example.test" }).success).toBe(true);
    expect(confirmEmailChangeResponse.safeParse({}).success).toBe(false);
    expect(
      confirmEmailChangeResponse.safeParse({ email: "ada@example.test", extra: 1 }).success,
    ).toBe(false);
  });

  it("pins the fixed account error codes", () => {
    expect([...ACCOUNT_ERROR_CODES]).toEqual([
      "invalid_request",
      "name_invalid",
      "email_invalid",
      "fresh_required",
      "recovery_session",
      "operator_account",
      "code_invalid",
      "email_unavailable",
    ]);
    for (const code of ACCOUNT_ERROR_CODES) {
      expect(accountErrorBody.safeParse({ error: code }).success).toBe(true);
      expect(accountErrorBody.safeParse({ error: code, detail: "extra" }).success).toBe(false);
    }
    expect(accountErrorBody.safeParse({ error: "unexpected_error" }).success).toBe(false);
    expect(accountErrorBody.safeParse({ code: "invalid_request" }).success).toBe(false);
  });
});
