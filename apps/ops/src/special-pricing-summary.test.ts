import type { OpsSpecialPriceView } from "@community-hub/contracts/ops-billing";
import { describe, expect, it } from "vitest";

import { SPECIAL_AMOUNT_OFF_LABEL, SPECIAL_KIND_OPTIONS } from "./messages.js";
import { specialWhat } from "./special-pricing-summary.js";

const view = (over: Partial<OpsSpecialPriceView>) =>
  ({ percentOff: null, amountMinor: 5000, ...over }) as OpsSpecialPriceView;

describe("the words for a special price", () => {
  // A fixed amount comes off the bill once, not once for each community.
  it("says an amount off is off each month", () => {
    expect(specialWhat(view({ kind: "amount_off" }))).toBe("AUD 50.00 off each month");
    expect(SPECIAL_KIND_OPTIONS.amount_off).toBe("An amount off each month");
    expect(SPECIAL_AMOUNT_OFF_LABEL).toBe("Amount off each month, in AUD");
  });

  it("says a custom price is for each community", () => {
    expect(specialWhat(view({ kind: "custom_price" }))).toBe(
      "A price of AUD 50.00 for each community a month",
    );
  });
});
