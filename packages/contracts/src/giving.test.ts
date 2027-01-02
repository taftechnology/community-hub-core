import { describe, expect, it } from "vitest";

import {
  givingCheckoutBody,
  givingDonationsExportBody,
  givingDonationsListBody,
  givingCheckoutReadQuery,
  givingCheckoutReadResponse,
  givingCheckoutSessionId,
  givingCampaignsCollectionItem,
  givingCampaignsCreateBody,
  givingCampaignsDeleteBody,
  givingCampaignsGetBody,
  givingCampaignsListBody,
  givingCampaignsUpdateBody,
  givingFinanceWeekBody,
  givingFinanceWeekResponse,
  givingSettingsResponse,
  givingSettingsSaveBody,
  givingStatementsListBody,
  givingStatementsListResponse,
  givingStatementsPrintBody,
  givingStatementsSettleBody,
  givingStatementsStartBody,
  givingStatementsStopBody,
  GIVING_DONATION_ERROR_CODES,
} from "./giving.js";

const ID = "00000000-0000-4000-8000-000000000001";

const item = {
  id: ID,
  slug: "roof-appeal",
  title: "Roof appeal",
  description: "Fix the roof.",
  presetAmountsCents: [2500],
  allowRecurring: false,
  splits: [{ name: "Tiles" }],
  startDate: null,
  endDate: null,
  state: "active",
} as const;

const form = {
  communitySlug: "st-marys",
  title: "Roof appeal",
  description: "Fix the roof.",
  status: "active",
  presetAmountsCents: [2500],
  allowRecurring: false,
  showGoal: true,
  showRaised: true,
  splits: [],
} as const;

describe("giving.campaigns collection item contract", () => {
  it("is strict: stored status, author, deleted time and donor fields are refused", () => {
    expect(givingCampaignsCollectionItem.safeParse(item).success).toBe(true);
    for (const extra of [
      "status",
      "authorUserId",
      "author",
      "deletedAt",
      "orgId",
      "communityId",
      "donorName",
      "donorEmail",
      "createdAt",
    ]) {
      expect(givingCampaignsCollectionItem.safeParse({ ...item, [extra]: "x" }).success).toBe(
        false,
      );
    }
  });

  it("allows the goal and the amount raised, which the projection adds only when shown", () => {
    expect(
      givingCampaignsCollectionItem.safeParse({ ...item, goalCents: 1000, raisedCents: 10 })
        .success,
    ).toBe(true);
  });

  it("allows only the two states a campaign that takes gifts can be in", () => {
    expect(givingCampaignsCollectionItem.safeParse({ ...item, state: "completed" }).success).toBe(
      true,
    );
    for (const state of ["ended", "inactive", "deleted"]) {
      expect(givingCampaignsCollectionItem.safeParse({ ...item, state }).success).toBe(false);
    }
  });
});

describe("giving campaign admin bodies", () => {
  it("accept the form and refuse any field the server decides", () => {
    expect(givingCampaignsCreateBody.safeParse(form).success).toBe(true);
    for (const extra of [
      "slug",
      "authorUserId",
      "orgId",
      "communityId",
      "raisedCents",
      "deletedAt",
    ]) {
      expect(givingCampaignsCreateBody.safeParse({ ...form, [extra]: "x" }).success).toBe(false);
    }
  });

  it("refuse a preset outside A$1 to A$100,000, nine presets and nine splits", () => {
    expect(givingCampaignsCreateBody.safeParse({ ...form, presetAmountsCents: [99] }).success).toBe(
      false,
    );
    expect(
      givingCampaignsCreateBody.safeParse({ ...form, presetAmountsCents: [10_000_001] }).success,
    ).toBe(false);
    expect(
      givingCampaignsCreateBody.safeParse({
        ...form,
        presetAmountsCents: Array.from({ length: 9 }, (_, i) => 100 + i),
      }).success,
    ).toBe(false);
    expect(
      givingCampaignsCreateBody.safeParse({
        ...form,
        splits: Array.from({ length: 9 }, (_, i) => ({ name: `S${i}` })),
      }).success,
    ).toBe(false);
  });

  it("refuse an end date before the start date and a goal over A$10,000,000", () => {
    expect(
      givingCampaignsCreateBody.safeParse({
        ...form,
        startDate: "2026-12-10",
        endDate: "2026-12-09",
      }).success,
    ).toBe(false);
    expect(givingCampaignsCreateBody.safeParse({ ...form, goalCents: 1_000_000_001 }).success).toBe(
      false,
    );
  });

  it("need the version for update, and an id for get and delete", () => {
    expect(givingCampaignsUpdateBody.safeParse({ ...form, id: ID }).success).toBe(false);
    expect(
      givingCampaignsUpdateBody.safeParse({
        ...form,
        id: ID,
        expectedUpdatedAt: "2026-12-14T02:00:00.000Z",
      }).success,
    ).toBe(true);
    expect(givingCampaignsGetBody.safeParse({ communitySlug: "a", id: ID }).success).toBe(true);
    expect(givingCampaignsDeleteBody.safeParse({ communitySlug: "a", id: "nope" }).success).toBe(
      false,
    );
  });

  it("limit the list's page and status", () => {
    expect(givingCampaignsListBody.safeParse({ communitySlug: "a", page: 0 }).success).toBe(false);
    expect(givingCampaignsListBody.safeParse({ communitySlug: "a", status: "gone" }).success).toBe(
      false,
    );
    expect(
      givingCampaignsListBody.safeParse({ communitySlug: "a", status: "ended", page: 2 }).success,
    ).toBe(true);
  });
});

describe("giving settings bodies", () => {
  const save = {
    communitySlug: "st-marys",
    legalName: "St Mary's",
    abn: "51 824 753 556",
    isDgr: false,
    receiptPrefix: "R",
    useDefaultWording: true,
    wording: null,
  };

  it("take the ABN with spaces removed and refuse a platform fee or any extra field", () => {
    const parsed = givingSettingsSaveBody.parse(save);
    expect(parsed.abn).toBe("51824753556");
    expect(givingSettingsSaveBody.safeParse({ ...save, fee: { type: "none" } }).success).toBe(
      false,
    );
    expect(givingSettingsSaveBody.safeParse({ ...save, providerAccountId: "acct_1" }).success).toBe(
      false,
    );
  });

  it("refuse a short ABN, a bad prefix and over-long wording", () => {
    expect(givingSettingsSaveBody.safeParse({ ...save, abn: "1234" }).success).toBe(false);
    expect(givingSettingsSaveBody.safeParse({ ...save, receiptPrefix: "has space" }).success).toBe(
      false,
    );
    expect(givingSettingsSaveBody.safeParse({ ...save, wording: "w".repeat(4001) }).success).toBe(
      false,
    );
  });

  it("answer without any provider account id or secret", () => {
    const keys = Object.keys(givingSettingsResponse.shape);
    expect(keys).not.toContain("providerAccountId");
    expect(keys).toContain("paymentsReady");
  });
});

describe("giving public checkout contracts", () => {
  const good = {
    community: "11111111-1111-4111-8111-111111111111",
    campaign: "roof-appeal",
    amount_cents: 5000,
    frequency: "once",
    anonymous: false,
    turnstile_token: "token",
    return_path: "/give/thanks",
  };

  it("accepts a body with a same-site path and optional splits", () => {
    expect(givingCheckoutBody.safeParse(good).success).toBe(true);
    expect(
      givingCheckoutBody.safeParse({ ...good, splits: [{ name: "Tiles", cents: 5000 }] }).success,
    ).toBe(true);
  });

  it.each([
    { return_path: "https://evil.example.test/" },
    { return_path: "//evil.example.test/" },
    { return_path: "/ok?x=1" },
    { frequency: "day" },
    { amount_cents: 50.5 },
    { donor_email: "x@example.test" },
    { community: "nope" },
  ])("refuses %j", (change) => {
    expect(givingCheckoutBody.safeParse({ ...good, ...change }).success).toBe(false);
  });

  it("answers the thank-you read with four fields and no personal one", () => {
    const answer = { status: "paid", amount_cents: 100, campaign_title: null, frequency: "once" };
    expect(givingCheckoutReadResponse.safeParse(answer).success).toBe(true);
    expect(givingCheckoutReadResponse.safeParse({ ...answer, donor_name: "x" }).success).toBe(
      false,
    );
    expect(Object.keys(givingCheckoutReadResponse.shape).sort()).toEqual([
      "amount_cents",
      "campaign_title",
      "frequency",
      "status",
    ]);
    expect(givingCheckoutSessionId.safeParse("cs_test_abc123").success).toBe(true);
    expect(givingCheckoutSessionId.safeParse("bad id").success).toBe(false);
    expect(givingCheckoutReadQuery.safeParse({ community: good.community }).success).toBe(true);
  });
});

describe("giving dashboard week totals contract", () => {
  it("takes the community slug only", () => {
    expect(givingFinanceWeekBody.safeParse({ communitySlug: "st-marys" }).success).toBe(true);
    expect(givingFinanceWeekBody.safeParse({}).success).toBe(false);
    expect(
      givingFinanceWeekBody.safeParse({ communitySlug: "st-marys", timeZone: "Australia/Sydney" })
        .success,
    ).toBe(false);
  });

  it("dash pin 17: the week answer is strict, with exactly two whole cents totals and nothing else", () => {
    const answer = { thisWeekCents: 12345, lastWeekCents: 0 };
    expect(givingFinanceWeekResponse.safeParse(answer).success).toBe(true);
    expect(givingFinanceWeekResponse.safeParse({ ...answer, donor: "x" }).success).toBe(false);
    expect(givingFinanceWeekResponse.safeParse({ ...answer, lastWeekCents: 1.5 }).success).toBe(
      false,
    );
    expect(givingFinanceWeekResponse.safeParse({ thisWeekCents: 1 }).success).toBe(false);
    expect(Object.keys(givingFinanceWeekResponse.shape).sort()).toEqual([
      "lastWeekCents",
      "thisWeekCents",
    ]);
  });
});

describe("statements for all donors", () => {
  const id = "0195f7a0-0000-7000-8000-000000000001";
  const communitySlug = "synthetic";

  it("reads the list with or without a year, a state and a cursor", () => {
    expect(givingStatementsListBody.safeParse({ communitySlug }).success).toBe(true);
    const full = { communitySlug, financialYear: 2027, state: "to_email", cursor: `1_${id}` };
    expect(givingStatementsListBody.safeParse(full).success).toBe(true);
    for (const bad of [{ state: "gone" }, { personId: id }, { financialYear: "2027" }]) {
      expect(givingStatementsListBody.safeParse({ ...full, ...bad }).success).toBe(false);
    }
  });

  it("reads a run's progress without the donors, with no state and no cursor", () => {
    const body = { communitySlug, financialYear: 2027, progressOnly: true };
    expect(givingStatementsListBody.safeParse(body).success).toBe(true);
    for (const bad of [{ progressOnly: false }, { state: "sent" }, { cursor: `1_${id}` }]) {
      expect(givingStatementsListBody.safeParse({ ...body, ...bad }).success).toBe(false);
    }
  });

  it("starts, stops and prints with a community and nothing unknown", () => {
    const startBody = { communitySlug, financialYear: 2027, includeChanged: false };
    expect(givingStatementsStartBody.safeParse(startBody).success).toBe(true);
    expect(givingStatementsStartBody.safeParse({ communitySlug }).success).toBe(false);
    expect(givingStatementsStartBody.safeParse({ ...startBody, extra: 1 }).success).toBe(false);
    expect(givingStatementsStopBody.safeParse({ communitySlug }).success).toBe(true);
    expect(givingStatementsStopBody.safeParse({ communitySlug, extra: 1 }).success).toBe(false);
    const print = { communitySlug, financialYear: 2027 };
    expect(givingStatementsPrintBody.safeParse(print).success).toBe(true);
    expect(givingStatementsPrintBody.safeParse({ ...print, extra: 1 }).success).toBe(false);
  });

  it("settles exactly one of a contact or a gift", () => {
    const body = { communitySlug, financialYear: 2027, action: "mark_sent" };
    expect(givingStatementsSettleBody.safeParse({ ...body, personId: id }).success).toBe(true);
    expect(givingStatementsSettleBody.safeParse({ ...body, donationId: id }).success).toBe(true);
    for (const bad of [
      body,
      { ...body, personId: id, donationId: id },
      { ...body, personId: id, action: "send" },
    ]) {
      expect(givingStatementsSettleBody.safeParse(bad).success).toBe(false);
    }
  });

  it("says in the list whether a run is held and whether the legal name is missing", () => {
    const answer = {
      financialYear: 2027,
      years: [2027],
      legalNameMissing: false,
      counts: {
        states: {
          to_email: 0,
          to_print: 0,
          waiting: 1,
          sent: 0,
          changed: 0,
          not_sent: 0,
          unsure: 0,
        },
        nobodyGifts: 0,
        deletedContacts: 0,
        mixedAddresses: 0,
        changedToEmail: 0,
      },
      donors: [],
      nextCursor: null,
      run: {
        financialYear: 2027,
        startedAt: "2027-08-02T02:00:00.000Z",
        endedAt: null,
        endReason: null,
        waiting: 1,
        sent: 0,
        failed: 0,
        unsure: 0,
        held: true,
      },
    };
    expect(givingStatementsListResponse.safeParse(answer).success).toBe(true);
    const without = (key: string) => ({ ...answer, [key]: undefined });
    expect(givingStatementsListResponse.safeParse(without("legalNameMissing")).success).toBe(false);
    const counts = { ...answer.counts, changedToEmail: undefined };
    expect(givingStatementsListResponse.safeParse({ ...answer, counts }).success).toBe(false);
    const run = { ...answer.run, held: undefined };
    expect(givingStatementsListResponse.safeParse({ ...answer, run }).success).toBe(false);
  });

  it("names the refusals of a run", () => {
    for (const code of ["year_not_ended", "run_going", "nobody_to_email", "statement_changed"]) {
      expect(GIVING_DONATION_ERROR_CODES).toContain(code);
    }
  });
});

describe("the donations list on the gifts that belong to nobody", () => {
  const body = { communitySlug: "parish", nobodyInYear: 2027 };

  it("takes one financial year, as a whole number", () => {
    expect(givingDonationsListBody.parse(body)).toEqual(body);
    for (const nobodyInYear of [1999, 10_000, 2027.5, "2027", true, null]) {
      expect(givingDonationsListBody.safeParse({ ...body, nobodyInYear }).success).toBe(false);
    }
  });

  it("is not something an export takes", () => {
    expect(givingDonationsExportBody.safeParse(body).success).toBe(false);
  });
});
