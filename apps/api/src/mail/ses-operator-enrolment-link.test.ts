import { SendEmailCommand } from "@aws-sdk/client-sesv2";
import { OperatorEnrolmentMailUnavailable } from "@community-hub/identity";
import { describe, expect, it, vi } from "vitest";

import {
  createSesOperatorEnrolmentLink,
  enrolmentLinkFor,
  type SesClientLike,
  type SesInfoFields,
} from "./ses-operator-enrolment-link.js";

const ORIGIN = "https://ops.configured.example.test";
const CODE = "ABCD1234EFGH5678JKLM9012NPQR3456";
const TO = "operator@example.test";

function build(client: SesClientLike, info?: (fields: SesInfoFields) => void, deadlineMs?: number) {
  return createSesOperatorEnrolmentLink({
    client: () => client,
    from: "no-reply@mail.example.test",
    configurationSet: "community-hub-test",
    opsOrigin: ORIGIN,
    ...(info === undefined ? {} : { info }),
    ...(deadlineMs === undefined ? {} : { deadlineMs }),
  });
}

describe("createSesOperatorEnrolmentLink", () => {
  it("links to <configured origin>/#/enrol?code=<code>, with no ? before the #", () => {
    expect(enrolmentLinkFor(ORIGIN, CODE)).toBe(`${ORIGIN}/#/enrol?code=${CODE}`);
    expect(enrolmentLinkFor(`${ORIGIN}/`, CODE)).toBe(`${ORIGIN}/#/enrol?code=${CODE}`);
    const link = enrolmentLinkFor(ORIGIN, CODE);
    expect(link.indexOf("#")).toBeLessThan(link.indexOf("?"));
    expect(link.split("?")).toHaveLength(2);
  });

  it("sends one email to the recipient only, with the link in the body and no other personal data", async () => {
    const commands: SendEmailCommand[] = [];
    const client: SesClientLike = {
      send: vi.fn(async (command: SendEmailCommand) => {
        commands.push(command);
        return {};
      }),
    };
    const infos: SesInfoFields[] = [];
    await build(client, (fields) => infos.push(fields)).send({ to: TO, code: CODE });

    expect(commands).toHaveLength(1);
    const input = commands[0]!.input;
    expect(input.Destination).toEqual({ ToAddresses: [TO] });
    expect(input.FromEmailAddress).toBe("no-reply@mail.example.test");
    expect(input.ConfigurationSetName).toBe("community-hub-test");
    const body = input.Content?.Simple?.Body?.Text?.Data ?? "";
    expect(body).toContain(`${ORIGIN}/#/enrol?code=${CODE}`);
    // The address is the recipient and nowhere else.
    expect(body).not.toContain(TO);
    expect(input.Content?.Simple?.Subject?.Data ?? "").not.toContain(TO);
    expect(JSON.stringify(infos)).not.toContain(CODE);
    expect(infos).toEqual([{ operation: "send_email", outcome: "ok" }]);
  });

  it("takes its origin from its configuration, never from a request", async () => {
    const commands: SendEmailCommand[] = [];
    const client: SesClientLike = {
      send: async (command: SendEmailCommand) => {
        commands.push(command);
        return {};
      },
    };
    // The adapter has no request to read a Host from: its only origin is the configured one.
    const mail = build(client);
    await mail.send({ to: TO, code: CODE });
    const body = commands[0]!.input.Content?.Simple?.Body?.Text?.Data ?? "";
    const links = body.match(/https?:\/\/\S+/g) ?? [];
    expect(links).toEqual([`${ORIGIN}/#/enrol?code=${CODE}`]);
  });

  it("answers OperatorEnrolmentMailUnavailable on a failure and on a timeout, logging neither the code nor the address", async () => {
    const infos: SesInfoFields[] = [];
    const failing: SesClientLike = { send: () => Promise.reject(new Error(`boom ${TO} ${CODE}`)) };
    await expect(
      build(failing, (f) => infos.push(f)).send({ to: TO, code: CODE }),
    ).rejects.toBeInstanceOf(OperatorEnrolmentMailUnavailable);
    const hanging: SesClientLike = { send: () => new Promise(() => undefined) };
    await expect(
      build(hanging, (f) => infos.push(f), 20).send({ to: TO, code: CODE }),
    ).rejects.toBeInstanceOf(OperatorEnrolmentMailUnavailable);
    expect(infos).toEqual([
      { operation: "send_email", outcome: "failed" },
      { operation: "send_email", outcome: "timeout" },
    ]);
    expect(JSON.stringify(infos)).not.toContain(TO);
    expect(JSON.stringify(infos)).not.toContain(CODE);
  });
});
