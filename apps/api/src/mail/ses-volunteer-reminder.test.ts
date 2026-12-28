import type { SendEmailCommand } from "@aws-sdk/client-sesv2";
import { describe, expect, it } from "vitest";

import { createSesVolunteerReminder } from "./ses-volunteer-reminder.js";
import type { SesInfoFields } from "./ses-otp-mail.js";

const to = "synthetic.staff@example.test";
const base = { from: "no-reply@mail.example.test", configurationSet: "community-hub-volunteers" };

function adapter(adminOrigin: string | undefined, fail = false) {
  const commands: SendEmailCommand[] = [];
  const info: SesInfoFields[] = [];
  const mail = createSesVolunteerReminder({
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

describe("createSesVolunteerReminder", () => {
  it("says how many checks need attention and where to sign in, and names nobody", async () => {
    const { mail, commands } = adapter("https://admin.example.test");
    await mail.send({ to, count: 3 });
    const input = commands[0]!.input;
    expect(input.Destination?.ToAddresses).toEqual([to]);
    expect(input.ReplyToAddresses).toBeUndefined();
    expect(input.Content?.Simple?.Subject?.Data).toBe("Volunteer checks need attention");
    expect(input.Content?.Simple?.Body?.Text?.Data).toBe(
      [
        "3 volunteer checks need attention.",
        "",
        "Sign in to Community Hub to see them.",
        "",
        "https://admin.example.test",
      ].join("\n"),
    );
  });

  it("counts one check, and leaves the address out when none is configured", async () => {
    const { mail, commands } = adapter(undefined);
    await mail.send({ to, count: 1 });
    expect(commands[0]!.input.Content?.Simple?.Body?.Text?.Data).toBe(
      "1 volunteer check needs attention.\n\nSign in to Community Hub to see it.",
    );
  });

  it("throws on a failed send and logs no address or provider text", async () => {
    const { mail, info } = adapter(undefined, true);
    await expect(mail.send({ to, count: 1 })).rejects.toThrow();
    expect(info).toEqual([{ operation: "send_email", outcome: "failed", errorClass: "Error" }]);
  });
});
