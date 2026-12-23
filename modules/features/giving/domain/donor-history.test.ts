import { describe, expect, it } from "vitest";

import { donorGiftView } from "./donor-history.js";
import { GivingError } from "./error.js";

const view = (status: string, refundedCents = 0) =>
  donorGiftView({ status, amountCents: 5000, refundedCents });

describe("what a donor's own history shows for a gift", () => {
  it("is completed for a paid gift, and net of a part refund", () => {
    expect(view("paid")).toEqual({ status: "completed", amountCents: 5000 });
    expect(view("paid", 1200)).toEqual({ status: "completed", amountCents: 3800 });
  });

  it("is refunded, at the original amount, for a full refund and a lost dispute", () => {
    expect(view("paid", 5000)).toEqual({ status: "refunded", amountCents: 5000 });
    expect(view("dispute_lost")).toEqual({ status: "refunded", amountCents: 5000 });
    expect(view("dispute_lost", 1200)).toEqual({ status: "refunded", amountCents: 5000 });
    expect(view("dispute_lost", 5000)).toEqual({ status: "refunded", amountCents: 5000 });
  });

  it("is processing for review and disputed, after any part refund", () => {
    expect(view("review")).toEqual({ status: "processing", amountCents: 5000 });
    expect(view("disputed")).toEqual({ status: "processing", amountCents: 5000 });
    expect(view("disputed", 1200)).toEqual({ status: "processing", amountCents: 3800 });
    // Nothing left after the refunds: the original amount, never zero.
    expect(view("disputed", 5000)).toEqual({ status: "processing", amountCents: 5000 });
  });

  it("refuses a status that was never paid", () => {
    for (const status of ["pending", "failed", "expired", "unknown"]) {
      expect(() => view(status)).toThrow(GivingError);
    }
  });
});
