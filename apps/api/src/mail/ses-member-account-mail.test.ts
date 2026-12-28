import { SendEmailCommand } from "@aws-sdk/client-sesv2";
import { MemberAccountMailUnavailable, rejectingMemberAccountMail } from "@community-hub/identity";
import { describe, expect, it, vi } from "vitest";

import {
  createSesMemberAccountMail,
  memberDeletedBody,
  type SesClientLike,
  type SesInfoFields,
} from "./ses-member-account-mail.js";

describe("createSesMemberAccountMail", () => {
  const from = "no-reply@mail.example.test";
  const configurationSet = "community-hub-notices";
  const to = "member@example.test";

  it("sends the plain-text confirmation with the Site Title and the donation line, and logs ok", async () => {
    const commands: SendEmailCommand[] = [];
    const infoCalls: SesInfoFields[] = [];
    const client: SesClientLike = {
      send: vi.fn(async (command) => {
        commands.push(command);
        return { MessageId: "msg-1" };
      }),
    };
    const mail = createSesMemberAccountMail({
      client: () => client,
      from,
      configurationSet,
      info: (fields) => infoCalls.push(fields),
    });
    await mail.sendDeleted({ to, siteTitle: "St Synthetic Parish" });
    expect(commands).toHaveLength(1);
    const simple = commands[0]?.input.Content?.Simple;
    expect(simple?.Subject?.Data).toBe("Your Parish Hub account has been deleted");
    const body = simple?.Body?.Text?.Data ?? "";
    expect(body).toContain("St Synthetic Parish");
    expect(body).toContain(
      "Donation and membership payment records are kept for 7 years for tax and audit purposes.",
    );
    expect(body).not.toContain(to);
    expect(body).not.toMatch(/https?:\/\//i);
    expect(simple).not.toHaveProperty("Html");
    expect(commands[0]?.input.Destination).toEqual({ ToAddresses: [to] });
    expect(infoCalls).toEqual([{ operation: "send_email", outcome: "ok" }]);
    expect(memberDeletedBody("X")).toBe(
      "Your Parish Hub account for X has been deleted. Your contact record and the details held with it have been removed.\n\nDonation and membership payment records are kept for 7 years for tax and audit purposes. If you volunteered, your parish may keep the record of your volunteer checks.\n\nIf you didn't ask for this, contact your parish office.",
    );
  });

  it.each([
    [
      "sendPasskeyAdded",
      "A passkey was added to your Parish Hub account",
      "A passkey was added to your Parish Hub account. It lets the person holding that phone see and remove your children's records in the app. If this was not you, contact your parish straight away and ask them to reset it.",
    ],
    [
      "sendPasskeyReset",
      "Your Parish Hub passkey was reset",
      "Your parish reset the passkey on your Parish Hub account and signed you out of the app. Sign in again to set up a new one. If you did not ask for this, contact your parish.",
    ],
  ] as const)("%s sends the spec's subject and body, plain text", async (method, subject, body) => {
    const commands: SendEmailCommand[] = [];
    const client: SesClientLike = {
      send: vi.fn(async (command) => {
        commands.push(command);
        return { MessageId: "msg-2" };
      }),
    };
    const mail = createSesMemberAccountMail({
      client: () => client,
      from,
      configurationSet,
      info: () => undefined,
    });
    await mail[method]({ to });
    expect(commands.map((command) => command.input)).toEqual([
      {
        FromEmailAddress: from,
        Destination: { ToAddresses: [to] },
        ConfigurationSetName: configurationSet,
        Content: { Simple: { Subject: { Data: subject }, Body: { Text: { Data: body } } } },
      },
    ]);
  });

  it("maps an SDK rejection to MemberAccountMailUnavailable and logs the class only", async () => {
    class MessageRejected extends Error {
      constructor() {
        super(`Email address ${to} is not verified.`);
        this.name = "MessageRejected";
      }
    }
    const infoCalls: SesInfoFields[] = [];
    const client: SesClientLike = {
      send: vi.fn(async () => {
        throw new MessageRejected();
      }),
    };
    const mail = createSesMemberAccountMail({
      client: () => client,
      from,
      configurationSet,
      info: (fields) => infoCalls.push(fields),
    });
    await expect(mail.sendDeleted({ to, siteTitle: "T" })).rejects.toBeInstanceOf(
      MemberAccountMailUnavailable,
    );
    expect(infoCalls).toEqual([
      { operation: "send_email", outcome: "failed", errorClass: "MessageRejected" },
    ]);
    expect(JSON.stringify(infoCalls)).not.toContain(to);
  });

  it("times out and logs the outcome only", async () => {
    const infoCalls: SesInfoFields[] = [];
    const client: SesClientLike = { send: vi.fn(() => new Promise(() => undefined)) };
    const mail = createSesMemberAccountMail({
      client: () => client,
      from,
      configurationSet,
      deadlineMs: 10,
      info: (fields) => infoCalls.push(fields),
    });
    await expect(mail.sendDeleted({ to, siteTitle: "T" })).rejects.toBeInstanceOf(
      MemberAccountMailUnavailable,
    );
    expect(infoCalls).toEqual([{ operation: "send_email", outcome: "timeout" }]);
  });

  it("the rejecting default always fails", async () => {
    await expect(
      rejectingMemberAccountMail.sendDeleted({ to, siteTitle: "T" }),
    ).rejects.toBeInstanceOf(MemberAccountMailUnavailable);
    await expect(rejectingMemberAccountMail.sendPasskeyAdded({ to })).rejects.toBeInstanceOf(
      MemberAccountMailUnavailable,
    );
    await expect(rejectingMemberAccountMail.sendPasskeyReset({ to })).rejects.toBeInstanceOf(
      MemberAccountMailUnavailable,
    );
  });
});
