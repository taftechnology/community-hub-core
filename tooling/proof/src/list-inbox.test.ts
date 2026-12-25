import { describe, expect, it } from "vitest";

import type { InboxDeps } from "./inbox.js";
import { ABSENT_MS, listMail, ListMailTimeout } from "./list-inbox.js";

const ZONE = "staging.example.test";
const TO = "proof-list-b-abcdefgh@inbox.staging.example.test";
const LINK = "https://au.api.staging.example.test/v1/public/unsubscribe?t=abc";
const CONFIRM = "https://au.api.staging.example.test/v1/public/newsletter/confirm?t=def";

function message(subject: string, body: string, over: { dkim?: string; to?: string } = {}): string {
  return [
    `Authentication-Results: example; dkim=${over.dkim ?? "pass"} header.i=@mail.${ZONE}; dmarc=pass`,
    "X-SES-Spam-Verdict: PASS",
    "X-SES-Virus-Verdict: PASS",
    `From: =?UTF-8?B?UGFyaXNo?= <no-reply@mail.${ZONE}>`,
    `To: ${over.to ?? TO}`,
    `Subject: ${subject}`,
    "Content-Type: text/plain; charset=UTF-8",
    "Content-Transfer-Encoding: quoted-printable",
    "",
    body.replace(/=/g, "=3D"),
  ].join("\r\n");
}

const broadcast = message(
  "List broadcast abc",
  `Proof message.\r\n\r\n--\r\nParish\r\n\r\nUnsubscribe: ${LINK}\r\n`,
);
const confirmation = message(
  "Confirm your email for Parish",
  `To agree and confirm, open this link and press the button:\r\n${CONFIRM}\r\n\r\nThe link works for 7 days.`,
);

function bucket(messages: Record<string, string>) {
  const objects = new Map(Object.entries(messages));
  let clock = 0;
  const deps: InboxDeps = {
    zone: ZONE,
    now: () => clock,
    sleep: async (ms) => void (clock += ms),
    list: async () => [...objects.keys()].map((key) => ({ key, lastModified: new Date(0) })),
    read: async (key) => objects.get(key) ?? "",
    remove: async (key) => void objects.delete(key),
  };
  return { deps, objects };
}

describe("list email from the inbox bucket", () => {
  it("gives the unsubscribe link of the message with that subject, and deletes only it", async () => {
    const { deps, objects } = bucket({ confirmation, broadcast });
    await expect(listMail(deps).unsubscribeLink(TO, "List broadcast abc")).resolves.toBe(LINK);
    expect([...objects.keys()]).toEqual(["confirmation"]);
  });

  it("gives the newsletter confirmation's link", async () => {
    const { deps } = bucket({ broadcast, confirmation });
    await expect(listMail(deps).confirmationLink(TO)).resolves.toBe(CONFIRM);
  });

  it("takes no link from a message that fails the reader's checks", async () => {
    const { deps } = bucket({
      forged: message("List broadcast abc", `Unsubscribe: ${LINK}`, { dkim: "fail" }),
    });
    await expect(listMail(deps).unsubscribeLink(TO, "List broadcast abc")).rejects.toThrow(
      ListMailTimeout,
    );
  });

  it("does not count the confirmation as list email, and does count any other message", async () => {
    const only = bucket({ confirmation });
    await expect(listMail(only.deps).firstArrived([{ recipient: TO }])).resolves.toBeUndefined();
    const both = bucket({ confirmation, broadcast });
    await expect(listMail(both.deps).firstArrived([{ recipient: TO }])).resolves.toBe(0);
  });

  it("counts a message that fails the reader's checks as one that arrived", async () => {
    const { deps } = bucket({
      forged: message("List broadcast abc", "no link", { dkim: "fail" }),
    });
    await expect(
      listMail(deps).firstArrived([{ recipient: TO, subject: "List broadcast abc" }]),
    ).resolves.toBe(0);
    await expect(
      listMail(deps).firstArrived([{ recipient: TO, subject: "List follow-up abc" }]),
    ).resolves.toBeUndefined();
  });

  it("fails an unwanted email that turns up on a later look, without waiting out the time", async () => {
    const { deps, objects } = bucket({});
    const sleep = deps.sleep;
    deps.sleep = async (ms) => {
      await sleep(ms);
      if (deps.now() >= 3 * ms) objects.set("late", broadcast);
    };
    await expect(
      listMail(deps).firstArrived([{ recipient: `other-${TO}` }, { recipient: TO }]),
    ).resolves.toBe(1);
    expect(deps.now()).toBeLessThan(ABSENT_MS);
  });

  it("passes after 30 seconds without it, one wait for every recipient together", async () => {
    const { deps } = bucket({ broadcast });
    await expect(
      listMail(deps).firstArrived([{ recipient: `a-${TO}` }, { recipient: `b-${TO}` }]),
    ).resolves.toBeUndefined();
    expect(ABSENT_MS).toBe(30_000);
    expect(deps.now()).toBe(ABSENT_MS);
  });

  it("reads a subject split into two encoded words", async () => {
    const word = (text: string) => `=?UTF-8?B?${Buffer.from(text).toString("base64")}?=`;
    const { deps } = bucket({
      split: message(`${word("List broad")} ${word("cast abc")}`, `Unsubscribe: ${LINK}`),
    });
    await expect(listMail(deps).unsubscribeLink(TO, "List broadcast abc")).resolves.toBe(LINK);
  });
});

describe("list email from the local sink", () => {
  const sink = (email?: { subject: string; unsubscribeUrl: string }) => {
    let clock = 0;
    return {
      sink: {
        records: () => [],
        newestListEmail: () => email,
        newestNewsletterLink: () => undefined,
      },
      now: () => clock,
      sleep: async (ms: number) => void (clock += ms),
    };
  };

  it("gives the newest email's link only when the subject is the awaited one", async () => {
    const source = sink({ subject: "Parish: List notice abc", unsubscribeUrl: LINK });
    await expect(listMail(source).unsubscribeLink(TO, "List notice abc")).resolves.toBe(LINK);
    await expect(listMail(source).unsubscribeLink(TO, "List broadcast abc")).rejects.toThrow(
      ListMailTimeout,
    );
  });

  it("looks once for an unwanted email: the sink receives in this process", async () => {
    const source = sink({ subject: "Parish: List notice abc", unsubscribeUrl: LINK });
    await expect(listMail(source).firstArrived([{ recipient: TO }])).resolves.toBe(0);
    await expect(
      listMail(source).firstArrived([{ recipient: TO, subject: "List broadcast abc" }]),
    ).resolves.toBeUndefined();
    expect(source.now()).toBe(0);
  });

  it("refuses a sink that keeps no list email rather than saying none arrived", async () => {
    const source = { sink: { records: () => [] }, now: () => 0, sleep: async () => undefined };
    await expect(listMail(source).firstArrived([{ recipient: TO }])).rejects.toThrow(
      "does not keep list email",
    );
  });
});
