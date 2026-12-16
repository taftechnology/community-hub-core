import { describe, expect, it, vi } from "vitest";

import { createBillingContacts } from "./billing-contacts.js";

const ORG = "11111111-1111-4111-8111-111111111111";
const U1 = "21111111-1111-4111-8111-111111111111";
const U2 = "22222222-2222-4222-8222-222222222222";
const U3 = "23333333-3333-4333-8333-333333333333";

describe("createBillingContacts", () => {
  it("reads the holders of the named organisation, then their addresses", async () => {
    const holderIds = vi.fn(async () => [U1, U2]);
    const emailsFor = vi.fn(
      async () =>
        new Map([
          [U1, "one@example.test"],
          [U2, "two@example.test"],
        ]),
    );
    const contacts = createBillingContacts({ holderIds, emailsFor });
    expect(await contacts.addressesFor(ORG)).toEqual(["one@example.test", "two@example.test"]);
    expect(holderIds).toHaveBeenCalledWith(ORG);
    expect(emailsFor).toHaveBeenCalledWith([U1, U2]);
  });

  it("skips a holder with no address", async () => {
    const contacts = createBillingContacts({
      holderIds: async () => [U1, U2, U3],
      emailsFor: async () => new Map([[U2, "two@example.test"]]),
    });
    expect(await contacts.addressesFor(ORG)).toEqual(["two@example.test"]);
  });

  it("answers no addresses, and reads none, when nobody holds the permission", async () => {
    const emailsFor = vi.fn(async () => new Map<string, string>());
    const contacts = createBillingContacts({ holderIds: async () => [], emailsFor });
    expect(await contacts.addressesFor(ORG)).toEqual([]);
    expect(emailsFor).not.toHaveBeenCalled();
  });
});
