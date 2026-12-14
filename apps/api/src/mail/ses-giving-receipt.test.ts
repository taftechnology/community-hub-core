import { SendEmailCommand } from "@aws-sdk/client-sesv2";
import { ReceiptMailUnavailable } from "@community-hub/giving";
import { describe, expect, it, vi } from "vitest";

import {
  createSesGivingReceipt,
  type SesClientLike,
  type SesInfoFields,
} from "./ses-giving-receipt.js";

const to = "synthetic.donor@example.test";
const subject = "Your receipt R-1 from Synthetic Parish";
const text = "Receipt R-1\nDear Synthetic Donor,";

describe("createSesGivingReceipt", () => {
  it("sends one plain-text message to the donor and logs fixed fields only", async () => {
    const commands: SendEmailCommand[] = [];
    const info: SesInfoFields[] = [];
    const client: SesClientLike = {
      send: vi.fn(async (command) => {
        commands.push(command);
        return { MessageId: "msg-giving-1" };
      }),
    };
    const mail = createSesGivingReceipt({
      client: () => client,
      from: "no-reply@mail.example.test",
      configurationSet: "community-hub-giving",
      info: (fields) => info.push(fields),
    });
    await mail.send({ to, subject, text });
    expect(commands).toHaveLength(1);
    const input = commands[0]!.input;
    expect(input.Destination?.ToAddresses).toEqual([to]);
    expect(input.Content?.Simple?.Subject?.Data).toBe(subject);
    expect(input.Content?.Simple?.Body?.Text?.Data).toBe(text);
    expect(info).toEqual([{ operation: "send_email", outcome: "ok" }]);
  });

  it("throws ReceiptMailUnavailable and logs only the error class when SES fails", async () => {
    const info: SesInfoFields[] = [];
    const failure = Object.assign(new Error(`rejected ${to}`), { name: "MessageRejected" });
    const mail = createSesGivingReceipt({
      client: () => ({ send: () => Promise.reject(failure) }),
      from: "no-reply@mail.example.test",
      configurationSet: "community-hub-giving",
      info: (fields) => info.push(fields),
    });
    await expect(mail.send({ to, subject, text })).rejects.toBeInstanceOf(ReceiptMailUnavailable);
    expect(info).toEqual([
      { operation: "send_email", outcome: "failed", errorClass: "MessageRejected" },
    ]);
    expect(JSON.stringify(info)).not.toContain("example.test");
  });

  it("times out", async () => {
    const info: SesInfoFields[] = [];
    const mail = createSesGivingReceipt({
      client: () => ({ send: () => new Promise(() => {}) }),
      from: "no-reply@mail.example.test",
      configurationSet: "community-hub-giving",
      deadlineMs: 20,
      info: (fields) => info.push(fields),
    });
    await expect(mail.send({ to, subject, text })).rejects.toBeInstanceOf(ReceiptMailUnavailable);
    expect(info).toEqual([{ operation: "send_email", outcome: "timeout" }]);
  });
});
