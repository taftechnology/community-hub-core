import { describe, expect, it } from "vitest";

import { daysBetween, hourIn, todayIn } from "./dates.js";
import {
  DEFAULT_TEMPLATES,
  composeEmail,
  parseTemplate,
  renewalLead,
  sampleValues,
} from "./emails.js";
import { MembershipError, UnknownFillInsError } from "./error.js";
import { fillValues, unknownFillIns } from "./fill-ins.js";
import { EMAIL_KINDS } from "./values.js";

const values = fillValues({
  memberName: "Alex Sample",
  membershipNumber: 7,
  startsOn: "2027-07-01",
  endsOn: "2028-06-30",
});

function refusal(work: () => unknown): unknown {
  try {
    work();
  } catch (error) {
    return error;
  }
  return "done";
}

describe("the first words", () => {
  it("use only fill-ins, and pass their own check unchanged", () => {
    for (const kind of EMAIL_KINDS) {
      const words = DEFAULT_TEMPLATES[kind];
      expect(unknownFillIns(`${words.subject}\n${words.body}`)).toEqual([]);
      expect(parseTemplate(words)).toEqual(words);
    }
  });
});

describe("parseTemplate", () => {
  it("names each unknown fill-in, from the subject and the text", () => {
    const error = refusal(() =>
      parseTemplate({ subject: "{{phone}}", body: "{{member_name}} {{address}} {{phone}}" }),
    );
    expect(error).toBeInstanceOf(UnknownFillInsError);
    expect((error as UnknownFillInsError).fillIns).toEqual(["{{phone}}", "{{address}}"]);
  });

  it("puts the subject on one line and keeps the text's lines", () => {
    expect(parseTemplate({ subject: " a\nb ", body: "one\r\ntwo" })).toEqual({
      subject: "a b",
      body: "one\ntwo",
    });
  });

  it.each([
    [{ subject: "", body: "x" }],
    [{ subject: "x", body: "  " }],
    [{ subject: "x".repeat(151), body: "x" }],
    [{ subject: "x", body: "x".repeat(10_001) }],
  ])("refuses %#", (words) => {
    expect(refusal(() => parseTemplate(words))).toBeInstanceOf(MembershipError);
  });

  it("takes the longest subject and text", () => {
    const words = { subject: "x".repeat(150), body: "x".repeat(10_000) };
    expect(parseTemplate(words)).toEqual(words);
  });
});

describe("composeEmail", () => {
  const compose = (over: Partial<Parameters<typeof composeEmail>[0]> = {}) =>
    composeEmail({
      words: { subject: "For {{member_name}}", body: "{{member_name}}, {{renewal_date}}" },
      values,
      communityName: "Parish",
      postalAddress: "1 Sample Street",
      canReply: true,
      ...over,
    });

  it("fills the words, signs them and says how to stop, by reply where one reaches", () => {
    expect(compose()).toEqual({
      subject: "For Alex Sample",
      text: "Alex Sample, 1 July 2028\n\n--\nParish\n1 Sample Street\n\nTo stop emails about your membership, reply to this email.\n",
    });
    expect(compose({ canReply: false, postalAddress: null }).text).toBe(
      "Alex Sample, 1 July 2028\n\n--\nParish\n\nTo stop emails about your membership, contact the community.\n",
    );
  });

  it("never reads a filled value again", () => {
    const sneaky = { ...values, member_name: "{{membership_number}} <b>" };
    expect(compose({ values: sneaky }).subject).toBe("For {{membership_number}} <b>");
  });
});

describe("when emails are due", () => {
  it("tells a term of 60 days or fewer 5 days ahead, a longer one 30", () => {
    expect(renewalLead("2027-01-01", "2027-03-01")).toBe(5);
    expect(renewalLead("2027-01-01", "2027-03-02")).toBe(30);
  });

  it("counts whole days, and the hour of the community's own day", () => {
    expect(daysBetween("2027-03-31", "2027-04-01")).toBe(1);
    expect(daysBetween("2027-04-01", "2027-03-25")).toBe(-7);
    const at21 = new Date("2027-03-10T21:00:00Z");
    expect(todayIn(at21, "Australia/Sydney")).toBe("2027-03-11");
    expect(hourIn(at21, "Australia/Sydney")).toBe(8);
    expect(hourIn(at21, "Australia/Perth")).toBe(5);
  });

  it("makes up a year's membership for a test", () => {
    expect(sampleValues("2027-03-10")).toMatchObject({
      member_name: "Alex Sample",
      start_date: "10 March 2027",
      expiration_date: "9 March 2028",
      renewal_date: "10 March 2028",
    });
  });
});
