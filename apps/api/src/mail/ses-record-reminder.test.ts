import type { SendEmailCommand } from "@aws-sdk/client-sesv2";
import { describe, expect, it } from "vitest";

import { createSesRecordReminder } from "./ses-record-reminder.js";
import type { SesInfoFields } from "./ses-otp-mail.js";

const to = "synthetic.staff@example.test";
const base = { from: "no-reply@mail.example.test", configurationSet: "community-hub-records" };

function adapter(adminOrigin: string | undefined, fail = false) {
  const commands: SendEmailCommand[] = [];
  const info: SesInfoFields[] = [];
  const mail = createSesRecordReminder({
    ...base,
    adminOrigin,
    client: () => ({
      send: async (command) => {
        commands.push(command);
        if (fail) {
          throw new Error("synthetic provider text with an address");
        }
        return {};
      },
    }),
    info: (fields) => info.push(fields),
  });
  return { mail, commands, info };
}

describe("createSesRecordReminder", () => {
  it("sends the title, the due date, whether it renews and the sign-in address, and no link to a file", async () => {
    const { mail, commands } = adapter("https://admin.example.test");
    await mail.send({
      to,
      title: "Building\r\ninsurance",
      dueDate: "2027-03-10",
      autoRenewal: false,
    });
    const input = commands[0]!.input;
    expect(input.Destination?.ToAddresses).toEqual([to]);
    expect(input.ReplyToAddresses).toBeUndefined();
    expect(input.Content?.Simple?.Subject?.Data).toBe("Due soon: Building insurance");
    expect(input.Content?.Simple?.Body?.Text?.Data).toBe(
      [
        "Building insurance is due on 10 March 2027.",
        "It does not renew by itself.",
        "",
        "Sign in to Community Hub to see it.",
        "",
        "https://admin.example.test",
      ].join("\n"),
    );
  });

  it("says when it renews by itself, and leaves the address out when none is configured", async () => {
    const { mail, commands } = adapter(undefined);
    await mail.send({ to, title: "Licence", dueDate: "2027-12-01", autoRenewal: true });
    expect(commands[0]!.input.Content?.Simple?.Body?.Text?.Data).toBe(
      "Licence is due on 1 December 2027.\nIt renews by itself.\n\nSign in to Community Hub to see it.",
    );
  });

  it("throws on a failed send and logs no address, title or provider text", async () => {
    const { mail, info } = adapter(undefined, true);
    await expect(
      mail.send({ to, title: "Sentinel", dueDate: "2027-03-10", autoRenewal: false }),
    ).rejects.toThrow();
    expect(info).toEqual([{ operation: "send_email", outcome: "failed", errorClass: "Error" }]);
  });
});
