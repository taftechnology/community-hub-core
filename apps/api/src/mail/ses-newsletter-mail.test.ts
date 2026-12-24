import { describe, expect, it, vi } from "vitest";

import { createSesNewsletterMail } from "./ses-newsletter-mail.js";
import type { SesClientLike } from "./ses-otp-mail.js";

const message = {
  to: "ada@example.test",
  fromName: "Synthetic Parish",
  replyTo: "office@example.test",
  subject: "Confirm your email for Synthetic Parish",
  text: "Open https://api.example.test/v1/public/newsletter/confirm?t=synthetic-token",
};

function adapter(send: (command: unknown) => Promise<unknown>, deadlineMs?: number) {
  const info = vi.fn();
  const client = { send: vi.fn(send) } as unknown as SesClientLike;
  const mail = createSesNewsletterMail({
    client: () => client,
    from: "mail@example.test",
    configurationSet: "synthetic-set",
    info,
    ...(deadlineMs === undefined ? {} : { deadlineMs }),
  });
  return { mail, info, send: client.send as ReturnType<typeof vi.fn> };
}

describe("the newsletter confirmation through SES", () => {
  it("sends plain text from the community's name, with no list headers", async () => {
    const { mail, send } = adapter(async () => ({}));
    await mail.send(message);

    const input = (send.mock.calls[0]![0] as { input: Record<string, unknown> }).input;
    expect(input).toEqual({
      FromEmailAddress: expect.stringContaining("<mail@example.test>"),
      Destination: { ToAddresses: ["ada@example.test"] },
      ReplyToAddresses: ["office@example.test"],
      ConfigurationSetName: "synthetic-set",
      Content: {
        Simple: {
          Subject: { Data: message.subject, Charset: "UTF-8" },
          Body: { Text: { Data: message.text, Charset: "UTF-8" } },
        },
      },
    });
  });

  it("leaves out a reply address that isn't one", async () => {
    const { mail, send } = adapter(async () => ({}));
    await mail.send({ ...message, replyTo: "not an address" });
    const input = (send.mock.calls[0]![0] as { input: Record<string, unknown> }).input;
    expect(input.ReplyToAddresses).toBeUndefined();
  });

  it("never throws, and logs no address, name or link", async () => {
    const failed = adapter(async () => {
      throw new TypeError(`refused ${message.to}`);
    });
    const slow = adapter(() => new Promise(() => {}), 5);
    await failed.mail.send(message);
    await slow.mail.send(message);

    expect(failed.info.mock.calls).toEqual([
      [{ operation: "send_email", outcome: "failed", errorClass: "TypeError" }],
    ]);
    expect(slow.info.mock.calls).toEqual([[{ operation: "send_email", outcome: "timeout" }]]);
  });
});
