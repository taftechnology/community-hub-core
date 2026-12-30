import { GivingError, PAYMENT_NOT_SUCCEEDED } from "@community-hub/giving";
import { createLogger, type LogFields } from "@community-hub/observability";
import { PAYMENT_ERROR_CODES, PaymentError } from "@community-hub/payments";
import { describe, expect, it } from "vitest";

import { providerLogFields } from "./provider-log.js";

const unavailable = (cause?: unknown) => new GivingError("provider_unavailable", { cause });

describe("providerLogFields", () => {
  it("names every provider code, thrown or as a failed check's cause", () => {
    for (const code of PAYMENT_ERROR_CODES) {
      const expected = { errorCode: code.toUpperCase() };
      expect(providerLogFields(new PaymentError(code))).toEqual(expected);
      expect(providerLogFields(unavailable(new PaymentError(code)))).toEqual(expected);
    }
  });

  it("uses a fixed word for anything else, never the error's own words", () => {
    expect(providerLogFields(unavailable(PAYMENT_NOT_SUCCEEDED))).toEqual({
      errorCode: "PAYMENT_NOT_SUCCEEDED",
    });
    const forged = Object.assign(new PaymentError("not_found"), { code: "acct_synthetic" });
    for (const cause of [new Error("acct_synthetic"), "acct_synthetic", forged, undefined]) {
      expect(providerLogFields(unavailable(cause))).toEqual({ errorCode: "PROVIDER_UNKNOWN" });
    }
  });

  it("adds nothing for other failures", () => {
    expect(providerLogFields(new GivingError("not_found"))).toEqual({});
    expect(providerLogFields(new Error("synthetic"))).toEqual({});
  });

  it("survives the logger's field filter", () => {
    const lines: string[] = [];
    const logger = createLogger({ write: (line) => lines.push(line) });
    for (const cause of [
      PAYMENT_NOT_SUCCEEDED,
      undefined,
      ...PAYMENT_ERROR_CODES.map((code) => new PaymentError(code)),
    ]) {
      const fields: LogFields = providerLogFields(unavailable(cause));
      logger.info("request", fields);
      expect(JSON.parse(lines.at(-1)!)).toMatchObject(fields);
    }
    expect(logger.getDroppedFieldCount()).toBe(0);
  });
});
