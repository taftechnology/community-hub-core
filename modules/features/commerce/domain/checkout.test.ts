import { describe, expect, it } from "vitest";

import { parseBuyer, returnState, splitName } from "./checkout.js";
import { CommerceError } from "./error.js";

const good = {
  name: "  Given   Family Two ",
  email: " Buyer@Example.org ",
  phone: "(0491) 570-006",
  note: " Ring first\r\nthen knock ",
};

describe("parseBuyer", () => {
  it("keeps the details as a contact would", () => {
    expect(parseBuyer(good)).toEqual({
      name: "Given Family Two",
      email: "buyer@example.org",
      phone: "0491 570006",
      note: "Ring first\nthen knock",
    });
    expect(splitName("Given Family Two")).toEqual({ given: "Given", family: "Family Two" });
  });

  it("needs no phone and no note", () => {
    const buyer = parseBuyer({ name: "Given Family", email: "a@example.org" });
    expect([buyer.phone, buyer.note]).toEqual([null, null]);
    expect(parseBuyer({ ...good, phone: "  ", note: "" }).phone).toBeNull();
  });

  it.each([
    ["one name", { name: "Given" }],
    ["no name", { name: " " }],
    ["no email", { email: "" }],
    ["a bad email", { email: "nobody" }],
    ["a bad phone", { phone: "call me" }],
    ["a note over 500", { note: "x".repeat(501) }],
  ])("refuses %s, and says nothing typed", (_name, over) => {
    let caught: unknown;
    try {
      parseBuyer({ ...good, ...over });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(CommerceError);
    expect((caught as CommerceError).message).toBe("invalid_input");
  });
});

describe("returnState", () => {
  it("says paid only for a placed order", () => {
    expect(returnState("placed", "paid")).toBe("paid");
    expect(returnState("attention", "paid")).toBe("confirming");
    expect(returnState("waiting", "pending")).toBe("confirming");
    expect(returnState("waiting", "paid")).toBe("confirming");
    expect(returnState("waiting", "failed")).toBe("not_paid");
  });
});
