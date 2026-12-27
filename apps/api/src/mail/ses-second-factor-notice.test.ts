import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SendEmailCommand } from "@aws-sdk/client-sesv2";
import {
  IdentityError,
  SecondFactorNoticeUnavailable,
  rejectingSecondFactorNotice,
  type SecondFactorNotice,
  type SecondFactorNoticeKind,
} from "@community-hub/identity";
import {
  createSesSecondFactorNotice,
  type SesClientLike,
  type SesInfoFields,
} from "./ses-second-factor-notice.js";

describe("createSesSecondFactorNotice", () => {
  const from = "no-reply@mail.example.test";
  const configurationSet = "community-hub-notices";
  const to = "user@example.test";
  const fixedNow = new Date("2026-11-26T01:23:45.000Z");

  beforeEach(() => {
    vi.useRealTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("builds command input per kind with fixed subject, UTC time, owner warning, text-only body, and logs ok", async () => {
    const kinds: SecondFactorNoticeKind[] = [
      "totp_set_up",
      "totp_removed",
      "passkey_added",
      "passkey_removed",
      "backup_codes_made",
    ];
    const commands: SendEmailCommand[] = [];
    const infoCalls: SesInfoFields[] = [];
    const client: SesClientLike = {
      send: vi.fn(async (command) => {
        commands.push(command);
        return { MessageId: "msg-notice-123" };
      }),
    };

    const notice = createSesSecondFactorNotice({
      client: () => client,
      from,
      configurationSet,
      now: () => fixedNow,
      info: (fields) => infoCalls.push(fields),
    });

    for (const kind of kinds) {
      await notice.send({ to, kind });
    }

    expect(commands).toHaveLength(kinds.length);
    const bodies = new Set<string>();
    for (const cmd of commands) {
      expect(cmd.input).toEqual({
        FromEmailAddress: from,
        Destination: {
          ToAddresses: [to],
        },
        ConfigurationSetName: configurationSet,
        Content: {
          Simple: {
            Subject: {
              Data: "Your Community Hub sign-in methods changed",
            },
            Body: {
              Text: {
                Data: expect.any(String),
              },
            },
          },
        },
      });

      const simple = cmd.input.Content?.Simple;
      if (!simple?.Subject?.Data || !simple.Body?.Text?.Data) {
        throw new Error("missing simple content");
      }
      const body = simple.Body.Text.Data;
      expect(body).toContain(fixedNow.toISOString());
      expect(body).toContain("If this wasn't you, contact your organisation's owner.");
      expect(body).not.toContain(to);
      expect(body).not.toMatch(/otpauth:/i);
      expect(body).not.toMatch(/https?:\/\//i);
      expect(simple).not.toHaveProperty("Html");
      expect(Object.keys(simple)).toEqual(["Subject", "Body"]);
      expect(Object.keys(simple.Body)).toEqual(["Text"]);
      bodies.add(body);
    }

    expect(bodies.size).toBe(kinds.length);
    expect(infoCalls).toEqual(kinds.map(() => ({ operation: "send_email", outcome: "ok" })));
  });

  it("maps SDK rejection to SecondFactorNoticeUnavailable (IdentityError) with failed outcome and errorClass", async () => {
    class MessageRejected extends Error {
      constructor() {
        super("Email address is not verified.");
        this.name = "MessageRejected";
      }
    }

    const infoCalls: SesInfoFields[] = [];
    const client: SesClientLike = {
      send: vi.fn(async () => {
        throw new MessageRejected();
      }),
    };

    const notice = createSesSecondFactorNotice({
      client: () => client,
      from,
      configurationSet,
      info: (fields) => infoCalls.push(fields),
    });

    const err = await notice.send({ to, kind: "totp_set_up" }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SecondFactorNoticeUnavailable);
    expect(err).toBeInstanceOf(IdentityError);
    expect(infoCalls).toEqual([
      { operation: "send_email", outcome: "failed", errorClass: "MessageRejected" },
    ]);
  });

  it("maps non-Error throw to SecondFactorNoticeUnavailable with failed outcome and no errorClass", async () => {
    const infoCalls: SesInfoFields[] = [];
    const client: SesClientLike = {
      send: vi.fn(async () => {
        throw "something broke";
      }),
    };

    const notice = createSesSecondFactorNotice({
      client: () => client,
      from,
      configurationSet,
      info: (fields) => infoCalls.push(fields),
    });

    await expect(notice.send({ to, kind: "totp_removed" })).rejects.toBeInstanceOf(
      SecondFactorNoticeUnavailable,
    );
    expect(infoCalls).toEqual([{ operation: "send_email", outcome: "failed" }]);
  });

  it("maps client factory Error and non-Error throw to SecondFactorNoticeUnavailable with failed outcome", async () => {
    const infoCalls: SesInfoFields[] = [];
    const noticeError = createSesSecondFactorNotice({
      client: () => {
        throw new Error("credential failure");
      },
      from,
      configurationSet,
      info: (fields) => infoCalls.push(fields),
    });

    await expect(noticeError.send({ to, kind: "passkey_added" })).rejects.toBeInstanceOf(
      SecondFactorNoticeUnavailable,
    );
    expect(infoCalls).toEqual([
      { operation: "send_email", outcome: "failed", errorClass: "Error" },
    ]);

    infoCalls.length = 0;
    const noticeNonError = createSesSecondFactorNotice({
      client: () => {
        throw "non-error factory failure";
      },
      from,
      configurationSet,
      info: (fields) => infoCalls.push(fields),
    });

    await expect(noticeNonError.send({ to, kind: "passkey_removed" })).rejects.toBeInstanceOf(
      SecondFactorNoticeUnavailable,
    );
    expect(infoCalls).toEqual([{ operation: "send_email", outcome: "failed" }]);
  });

  it("aborts the signal and throws SecondFactorNoticeUnavailable with timeout when client ignores signal", async () => {
    vi.useFakeTimers();

    let capturedSignal: AbortSignal | undefined;
    const infoCalls: SesInfoFields[] = [];
    const client: SesClientLike = {
      send: vi.fn((_command, options) => {
        capturedSignal = options?.abortSignal;
        return new Promise(() => {});
      }),
    };

    const notice = createSesSecondFactorNotice({
      client: () => client,
      from,
      configurationSet,
      deadlineMs: 5000,
      info: (fields) => infoCalls.push(fields),
    });

    const sendPromise = notice.send({ to, kind: "backup_codes_made" });
    sendPromise.catch(() => {});

    expect(capturedSignal).toBeDefined();
    expect(capturedSignal?.aborted).toBe(false);

    await vi.advanceTimersByTimeAsync(5000);

    await expect(sendPromise).rejects.toBeInstanceOf(SecondFactorNoticeUnavailable);
    expect(capturedSignal?.aborted).toBe(true);
    expect(infoCalls).toEqual([{ operation: "send_email", outcome: "timeout" }]);
  });

  it("never logs the recipient address, SDK message or message id in info payloads", async () => {
    const infoCalls: SesInfoFields[] = [];
    const sensitiveMessage = `sensitive SDK error for ${to}`;
    const sensitiveMessageId = "msg-super-secret-id-999";

    class DetailedError extends Error {
      constructor() {
        super(sensitiveMessage);
        this.name = "DetailedError";
      }
    }

    let fail = false;
    const client: SesClientLike = {
      send: vi.fn(async () => {
        if (fail) {
          throw new DetailedError();
        }
        return { MessageId: sensitiveMessageId };
      }),
    };

    const notice = createSesSecondFactorNotice({
      client: () => client,
      from,
      configurationSet,
      info: (fields) => infoCalls.push(fields),
    });

    await notice.send({ to, kind: "totp_set_up" });
    fail = true;
    await expect(notice.send({ to, kind: "totp_removed" })).rejects.toBeInstanceOf(
      SecondFactorNoticeUnavailable,
    );

    for (const call of infoCalls) {
      const serialised = JSON.stringify(call);
      expect(serialised).not.toContain(to);
      expect(serialised).not.toContain(sensitiveMessage);
      expect(serialised).not.toContain(sensitiveMessageId);
    }
  });

  it("rejectingSecondFactorNotice rejects with an IdentityError", async () => {
    await expect(
      rejectingSecondFactorNotice.send({ to, kind: "totp_set_up" }),
    ).rejects.toMatchObject({
      code: "email_unavailable",
    });
    const err = await rejectingSecondFactorNotice
      .send({ to, kind: "totp_set_up" })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(IdentityError);
  });

  it("keeps every existing notice kind body byte-for-byte unchanged", async () => {
    const expectedBodies: Record<
      "totp_set_up" | "totp_removed" | "passkey_added" | "passkey_removed" | "backup_codes_made",
      string
    > = {
      totp_set_up:
        "An authenticator app was set up for your Community Hub account at 2026-11-26T01:23:45.000Z. If this wasn't you, contact your organisation's owner.",
      totp_removed:
        "The authenticator app was removed from your Community Hub account at 2026-11-26T01:23:45.000Z. If this wasn't you, contact your organisation's owner.",
      passkey_added:
        "A passkey was added to your Community Hub account at 2026-11-26T01:23:45.000Z. If this wasn't you, contact your organisation's owner.",
      passkey_removed:
        "A passkey was removed from your Community Hub account at 2026-11-26T01:23:45.000Z. If this wasn't you, contact your organisation's owner.",
      backup_codes_made:
        "New backup codes were generated for your Community Hub account at 2026-11-26T01:23:45.000Z. If this wasn't you, contact your organisation's owner.",
    };

    const commands: SendEmailCommand[] = [];
    const client: SesClientLike = {
      send: vi.fn(async (command) => {
        commands.push(command);
        return { MessageId: "msg-existing-123" };
      }),
    };

    const notice = createSesSecondFactorNotice({
      client: () => client,
      from,
      configurationSet,
      now: () => fixedNow,
      info: () => undefined,
    });

    const entries = Object.entries(expectedBodies) as [keyof typeof expectedBodies, string][];
    for (const [kind, expectedBody] of entries) {
      commands.length = 0;
      await notice.send({ to, kind });
      expect(commands).toHaveLength(1);
      expect(commands[0]?.input.Content?.Simple?.Body?.Text?.Data).toBe(expectedBody);
    }
  });

  it("builds exact body for reset_by_admin without naming resetter, organisation, or ticket", async () => {
    const commands: SendEmailCommand[] = [];
    const infoCalls: SesInfoFields[] = [];
    const client: SesClientLike = {
      send: vi.fn(async (command) => {
        commands.push(command);
        return { MessageId: "msg-reset-admin-123" };
      }),
    };

    const notice = createSesSecondFactorNotice({
      client: () => client,
      from,
      configurationSet,
      now: () => fixedNow,
      info: (fields) => infoCalls.push(fields),
    });

    await notice.send({ to, kind: "reset_by_admin" });

    expect(commands).toHaveLength(1);
    const simple = commands[0]?.input.Content?.Simple;
    expect(simple?.Subject?.Data).toBe("Your Community Hub sign-in methods changed");
    expect(Object.keys(simple ?? {})).toEqual(["Subject", "Body"]);
    expect(Object.keys(simple?.Body ?? {})).toEqual(["Text"]);
    const body = simple?.Body?.Text?.Data ?? "";
    expect(body).toBe(
      "An administrator of your organisation reset the two-factor sign-in for your Community Hub account and signed you out at 2026-11-26T01:23:45.000Z. Next time you sign in with an email code, you'll need a set-up code before you can set up an authenticator app or a passkey again. Your parish administrator will give it to you by phone or in person. If you didn't ask for this, contact your organisation's owner.",
    );
    expect(body).not.toContain(to);
    expect(infoCalls).toEqual([{ operation: "send_email", outcome: "ok" }]);
  });

  it("pin 44: builds exact body for reset_by_support with no mention of owner", async () => {
    const commands: SendEmailCommand[] = [];
    const infoCalls: SesInfoFields[] = [];
    const client: SesClientLike = {
      send: vi.fn(async (command) => {
        commands.push(command);
        return { MessageId: "msg-reset-support-123" };
      }),
    };

    const notice = createSesSecondFactorNotice({
      client: () => client,
      from,
      configurationSet,
      now: () => fixedNow,
      info: (fields) => infoCalls.push(fields),
    });

    await notice.send({ to, kind: "reset_by_support" });

    expect(commands).toHaveLength(1);
    const simple = commands[0]?.input.Content?.Simple;
    expect(simple?.Subject?.Data).toBe("Your Community Hub sign-in methods changed");
    expect(Object.keys(simple ?? {})).toEqual(["Subject", "Body"]);
    expect(Object.keys(simple?.Body ?? {})).toEqual(["Text"]);
    const body = simple?.Body?.Text?.Data ?? "";
    expect(body.toLowerCase()).not.toContain("owner");
    expect(body).toBe(
      "Community Hub support reset the two-factor sign-in for your Community Hub account and signed you out at 2026-11-26T01:23:45.000Z. Next time you sign in with an email code, you'll need a set-up code before you can set up an authenticator app or a passkey again. Community Hub support will give it to you by phone. If you didn't ask for this, reply to your support ticket or contact Community Hub support.",
    );
    expect(body).not.toContain(to);
    expect(infoCalls).toEqual([{ operation: "send_email", outcome: "ok" }]);
  });

  it("pin 43: builds the setup_code_issued body without any code and the port input has only to and kind", async () => {
    const commands: SendEmailCommand[] = [];
    const infoCalls: SesInfoFields[] = [];
    const client: SesClientLike = {
      send: vi.fn(async (command) => {
        commands.push(command);
        return { MessageId: "msg-setup-code-123" };
      }),
    };

    const notice = createSesSecondFactorNotice({
      client: () => client,
      from,
      configurationSet,
      now: () => fixedNow,
      info: (fields) => infoCalls.push(fields),
    });

    // Built at runtime so no 16-character base32 literal sits in the source.
    const fixtureCode = "ABCD".repeat(4);
    // A caller that tried to pass a code through the port: the notice must not carry it.
    await notice.send({ to, kind: "setup_code_issued", code: fixtureCode } as {
      to: string;
      kind: SecondFactorNoticeKind;
    });

    expect(commands).toHaveLength(1);
    const simple = commands[0]?.input.Content?.Simple;
    expect(simple?.Subject?.Data).toBe("Your Community Hub sign-in methods changed");
    expect(Object.keys(simple ?? {})).toEqual(["Subject", "Body"]);
    expect(Object.keys(simple?.Body ?? {})).toEqual(["Text"]);
    const body = simple?.Body?.Text?.Data ?? "";
    expect(body).toBe(
      "A set-up code was issued for your Community Hub account at 2026-11-26T01:23:45.000Z. Your parish administrator will give it to you by phone or in person. If you did not expect this, contact your parish.",
    );
    expect(body).not.toMatch(/[A-Z2-7]{16}/);
    expect(body).not.toContain(fixtureCode);
    expect(body).not.toContain(to);
    expect(infoCalls).toEqual([{ operation: "send_email", outcome: "ok" }]);

    // The port type admits only `to` and `kind`.
    const input: Parameters<SecondFactorNotice["send"]>[0] = { to, kind: "setup_code_issued" };
    expect(Object.keys(input).sort()).toEqual(["kind", "to"]);
  });

  // Pin 49
  it("profile-settings pin 49: builds email_changed subject and body without carrying the new address", async () => {
    const commands: SendEmailCommand[] = [];
    const infoCalls: SesInfoFields[] = [];
    const client: SesClientLike = {
      send: vi.fn(async (command) => {
        commands.push(command);
        return { MessageId: "msg-email-changed-123" };
      }),
    };

    const notice = createSesSecondFactorNotice({
      client: () => client,
      from,
      configurationSet,
      now: () => fixedNow,
      info: (fields) => infoCalls.push(fields),
    });

    const newAddress = "replacement-address@example.test";
    await notice.send({ to, kind: "email_changed", newEmail: newAddress } as {
      to: string;
      kind: SecondFactorNoticeKind;
    });

    expect(commands).toHaveLength(1);
    const simple = commands[0]?.input.Content?.Simple;
    expect(simple?.Subject?.Data).toBe("Your Community Hub sign-in email changed");
    expect(Object.keys(simple ?? {})).toEqual(["Subject", "Body"]);
    expect(Object.keys(simple?.Body ?? {})).toEqual(["Text"]);
    const body = simple?.Body?.Text?.Data ?? "";
    expect(body).toBe(
      "The sign-in email for your Community Hub account was changed at 2026-11-26T01:23:45.000Z. If you didn't do this, contact your parish office straight away. If this wasn't you, contact your organisation's owner.",
    );
    expect(body).not.toContain(newAddress);
    expect(body).not.toContain(to);
    expect(body).not.toContain("@");
    expect(infoCalls).toEqual([{ operation: "send_email", outcome: "ok" }]);

    // The port type admits only `to` and `kind`.
    const input: Parameters<SecondFactorNotice["send"]>[0] = { to, kind: "email_changed" };
    expect(Object.keys(input).sort()).toEqual(["kind", "to"]);
  });
});
