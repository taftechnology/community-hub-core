import { describe, expect, it } from "vitest";

import { InboxTimeout, readAccepted, readMessage, type InboxDeps } from "./inbox.js";

const ZONE = "staging.example.invalid";
const SEND = `mail.${ZONE}`;
const TO = `proof-owner-1@inbox.${ZONE}`;
const FROM = `no-reply@${SEND}`;
const CODE = "48151623";
const TOKEN = "tokenABC-_123";

interface Options {
  from?: string;
  to?: string;
  subject?: string;
  auth?: string;
  spam?: string | null;
  virus?: string | null;
  text?: string;
  encoding?: "plain" | "qp" | "base64" | "multipart";
  extraAuth?: string;
}

const GOOD_AUTH = `amazonses.com; spf=pass (spfCheck: ok) client-ip=192.0.2.1; dkim=pass header.i=@${SEND}; dmarc=pass header.from=${SEND};`;

function mime(options: Options = {}): string {
  const text = options.text ?? `Your sign-in code is ${CODE}. It expires in 10 minutes.`;
  const lines = [
    "Return-Path: <bounce@example.invalid>",
    ...(options.spam === null ? [] : [`X-SES-Spam-Verdict: ${options.spam ?? "PASS"}`]),
    ...(options.virus === null ? [] : [`X-SES-Virus-Verdict: ${options.virus ?? "PASS"}`]),
    `Authentication-Results: ${options.auth ?? GOOD_AUTH}`,
    ...(options.extraAuth === undefined ? [] : [`Authentication-Results: ${options.extraAuth}`]),
    `From: Community Hub <${options.from ?? FROM}>`,
    `To: ${options.to ?? TO}`,
    `Subject: ${options.subject ?? "Your sign-in code"}`,
    "MIME-Version: 1.0",
  ];
  const encoding = options.encoding ?? "plain";
  if (encoding === "multipart") {
    return [
      ...lines,
      'Content-Type: multipart/alternative; boundary="b1"',
      "",
      "--b1",
      "Content-Type: text/html; charset=UTF-8",
      "Content-Transfer-Encoding: 7bit",
      "",
      "<p>html only 99999999</p>",
      "--b1",
      "Content-Type: text/plain; charset=UTF-8",
      "Content-Transfer-Encoding: 7bit",
      "",
      text,
      "--b1--",
      "",
    ].join("\r\n");
  }
  if (encoding === "qp") {
    const qp = text.replace(/ /g, "=20").replace(/(.{40})/g, "$1=\r\n");
    return [
      ...lines,
      "Content-Type: text/plain; charset=UTF-8",
      "Content-Transfer-Encoding: quoted-printable",
      "",
      qp,
      "",
    ].join("\r\n");
  }
  if (encoding === "base64") {
    return [
      ...lines,
      "Content-Type: text/plain; charset=UTF-8",
      "Content-Transfer-Encoding: base64",
      "",
      Buffer.from(text, "utf8").toString("base64"),
      "",
    ].join("\r\n");
  }
  return [...lines, "Content-Type: text/plain; charset=UTF-8", "", text, ""].join("\r\n");
}

function inviteText(): string {
  return `You're invited to a-community on Community Hub. Accept your invitation by 2026-12-20T00:00:00.000Z using the following link:\r\n\r\nhttps://admin.${ZONE}/#invite=${TOKEN}\r\n\r\nIf you weren't expecting this, you can ignore it.`;
}

function fakeInbox(messages: { key: string; at: number; body: string }[]) {
  const state = { messages: [...messages], deleted: [] as string[], clock: 0, sleeps: 0 };
  const deps: InboxDeps = {
    zone: ZONE,
    now: () => state.clock,
    sleep: (ms) => {
      state.clock += ms;
      state.sleeps += 1;
      return Promise.resolve();
    },
    list: () =>
      Promise.resolve(state.messages.map((m) => ({ key: m.key, lastModified: new Date(m.at) }))),
    read: (key) => {
      const found = state.messages.find((m) => m.key === key);
      return found === undefined ? Promise.reject(new Error("gone")) : Promise.resolve(found.body);
    },
    remove: (key) => {
      state.deleted.push(key);
      state.messages = state.messages.filter((m) => m.key !== key);
      return Promise.resolve();
    },
  };
  return { deps, state };
}

const SIGN_IN = { recipient: TO, kind: "sign-in" } as const;

describe("inbox reader: accepted messages", () => {
  it("extracts the 8-digit code from a plain message and deletes the object", async () => {
    const { deps, state } = fakeInbox([{ key: "mail/a", at: 1, body: mime() }]);
    expect(await readMessage(deps, SIGN_IN)).toBe(CODE);
    expect(state.deleted).toEqual(["mail/a"]);
  });

  it.each(["qp", "base64", "multipart"] as const)("decodes a %s body", async (encoding) => {
    const { deps } = fakeInbox([{ key: "mail/a", at: 1, body: mime({ encoding }) }]);
    expect(await readMessage(deps, SIGN_IN)).toBe(CODE);
  });

  it("takes the newest of two matching messages", async () => {
    const { deps, state } = fakeInbox([
      { key: "mail/old", at: 1, body: mime({ text: "Your sign-in code is 11111111." }) },
      { key: "mail/new", at: 2, body: mime({ text: "Your sign-in code is 22222222." }) },
    ]);
    expect(await readMessage(deps, SIGN_IN)).toBe("22222222");
    expect(state.deleted).toEqual(["mail/new"]);
  });

  it("reads an invitation and returns the in-page fragment, not the link", async () => {
    const { deps } = fakeInbox([
      {
        key: "mail/i",
        at: 1,
        body: mime({
          subject: "You're invited to a-community on Community Hub",
          text: inviteText(),
        }),
      },
    ]);
    const fragment = await readMessage(deps, { recipient: TO, kind: "invitation" });
    expect(fragment).toBe(`#invite=${TOKEN}`);
  });

  it("matches only the asked recipient and kind", async () => {
    const { deps, state } = fakeInbox([
      { key: "mail/other", at: 5, body: mime({ to: `someone-else@inbox.${ZONE}` }) },
      { key: "mail/inv", at: 4, body: mime({ subject: "You're invited to x on Community Hub" }) },
      { key: "mail/mine", at: 1, body: mime() },
    ]);
    expect(await readMessage(deps, SIGN_IN)).toBe(CODE);
    expect(state.deleted).toEqual(["mail/mine"]);
  });

  it("polls every 2 seconds until the message arrives", async () => {
    const { deps, state } = fakeInbox([]);
    const arrive = deps.sleep;
    let polls = 0;
    deps.sleep = async (ms) => {
      await arrive(ms);
      polls += 1;
      if (polls === 3) {
        state.messages.push({ key: "mail/late", at: 9, body: mime() });
      }
    };
    expect(await readMessage(deps, SIGN_IN)).toBe(CODE);
    expect(state.clock).toBe(6000);
  });
});

describe("inbox reader: refused messages are ignored", () => {
  const bad: [string, Options][] = [
    ["wrong subject", { subject: "Something else" }],
    ["wrong From domain", { from: `no-reply@evil.${ZONE}` }],
    ["wrong From local part", { from: `attacker@${SEND}` }],
    ["From on the zone itself", { from: `no-reply@${ZONE}` }],
    ["dkim fail", { auth: GOOD_AUTH.replace("dkim=pass", "dkim=fail") }],
    [
      "dkim domain outside the sending domain",
      { auth: GOOD_AUTH.replace(`@${SEND}`, "@other.example.invalid") },
    ],
    ["dkim domain is a lookalike suffix", { auth: GOOD_AUTH.replace(`@${SEND}`, `@x${SEND}`) }],
    ["dmarc fail", { auth: GOOD_AUTH.replace("dmarc=pass", "dmarc=fail") }],
    ["no dmarc", { auth: `amazonses.com; dkim=pass header.i=@${SEND};` }],
    ["no authentication results", { auth: "" }],
    ["spam FAIL", { spam: "FAIL" }],
    ["spam verdict missing", { spam: null }],
    ["virus FAIL", { virus: "FAIL" }],
    ["virus verdict missing", { virus: null }],
    [
      "a forged second Authentication-Results header",
      { auth: GOOD_AUTH.replace("dmarc=pass", "dmarc=fail"), extraAuth: GOOD_AUTH },
    ],
  ];

  it.each(bad)("ignores a message with %s, and leaves it alone", async (_name, options) => {
    const { deps, state } = fakeInbox([{ key: "mail/bad", at: 1, body: mime(options) }]);
    await expect(readMessage(deps, SIGN_IN)).rejects.toBeInstanceOf(InboxTimeout);
    expect(state.deleted).toEqual([]);
  });

  it("falls through to an older message that passes", async () => {
    const { deps, state } = fakeInbox([
      { key: "mail/good", at: 1, body: mime() },
      {
        key: "mail/bad",
        at: 2,
        body: mime({ spam: "FAIL", text: "Your sign-in code is 99999999." }),
      },
    ]);
    expect(await readMessage(deps, SIGN_IN)).toBe(CODE);
    expect(state.deleted).toEqual(["mail/good"]);
  });
});

describe("inbox reader: timeout", () => {
  it("gives up after 60 seconds and names no address, code or zone", async () => {
    const { deps, state } = fakeInbox([]);
    try {
      await readMessage(deps, SIGN_IN);
      expect.unreachable();
    } catch (error) {
      expect(error).toBeInstanceOf(InboxTimeout);
      const message = (error as Error).message;
      expect(message).not.toContain("proof-owner");
      expect(message).not.toContain("example.invalid");
      expect(message).not.toContain("@");
    }
    expect(state.clock).toBeGreaterThanOrEqual(60_000);
    expect(state.clock).toBeLessThan(64_000);
  });
});

describe("the code that proves a new sign-in address", () => {
  const changeMail = () =>
    mime({
      subject: "Confirm your new Community Hub email",
      text: "Your code to confirm this address is 87654321. It expires in 10 minutes.",
    });

  it("is read under its own subject, and not as a sign-in code", () => {
    expect(readAccepted(changeMail(), ZONE, TO, "email-change")).toBe("87654321");
    expect(readAccepted(changeMail(), ZONE, TO, "sign-in")).toBeUndefined();
    expect(readAccepted(mime({}), ZONE, TO, "email-change")).toBeUndefined();
  });

  it("is the sink's eight-digit code locally", async () => {
    const sink = {
      records: () => [{ kind: "otp" as const, to: TO, code: "87654321", at: new Date(0) }],
    };
    let now = 0;
    await expect(
      readMessage(
        { sink, now: () => now, sleep: async (ms) => void (now += ms) },
        { recipient: TO, kind: "email-change" },
      ),
    ).resolves.toBe("87654321");
  });
});

describe("a member's sign-in code", () => {
  const code = "135790";
  const memberMail = (subject = "Your Parish Hub sign-in code") =>
    mime({
      subject,
      text: `Your Parish Hub sign-in code for Parish 246810 is ${code}. It expires in 10 minutes.`,
    });

  it("is the six digits after is, under the member's subject only", () => {
    expect(readAccepted(memberMail(), ZONE, TO, "member-sign-in")).toBe(code);
    expect(
      readAccepted(memberMail("Your sign-in code"), ZONE, TO, "member-sign-in"),
    ).toBeUndefined();
    expect(readAccepted(memberMail(), ZONE, TO, "sign-in")).toBeUndefined();
  });

  it("is read from the local sink as the six-digit code, not a staff code", async () => {
    const at = new Date();
    const records = [
      { kind: "otp", to: TO, code, at },
      { kind: "otp", to: TO, code: CODE, at },
    ] as const;
    let clock = 0;
    const source = {
      sink: { records: () => records },
      now: () => (clock += 1_000),
      sleep: async () => undefined,
    };
    await expect(readMessage(source, { recipient: TO, kind: "member-sign-in" })).resolves.toBe(
      code,
    );
  });
});
