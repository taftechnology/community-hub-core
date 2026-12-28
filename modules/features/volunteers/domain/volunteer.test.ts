import { describe, expect, it } from "vitest";

import { VolunteersError } from "./error.js";
import {
  ageOn,
  canMove,
  checkState,
  mayApprove,
  parseCheck,
  parseVolunteer,
  type CheckEntry,
} from "./volunteer.js";
import { CHECK_KINDS, VOLUNTEER_STATUSES, type CheckKind, type CheckResult } from "./values.js";

const TODAY = "2027-03-10";
const COVERING = ["working_with_children", "blue_card", "ochre_card", "vulnerable_people"] as const;

let seq = 0;
function entry(
  result: CheckResult,
  checkedOn: string,
  expiresOn: string | null = null,
  kind: CheckKind = "working_with_children",
): CheckEntry {
  seq += 1;
  return {
    id: `check-${seq}`,
    kind,
    result,
    checkedOn,
    expiresOn,
    createdAt: new Date(Date.UTC(2027, 0, 1) + seq * 1000),
  };
}

const cleared = (expiresOn: string, kind?: CheckKind, checkedOn = "2027-01-01") =>
  entry("cleared", checkedOn, expiresOn, kind);

describe("age", () => {
  it("turns eighteen on the birthday, and on 1 March for a 29 February birth", () => {
    expect(ageOn("2009-03-11", TODAY)).toBe(17);
    expect(ageOn("2009-03-10", TODAY)).toBe(18);
    expect(ageOn("2008-02-29", "2026-02-28")).toBe(17);
    expect(ageOn("2008-02-29", "2026-03-01")).toBe(18);
  });
});

describe("check state", () => {
  it.each([
    ["31 days left", "2027-04-10", "current"],
    ["30 days left", "2027-04-09", "expiring"],
    ["the expiry day", "2027-03-10", "expiring"],
    ["the day after", "2027-03-09", "expired"],
  ])("%s", (_name, expiresOn, status) => {
    expect(checkState([cleared(expiresOn)], TODAY).status).toBe(status);
  });

  it("is not checked with no entry, in progress or not cleared by the latest entry", () => {
    expect(checkState([], TODAY)).toEqual({
      status: "not_checked",
      expiresOn: null,
      standing: null,
    });
    expect(checkState([entry("in_progress", "2027-01-01")], TODAY).status).toBe("in_progress");
    expect(checkState([entry("not_cleared", "2027-01-01")], TODAY).status).toBe("not_cleared");
    expect(checkState([entry("not_found", "2027-01-01")], TODAY).status).toBe("not_cleared");
  });

  it("keeps a clearance through a renewal in progress", () => {
    const old = cleared("2027-12-31");
    const state = checkState([old, entry("in_progress", "2027-03-01")], TODAY);
    expect(state).toEqual({
      status: "current",
      expiresOn: "2027-12-31",
      standing: { id: old.id, expiresOn: "2027-12-31" },
    });
  });

  it.each(["not_cleared", "not_found"] as const)("a later %s ends it", (result) => {
    const state = checkState([cleared("2027-12-31"), entry(result, "2027-03-01")], TODAY);
    expect(state).toEqual({ status: "not_cleared", expiresOn: null, standing: null });
  });

  it("orders two entries of one day by which was entered later", () => {
    const first = entry("not_cleared", "2027-03-01");
    const second = cleared("2027-12-31", "working_with_children", "2027-03-01");
    expect(checkState([second, first], TODAY).status).toBe("current");
    const third = entry("not_cleared", "2027-03-01");
    expect(checkState([third, second], TODAY).status).toBe("not_cleared");
  });

  it("goes by the date checked before the order of entry", () => {
    const later = entry("not_cleared", "2027-03-01");
    const enteredAfter = cleared("2027-12-31", "working_with_children", "2027-02-01");
    expect(checkState([later, enteredAfter], TODAY).status).toBe("not_cleared");
  });

  it("a refusal of one kind leaves another kind's clearance", () => {
    const state = checkState(
      [cleared("2027-12-31", "blue_card"), entry("not_cleared", "2027-03-01")],
      TODAY,
    );
    expect(state.status).toBe("current");
  });

  it("the standing check is the clearance that lasts longest, expired ones included", () => {
    const short = cleared("2027-03-20");
    const long = cleared("2028-03-20", "blue_card");
    expect(checkState([long, short], TODAY).standing?.id).toBe(long.id);
    const gone = cleared("2027-02-01");
    const older = cleared("2027-01-20");
    expect(checkState([older, gone, entry("in_progress", "2027-03-01")], TODAY)).toEqual({
      status: "expired",
      expiresOn: "2027-02-01",
      standing: { id: gone.id, expiresOn: "2027-02-01" },
    });
  });

  it.each(COVERING)("%s covers work with children", (kind) => {
    expect(mayApprove(true, [cleared("2027-12-31", kind)], TODAY)).toBe(true);
    expect(mayApprove(true, [cleared("2027-03-09", kind)], TODAY)).toBe(false);
    expect(mayApprove(true, [entry("in_progress", "2027-03-01", null, kind)], TODAY)).toBe(false);
  });

  it("never lets a police check or Other cover children", () => {
    expect(CHECK_KINDS.filter((k) => !(COVERING as readonly string[]).includes(k))).toEqual([
      "police",
      "other",
    ]);
    const police = entry("cleared", "2027-01-01", null, "police");
    const other = cleared("2030-01-01", "other");
    expect(mayApprove(true, [police, other], TODAY)).toBe(false);
    expect(checkState([police, other], TODAY).status).toBe("not_checked");
    // Not even a refusal on a police check speaks about children.
    const refused = entry("not_cleared", "2027-03-01", null, "police");
    expect(checkState([refused], TODAY).status).toBe("not_checked");
  });

  it("asks nothing of a volunteer who does not work with children", () => {
    expect(mayApprove(false, [], TODAY)).toBe(true);
  });
});

describe("status changes", () => {
  it("allows only the spec's moves", () => {
    const allowed = VOLUNTEER_STATUSES.flatMap((from) =>
      VOLUNTEER_STATUSES.filter((to) => canMove(from, to)).map((to) => `${from}>${to}`),
    );
    expect(allowed).toEqual([
      "pending_review>approved",
      "pending_review>rejected",
      "approved>pending_review",
      "approved>archived",
      "rejected>pending_review",
      "archived>pending_review",
    ]);
  });
});

function volunteer(over: Record<string, unknown> = {}) {
  return {
    birthDate: "1990-05-01",
    ministryAreas: ["hospitality"],
    roleTitle: "Morning tea",
    worksWithChildren: false,
    ...over,
  } as Parameters<typeof parseVolunteer>[0];
}

function failure(work: () => unknown): string | undefined {
  try {
    work();
  } catch (error) {
    return (error as VolunteersError).code;
  }
  return undefined;
}

describe("a volunteer's fields", () => {
  it("are trimmed, with nothing kept for an empty one", () => {
    expect(
      parseVolunteer(
        volunteer({
          roleTitle: "  Morning   tea ",
          previousNames: " ",
          notes: " Prefers Sundays\nand mornings ",
          emergencyContact: { name: " Sam Carter ", phone: "", relationship: "" },
        }),
        TODAY,
      ),
    ).toEqual({
      birthDate: "1990-05-01",
      previousNames: null,
      ministryAreas: ["hospitality"],
      roleTitle: "Morning tea",
      worksWithChildren: false,
      emergencyContact: { name: "Sam Carter", phone: null, relationship: null },
      notes: "Prefers Sundays\nand mornings",
    });
    expect(
      parseVolunteer(volunteer({ emergencyContact: { name: " " } }), TODAY).emergencyContact,
    ).toBeNull();
  });

  it("refuses someone under eighteen", () => {
    expect(failure(() => parseVolunteer(volunteer({ birthDate: "2009-03-11" }), TODAY))).toBe(
      "under_age",
    );
    expect(failure(() => parseVolunteer(volunteer({ birthDate: "2009-03-10" }), TODAY))).toBe(
      undefined,
    );
  });

  it.each([
    ["a birth date in the future", { birthDate: "2027-03-11" }],
    ["a day that does not exist", { birthDate: "1990-02-30" }],
    ["no ministry area", { ministryAreas: [] }],
    ["an unknown ministry area", { ministryAreas: ["youth"] }],
    ["the same area twice", { ministryAreas: ["safety", "safety"] }],
    ["no role", { roleTitle: "  " }],
    ["a role over 120 characters", { roleTitle: "a".repeat(121) }],
    ["notes over 2,000 characters", { notes: "a".repeat(2001) }],
  ])("refuses %s", (_name, over) => {
    expect(failure(() => parseVolunteer(volunteer(over), TODAY))).toBe("invalid_input");
  });
});

describe("a check's fields", () => {
  const check = (over: Record<string, unknown> = {}) =>
    parseCheck(
      {
        kind: "blue_card",
        state: "QLD",
        number: " 123456/1 ",
        result: "cleared",
        checkedOn: TODAY,
        expiresOn: "2030-01-01",
        confirmed: true,
        ...over,
      },
      TODAY,
    );

  it("keeps a full check", () => {
    expect(check()).toEqual({
      kind: "blue_card",
      state: "QLD",
      number: "123456/1",
      result: "cleared",
      checkedOn: TODAY,
      expiresOn: "2030-01-01",
    });
  });

  it.each([
    ["no confirmation", { confirmed: false }],
    ["no state", { state: null }],
    ["no number", { number: " " }],
    ["a cleared check with no expiry date", { expiresOn: null }],
    ["a police check with an expiry date", { kind: "police" }],
    ["a date checked after today", { checkedOn: "2027-03-11" }],
    ["an unknown kind", { kind: "wwcc" }],
    ["an unknown state", { state: "NZ" }],
    ["an unknown result", { result: "passed" }],
    ["a number over 50 characters", { number: "1".repeat(51) }],
  ])("refuses %s", (_name, over) => {
    expect(failure(() => check(over))).toBe("invalid_input");
  });

  it("refuses a cleared check that ran out before it was made, and not on the same day", () => {
    expect(failure(() => check({ expiresOn: "2027-03-09" }))).toBe("invalid_input");
    expect(check({ expiresOn: TODAY }).expiresOn).toBe(TODAY);
    expect(check({ result: "not_cleared", expiresOn: "2027-03-09" }).expiresOn).toBe("2027-03-09");
  });

  it("needs no state, number or expiry for a police check, and no number or expiry for Other", () => {
    expect(
      failure(() => check({ kind: "police", state: null, number: null, expiresOn: null })),
    ).toBeUndefined();
    expect(check({ kind: "other", number: null, expiresOn: null }).number).toBeNull();
    expect(failure(() => check({ kind: "other", state: null }))).toBe("invalid_input");
    expect(check({ result: "in_progress", expiresOn: null }).expiresOn).toBeNull();
  });
});
