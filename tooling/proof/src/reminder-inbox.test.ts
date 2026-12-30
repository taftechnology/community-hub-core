import { describe, expect, it } from "vitest";

import type { InboxDeps, SinkInbox } from "./inbox.js";
import { REMINDER_TIMEOUT_MS, reminderMail } from "./reminder-inbox.js";

const ZONE = "staging.example.invalid";
const SEND = `mail.${ZONE}`;
const TO = `proof-office-1@inbox.${ZONE}`;
const OTHER = `proof-owner-1@inbox.${ZONE}`;

function mime(to: string, subject: string, text: string): string {
  return [
    "X-SES-Spam-Verdict: PASS",
    "X-SES-Virus-Verdict: PASS",
    `Authentication-Results: amazonses.com; dkim=pass header.i=@${SEND}; dmarc=pass header.from=${SEND};`,
    `From: Community Hub <no-reply@${SEND}>`,
    `To: ${to}`,
    `Subject: ${subject}`,
    "Content-Type: text/plain; charset=UTF-8",
    "",
    text,
    "",
  ].join("\r\n");
}

function bucket(messages: { key: string; at: number; body: string }[]) {
  const state = { messages: [...messages], deleted: [] as string[], clock: 1_000_000 };
  const deps: InboxDeps = {
    zone: ZONE,
    now: () => state.clock,
    sleep: async (ms) => {
      state.clock += ms;
    },
    list: async () => state.messages.map((m) => ({ key: m.key, lastModified: new Date(m.at) })),
    read: async (key) => state.messages.find((m) => m.key === key)?.body ?? "",
    remove: async (key) => {
      state.deleted.push(key);
      state.messages = state.messages.filter((m) => m.key !== key);
    },
  };
  return { deps, state };
}

describe("the reminder emails in the staging inbox", () => {
  it("takes the record reminder for this person and this title only", async () => {
    const { deps, state } = bucket([
      { key: "other-person", at: 1_000_000, body: mime(OTHER, "Due soon: Proof record a", "x") },
      { key: "other-title", at: 1_000_000, body: mime(TO, "Due soon: Proof record ab", "x") },
      { key: "mine", at: 999_000, body: mime(TO, "Due soon: Proof record a", "x") },
    ]);
    await reminderMail(deps).recordReminder(TO, "Proof record a");
    expect(state.deleted).toEqual(["mine"]);
  });

  it("gives the volunteer reminder's words, and passes over one from an earlier try", async () => {
    const subject = "Volunteer checks need attention";
    const { deps, state } = bucket([
      { key: "earlier", at: 100_000, body: mime(TO, subject, "earlier words") },
      { key: "now", at: 990_000, body: mime(TO, subject, "1 volunteer check needs attention.") },
    ]);
    const text = await reminderMail(deps).volunteerReminder(TO, new Date(1_000_000));
    expect(text).toContain("1 volunteer check needs attention.");
    expect(state.deleted).toEqual(["now"]);
  });

  it("gives up after a bounded wait, naming no address", async () => {
    const { deps, state } = bucket([]);
    const waited = reminderMail(deps).recordReminder(TO, "Proof record a");
    await expect(waited).rejects.toThrow("no record reminder arrived within 150 seconds");
    expect(state.clock - 1_000_000).toBe(REMINDER_TIMEOUT_MS);
  });
});

describe("the reminder emails in the local mail sink", () => {
  function sink(
    record: { title: string } | undefined,
    volunteer: { subject: string; text: string } | undefined,
  ): SinkInbox {
    let clock = 0;
    return {
      sink: {
        records: () => [],
        newestRecordReminder: () => record,
        newestVolunteerReminder: () => volunteer,
      } as SinkInbox["sink"],
      now: () => clock,
      sleep: async (ms) => {
        clock += ms;
      },
    };
  }

  it("answers for the record's title and the volunteer reminder's words", async () => {
    const mail = reminderMail(
      sink({ title: "Proof record a" }, { subject: "s", text: "the words" }),
    );
    await mail.recordReminder(TO, "Proof record a");
    await expect(mail.volunteerReminder(TO, new Date(0))).resolves.toBe("the words");
  });

  it("does not take a reminder for another record", async () => {
    const mail = reminderMail(sink({ title: "Proof record b" }, undefined));
    await expect(mail.recordReminder(TO, "Proof record a")).rejects.toThrow("no record reminder");
    await expect(mail.volunteerReminder(TO, new Date(0))).rejects.toThrow("no volunteer reminder");
  });
});
