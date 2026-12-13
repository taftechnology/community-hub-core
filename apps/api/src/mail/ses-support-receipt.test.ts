import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SendEmailCommand } from "@aws-sdk/client-sesv2";
import { SupportReceiptMailUnavailable } from "@community-hub/support";
import {
  createSesSupportReceipt,
  type SesClientLike,
  type SesInfoFields,
} from "./ses-support-receipt.js";

describe("createSesSupportReceipt", () => {
  const from = "no-reply@mail.example.test";
  const configurationSet = "community-hub-support";
  const to = "sender@example.test";
  const reference = "SR-7KQ4-M2XD-9H3W";

  // The surrounding scope of a real request. None of it may reach the adapter's command.
  const sentinelSubject = "SUBJECT-" + "SENTINEL-1";
  const sentinelMessage = "MESSAGE-" + "SENTINEL-2";
  const sentinelCategory = "CATEGORY-" + "SENTINEL-3";
  const sentinelOrganisation = "ORGANISATION-" + "SENTINEL-4";

  beforeEach(() => {
    vi.useRealTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("pin 60: the command has one recipient, the reference in subject and body, and nothing else of the request", async () => {
    const scope = {
      subject: sentinelSubject,
      message: sentinelMessage,
      category: sentinelCategory,
      organisationName: sentinelOrganisation,
    };
    const commands: SendEmailCommand[] = [];
    const infoCalls: SesInfoFields[] = [];
    const client: SesClientLike = {
      send: vi.fn(async (command) => {
        commands.push(command);
        return { MessageId: "msg-support-12345" };
      }),
    };

    const mail = createSesSupportReceipt({
      client: () => client,
      from,
      configurationSet,
      info: (fields) => infoCalls.push(fields),
    });

    // A caller that hands over the whole request must still get a receipt with the reference only:
    // the adapter reads the recipient and the reference and nothing else of its input.
    await mail.send({ to, reference, kind: "received", ...scope } as {
      to: string;
      reference: string;
      kind: "received";
    });

    expect(commands).toHaveLength(1);
    const cmd = commands[0];
    if (!cmd) {
      throw new Error("missing command");
    }

    expect(cmd.input).toEqual({
      FromEmailAddress: from,
      Destination: { ToAddresses: [to] },
      ConfigurationSetName: configurationSet,
      Content: {
        Simple: {
          Subject: { Data: `Your Community Hub support request ${reference}` },
          Body: { Text: { Data: expect.any(String) } },
        },
      },
    });

    const simple = cmd.input.Content?.Simple;
    if (!simple?.Subject?.Data || !simple.Body?.Text?.Data) {
      throw new Error("missing simple content");
    }
    expect(simple.Subject.Data).toBe(`Your Community Hub support request ${reference}`);
    expect(simple.Body.Text.Data).toBe(
      `We've received your support request. Your reference is ${reference}. ` +
        "You can see it any time under Help & Support in Community Hub. " +
        "Please don't reply to this email with personal details.",
    );
    expect(simple).not.toHaveProperty("Html");
    expect(Object.keys(simple)).toEqual(["Subject", "Body"]);
    expect(Object.keys(simple.Body)).toEqual(["Text"]);

    const serialized = JSON.stringify(cmd.input);
    for (const value of Object.values(scope)) {
      expect(serialized).not.toContain(value);
    }
    expect(JSON.stringify(infoCalls)).not.toContain(reference);
    expect(infoCalls).toEqual([{ operation: "send_email", outcome: "ok" }]);
  });

  it("the answered kind sends the reply notice: the reference in subject and body, and nothing else", async () => {
    const commands: SendEmailCommand[] = [];
    const client: SesClientLike = {
      send: vi.fn(async (command) => {
        commands.push(command);
        return { MessageId: "msg-support-answered" };
      }),
    };
    const mail = createSesSupportReceipt({
      client: () => client,
      from,
      configurationSet,
      info: () => undefined,
    });

    await mail.send({ to, reference, kind: "answered" });

    expect(commands).toHaveLength(1);
    const input = commands[0]?.input;
    expect(input).toEqual({
      FromEmailAddress: from,
      Destination: { ToAddresses: [to] },
      ConfigurationSetName: configurationSet,
      Content: {
        Simple: {
          Subject: {
            Data: `There's a reply to your Community Hub support request ${reference}`,
          },
          Body: {
            Text: {
              Data:
                `Community Hub support has replied to your request ${reference}. ` +
                "You can read it under Help & Support in Community Hub. " +
                "Please don't reply to this email with personal details.",
            },
          },
        },
      },
    });
  });

  it("a provider error becomes SupportReceiptMailUnavailable with no recipient, body or reference, and logs the error class only", async () => {
    const infoCalls: SesInfoFields[] = [];
    const consoleSpies = (["log", "info", "warn", "error"] as const).map((method) =>
      vi.spyOn(console, method).mockImplementation(() => undefined),
    );

    class MessageRejected extends Error {
      constructor() {
        super(`SES rejected ${to} for ${reference} with body ${sentinelMessage}`);
        this.name = "MessageRejected";
      }
    }
    const client: SesClientLike = {
      send: vi.fn(async () => {
        throw new MessageRejected();
      }),
    };

    const mail = createSesSupportReceipt({
      client: () => client,
      from,
      configurationSet,
      info: (fields) => infoCalls.push(fields),
    });

    try {
      const failure = await mail.send({ to, reference, kind: "received" }).then(
        () => undefined,
        (error: unknown) => error,
      );
      expect(failure).toBeInstanceOf(SupportReceiptMailUnavailable);
      const text = `${(failure as Error).message} ${(failure as Error).name}`;
      expect(text).not.toContain(to);
      expect(text).not.toContain(reference);
      expect(text).not.toContain(sentinelMessage);

      expect(infoCalls).toEqual([
        { operation: "send_email", outcome: "failed", errorClass: "MessageRejected" },
      ]);
      const logged = JSON.stringify(infoCalls);
      expect(logged).not.toContain(to);
      expect(logged).not.toContain(reference);
      expect(logged).not.toContain(sentinelMessage);
      for (const spy of consoleSpies) {
        expect(spy).not.toHaveBeenCalled();
      }
    } finally {
      for (const spy of consoleSpies) {
        spy.mockRestore();
      }
    }
  });

  it("a provider failure that is not an Error logs no error class", async () => {
    const infoCalls: SesInfoFields[] = [];
    const client: SesClientLike = {
      send: vi.fn(async () => {
        throw `plain ${to} ${reference}`;
      }),
    };
    const mail = createSesSupportReceipt({
      client: () => client,
      from,
      configurationSet,
      info: (fields) => infoCalls.push(fields),
    });

    await expect(mail.send({ to, reference, kind: "received" })).rejects.toBeInstanceOf(
      SupportReceiptMailUnavailable,
    );
    expect(infoCalls).toEqual([{ operation: "send_email", outcome: "failed" }]);
  });

  it("a client factory that throws is a failed send, not a crash", async () => {
    const infoCalls: SesInfoFields[] = [];
    const mail = createSesSupportReceipt({
      client: () => {
        throw new TypeError(`no client for ${to}`);
      },
      from,
      configurationSet,
      info: (fields) => infoCalls.push(fields),
    });

    await expect(mail.send({ to, reference, kind: "received" })).rejects.toBeInstanceOf(
      SupportReceiptMailUnavailable,
    );
    expect(infoCalls).toEqual([
      { operation: "send_email", outcome: "failed", errorClass: "TypeError" },
    ]);
  });

  it("a timeout aborts the signal and throws SupportReceiptMailUnavailable, logging the outcome only", async () => {
    vi.useFakeTimers();

    let capturedSignal: AbortSignal | undefined;
    const infoCalls: SesInfoFields[] = [];
    const client: SesClientLike = {
      send: vi.fn((_command, options) => {
        capturedSignal = options?.abortSignal;
        return new Promise(() => {});
      }),
    };

    const mail = createSesSupportReceipt({
      client: () => client,
      from,
      configurationSet,
      deadlineMs: 5000,
      info: (fields) => infoCalls.push(fields),
    });

    const settled = mail.send({ to, reference, kind: "received" }).then(
      () => undefined,
      (error: unknown) => error,
    );

    expect(capturedSignal).toBeDefined();
    expect(capturedSignal?.aborted).toBe(false);

    await vi.advanceTimersByTimeAsync(5000);

    const failure = await settled;
    expect(failure).toBeInstanceOf(SupportReceiptMailUnavailable);
    const text = (failure as Error).message;
    expect(text).not.toContain(to);
    expect(text).not.toContain(reference);
    expect(capturedSignal?.aborted).toBe(true);
    expect(infoCalls).toEqual([{ operation: "send_email", outcome: "timeout" }]);
  });

  it("the unavailable error carries a fixed code and no detail", () => {
    const error = new SupportReceiptMailUnavailable();
    expect(error.name).toBe("SupportReceiptMailUnavailable");
    expect(error.message).toBe("support_receipt_mail_unavailable");
  });
});
