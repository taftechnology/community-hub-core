import { describe, expect, it } from "vitest";

import type { InboxDeps, SinkInbox } from "./inbox.js";
import { MEMBERSHIP_TIMEOUT_MS, membershipMail } from "./membership-inbox.js";

const ZONE = "staging.example.invalid";
const SEND = `mail.${ZONE}`;
const TO = `proof-office-1-member@inbox.${ZONE}`;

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

describe("the membership emails in the staging inbox", () => {
  it("gives the words of the email with this subject, to this person", async () => {
    const { deps, state } = bucket([
      { key: "other-subject", at: 1_000_000, body: mime(TO, "Proof welcome ab", "other words") },
      { key: "mine", at: 999_000, body: mime(TO, "Proof welcome a", "Proof words a.") },
    ]);
    const text = await membershipMail(deps).words(TO, "Proof welcome a");
    expect(text).toContain("Proof words a.");
    expect(state.deleted).toEqual(["mine"]);
  });

  it("gives up after a bounded wait, naming no address", async () => {
    const { deps, state } = bucket([]);
    await expect(membershipMail(deps).words(TO, "Proof welcome a")).rejects.toThrow(
      "no membership email arrived within 150 seconds",
    );
    expect(state.clock - 1_000_000).toBe(MEMBERSHIP_TIMEOUT_MS);
  });
});

describe("the membership emails in the local mail sink", () => {
  function sink(email?: { subject: string; text: string }): SinkInbox {
    let clock = 0;
    return {
      zone: ZONE,
      now: () => clock,
      sleep: async (ms: number) => {
        clock += ms;
      },
      sink: { newestMembershipEmail: (to: string) => (to === TO ? email : undefined) },
    } as unknown as SinkInbox;
  }

  it("gives the words of the newest email with this subject", async () => {
    const source = sink({ subject: "Proof welcome a", text: "Proof words a." });
    await expect(membershipMail(source).words(TO, "Proof welcome a")).resolves.toBe(
      "Proof words a.",
    );
  });

  it("does not take an email with another subject", async () => {
    const source = sink({ subject: "Proof welcome ab", text: "Proof words ab." });
    await expect(membershipMail(source).words(TO, "Proof welcome a")).rejects.toThrow(
      "no membership email arrived",
    );
  });
});
