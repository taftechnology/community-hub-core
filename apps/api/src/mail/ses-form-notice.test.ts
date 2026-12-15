import type { SendEmailCommand } from "@aws-sdk/client-sesv2";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  FormMailUnavailable,
  createSesFormNotice,
  type SesClientLike,
  type SesInfoFields,
} from "./ses-form-notice.js";

const to = "synthetic.staff@example.test";
const base = { from: "no-reply@mail.example.test", configurationSet: "community-hub-forms" };

afterEach(() => {
  vi.useRealTimers();
});

describe("createSesFormNotice", () => {
  it("sends one plain-text notice with the form title and the sign-in address only, no reply-to, no answers (pins 49 and 74)", async () => {
    const commands: SendEmailCommand[] = [];
    const info: SesInfoFields[] = [];
    const client: SesClientLike = {
      send: vi.fn(async (command) => {
        commands.push(command);
        return { MessageId: "msg-form-1" };
      }),
    };
    const mail = createSesFormNotice({
      ...base,
      client: () => client,
      adminOrigin: "https://admin.example.test",
      info: (fields) => info.push(fields),
    });
    await mail.sendNotice({ to, formTitle: "Contact Us", communityId: "c1" });
    expect(commands).toHaveLength(1);
    const input = commands[0]!.input;
    expect(input.Destination?.ToAddresses).toEqual([to]);
    expect(input.ReplyToAddresses).toBeUndefined();
    expect(input.Content?.Simple?.Subject?.Data).toBe("New enquiry: Contact Us");
    expect(input.Content?.Simple?.Body?.Text?.Data).toBe(
      "A new enquiry arrived for Contact Us. Sign in to Community Hub to read it.\n\nhttps://admin.example.test",
    );
    expect(JSON.stringify(input)).not.toMatch(/submission|reference|token/i);
    expect(info).toEqual([{ operation: "send_email", outcome: "ok" }]);
  });

  it("leaves the address line out when none is configured and keeps a title on one line", async () => {
    const commands: SendEmailCommand[] = [];
    const mail = createSesFormNotice({
      ...base,
      client: () => ({
        send: async (command) => {
          commands.push(command);
          return {};
        },
      }),
      adminOrigin: undefined,
      info: () => undefined,
    });
    await mail.sendNotice({ to, formTitle: "Prayer\r\nBcc: x@example.test", communityId: "c1" });
    const input = commands[0]!.input;
    expect(input.Content?.Simple?.Subject?.Data).toBe("New enquiry: Prayer Bcc: x@example.test");
    expect(input.Content?.Simple?.Body?.Text?.Data).not.toContain("\n\n");
  });

  it("throws FormMailUnavailable and logs only the error class when SES fails (pin 49)", async () => {
    const info: SesInfoFields[] = [];
    const failure = Object.assign(new Error(`rejected ${to}`), { name: "MessageRejected" });
    const mail = createSesFormNotice({
      ...base,
      client: () => ({ send: () => Promise.reject(failure) }),
      adminOrigin: undefined,
      info: (fields) => info.push(fields),
    });
    await expect(mail.sendNotice({ to, formTitle: "T", communityId: "c1" })).rejects.toBeInstanceOf(
      FormMailUnavailable,
    );
    expect(info).toEqual([
      { operation: "send_email", outcome: "failed", errorClass: "MessageRejected" },
    ]);
    expect(JSON.stringify(info)).not.toContain("example.test");
  });

  it("times out at the injected deadline without waiting for the real clock", async () => {
    vi.useFakeTimers();
    const info: SesInfoFields[] = [];
    const mail = createSesFormNotice({
      ...base,
      client: () => ({ send: () => new Promise(() => undefined) }),
      adminOrigin: undefined,
      deadlineMs: 5_000,
      info: (fields) => info.push(fields),
    });
    const outcome = expect(
      mail.sendNotice({ to, formTitle: "T", communityId: "c1" }),
    ).rejects.toBeInstanceOf(FormMailUnavailable);
    await vi.advanceTimersByTimeAsync(5_000);
    await outcome;
    expect(info).toEqual([{ operation: "send_email", outcome: "timeout" }]);
  });
});
