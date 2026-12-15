import type { SendEmailCommand } from "@aws-sdk/client-sesv2";
import { describe, expect, it, vi } from "vitest";

import { createSesFormConfirmation } from "./ses-form-confirmation.js";
import { FormMailUnavailable, type SesClientLike, type SesInfoFields } from "./ses-form-notice.js";

const to = "synthetic.visitor@example.test";
const base = { from: "no-reply@mail.example.test", configurationSet: "community-hub-forms" };

describe("createSesFormConfirmation", () => {
  it("sends fixed wording and the community's name to the typed address only, no reply-to, no answers (pin 49)", async () => {
    const commands: SendEmailCommand[] = [];
    const info: SesInfoFields[] = [];
    const client: SesClientLike = {
      send: vi.fn(async (command) => {
        commands.push(command);
        return { MessageId: "msg-form-2" };
      }),
    };
    const mail = createSesFormConfirmation({
      ...base,
      client: () => client,
      info: (fields) => info.push(fields),
    });
    await mail.sendConfirmation({ to, communityName: "St Test", communityId: "c1" });
    const input = commands[0]!.input;
    expect(input.Destination?.ToAddresses).toEqual([to]);
    expect(input.ReplyToAddresses).toBeUndefined();
    expect(input.Content?.Simple?.Subject?.Data).toBe("Thank you for contacting St Test");
    expect(input.Content?.Simple?.Body?.Text?.Data).toBe(
      "Thank you for contacting St Test. We have received your message.",
    );
    expect(info).toEqual([{ operation: "send_email", outcome: "ok" }]);
  });

  it("throws FormMailUnavailable and logs only the error class when SES fails (pin 49)", async () => {
    const info: SesInfoFields[] = [];
    const failure = Object.assign(new Error(`rejected ${to}`), { name: "Throttling" });
    const mail = createSesFormConfirmation({
      ...base,
      client: () => ({ send: () => Promise.reject(failure) }),
      info: (fields) => info.push(fields),
    });
    await expect(
      mail.sendConfirmation({ to, communityName: "St Test", communityId: "c1" }),
    ).rejects.toBeInstanceOf(FormMailUnavailable);
    expect(info).toEqual([
      { operation: "send_email", outcome: "failed", errorClass: "Throttling" },
    ]);
    expect(JSON.stringify(info)).not.toContain("example.test");
  });
});
