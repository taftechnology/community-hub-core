import type { SendEmailCommand } from "@aws-sdk/client-sesv2";
import type { BulkMailMessage, BulkMailResult } from "@community-hub/communications";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  BULK_DEADLINE_MS,
  createBulkSesClient,
  createSesBulkMail,
  createSesStatementMail,
  type SesInfoFields,
} from "./ses-bulk-mail.js";

// The adapter alone. Nothing here reaches AWS: the client is a fake, or the SDK's own with a fake
// HTTP handler and made-up credentials.

const base = { from: "no-reply@mail.example.test", configurationSet: "community-hub-test" };
const unsubscribeUrl = "https://api.example.test/v1/public/unsubscribe?t=synthetic-token";

const message: BulkMailMessage = {
  to: "person@mail.example.test",
  fromName: "Synthetic Parish",
  replyTo: "office@parish.example.test",
  subject: "Synthetic subject",
  text: "Synthetic body",
  unsubscribeUrl,
};

afterEach(() => {
  vi.useRealTimers();
});

async function input(overrides: Partial<BulkMailMessage> = {}) {
  const commands: SendEmailCommand[] = [];
  const mail = createSesBulkMail({
    ...base,
    client: () => ({
      send: async (command) => {
        commands.push(command);
        return { MessageId: "synthetic" };
      },
    }),
    info: () => undefined,
  });
  expect(await mail.send({ ...message, ...overrides })).toBe("sent");
  expect(commands).toHaveLength(1);
  return commands[0]!.input;
}

// The display name a mail reader would show, from the encoded words before the address.
function displayName(from: string): string {
  const match = /^((?:=\?UTF-8\?B\?[A-Za-z0-9+/]+=*\?= )+)<no-reply@mail\.example\.test>$/.exec(
    from,
  );
  expect(match, from).not.toBeNull();
  const words = match![1]!.trim().split(" ");
  return words
    .map((word) => {
      expect(word.length).toBeLessThanOrEqual(75);
      // Each word is whole characters on its own.
      return new TextDecoder("utf-8", { fatal: true }).decode(
        Buffer.from(word.slice("=?UTF-8?B?".length, -2), "base64"),
      );
    })
    .join("");
}

describe("the email handed to SES", () => {
  it("is one recipient, plain UTF-8 text and the two unsubscribe headers", async () => {
    const sent = await input();
    expect(displayName(sent.FromEmailAddress!)).toBe("Synthetic Parish");
    expect({ ...sent, FromEmailAddress: undefined }).toStrictEqual({
      FromEmailAddress: undefined,
      Destination: { ToAddresses: ["person@mail.example.test"] },
      ReplyToAddresses: ["office@parish.example.test"],
      ConfigurationSetName: "community-hub-test",
      Content: {
        Simple: {
          Subject: { Data: "Synthetic subject", Charset: "UTF-8" },
          Body: { Text: { Data: "Synthetic body", Charset: "UTF-8" } },
          Headers: [
            { Name: "List-Unsubscribe", Value: `<${unsubscribeUrl}>` },
            { Name: "List-Unsubscribe-Post", Value: "List-Unsubscribe=One-Click" },
          ],
        },
      },
    });
  });

  for (const [what, name] of [
    ["a comma", "St Synthetic, North"],
    ["a quote and a backslash", 'The "Synthetic" \\ Parish'],
    ["angle brackets", "Parish <other@elsewhere.example.test>"],
    ["accents and other scripts", "Paroisse Saint-Étienne 教会 ✝️"],
    ["a very long name", `Saint ${"É".repeat(60)} ${"😀".repeat(40)}`],
  ] as const) {
    it(`keeps a display name with ${what} as a name and nothing else`, async () => {
      const sent = await input({ fromName: name });
      expect(displayName(sent.FromEmailAddress!)).toBe(name);
    });
  }

  it("takes line breaks out of the name and the subject", async () => {
    const sent = await input({
      fromName: "Parish\r\nBcc: other@elsewhere.example.test",
      subject: "Hello\r\nBcc: other@elsewhere.example.test",
    });
    expect(displayName(sent.FromEmailAddress!)).toBe("Parish Bcc: other@elsewhere.example.test");
    expect(sent.Content?.Simple?.Subject?.Data).toBe("Hello Bcc: other@elsewhere.example.test");
  });

  it("cuts a name far past what Community Info allows", async () => {
    const sent = await input({ fromName: "é".repeat(5000) });
    expect(displayName(sent.FromEmailAddress!)).toBe("é".repeat(120));
  });

  it("sends from the address alone when there is no name", async () => {
    const sent = await input({ fromName: "\r\n" });
    expect(sent.FromEmailAddress).toBe("no-reply@mail.example.test");
  });

  it("leaves out a reply-to that isn't one address", async () => {
    for (const replyTo of [
      null,
      "",
      "office",
      "office@parish",
      "a@b.example.test, c@d.example.test",
      "Office <office@parish.example.test>",
      "office@parish.example.test\r\nBcc: other@elsewhere.example.test",
      "büro@parish.example.test",
      `${"a".repeat(250)}@b.example.test`,
    ]) {
      const sent = await input({ replyTo });
      expect("ReplyToAddresses" in sent, JSON.stringify(replyTo)).toBe(false);
    }
  });
});

// What the installed SDK makes of an answer from SES, or of having no credentials.
function sdk(options: { status?: number; error?: string; credentials?: () => Promise<never> }) {
  const requests: unknown[] = [];
  const client = createBulkSesClient({
    credentials:
      options.credentials ?? (async () => ({ accessKeyId: "test", secretAccessKey: "test" })),
    requestHandler: {
      handle: async (request: unknown) => {
        requests.push(request);
        return {
          response: {
            statusCode: options.status ?? 200,
            headers: options.error === undefined ? {} : { "x-amzn-errortype": options.error },
            body: new TextEncoder().encode(JSON.stringify({ message: message.to })),
          },
        };
      },
    },
  });
  return { client, requests };
}

async function answered(client: ReturnType<typeof sdk>["client"]) {
  const info: SesInfoFields[] = [];
  const mail = createSesBulkMail({
    ...base,
    client: () => client,
    info: (fields) => info.push(fields),
  });
  return { result: await mail.send(message), info };
}

describe("what SES answers", () => {
  const cases: [string, number, BulkMailResult][] = [
    ["MessageRejected", 400, "refused"],
    ["BadRequestException", 400, "refused"],
    ["TooManyRequestsException", 429, "throttled"],
    ["LimitExceededException", 400, "throttled"],
    ["SendingPausedException", 400, "throttled"],
    ["AccountSuspendedException", 400, "throttled"],
    ["MailFromDomainNotVerifiedException", 400, "throttled"],
    ["NotFoundException", 404, "throttled"],
    ["AccessDeniedException", 403, "throttled"],
    ["AccessDenied", 403, "throttled"],
    ["ThrottlingException", 400, "throttled"],
    ["ExpiredTokenException", 403, "throttled"],
    ["UnrecognizedClientException", 403, "throttled"],
    ["InternalServiceErrorException", 500, "unsure"],
    ["ServiceUnavailableException", 503, "unsure"],
    ["ConcurrentModificationException", 500, "unsure"],
    ["SomethingNewException", 400, "unsure"],
  ];

  for (const [error, status, result] of cases) {
    it(`${error} is ${result}, logged by class only`, async () => {
      const { client, requests } = sdk({ status, error });
      const got = await answered(client);
      expect(got.result).toBe(result);
      expect(requests).toHaveLength(1);
      expect(got.info).toStrictEqual([
        { operation: "send_email", outcome: "failed", errorClass: error },
      ]);
    });
  }

  it("success is sent", async () => {
    const { client } = sdk({});
    expect(await answered(client)).toStrictEqual({
      result: "sent",
      info: [{ operation: "send_email", outcome: "ok" }],
    });
  });

  it("no credentials is throttled, and nothing is sent", async () => {
    const { client, requests } = sdk({
      credentials: async () => {
        throw Object.assign(new Error("synthetic"), { name: "CredentialsProviderError" });
      },
    });
    expect((await answered(client)).result).toBe("throttled");
    expect(requests).toEqual([]);
  });

  it("a network fault is unsure", async () => {
    const got = await answered({
      send: () => Promise.reject(Object.assign(new Error(message.to), { code: "ECONNRESET" })),
    } as never);
    expect(got).toStrictEqual({
      result: "unsure",
      info: [{ operation: "send_email", outcome: "failed", errorClass: "Error" }],
    });
  });

  it("is never retried by the SDK", async () => {
    const { client, requests } = sdk({ status: 500, error: "InternalServiceErrorException" });
    expect(await client.config.maxAttempts()).toBe(1);
    await answered(client);
    expect(requests).toHaveLength(1);
  });

  it("is cut off after 10 seconds, and is then unsure", async () => {
    vi.useFakeTimers();
    let signal: AbortSignal | undefined;
    const info: SesInfoFields[] = [];
    const mail = createSesBulkMail({
      ...base,
      client: () => ({
        send: (_command, options) => {
          signal = options?.abortSignal;
          return new Promise(() => undefined);
        },
      }),
      info: (fields) => info.push(fields),
    });
    let result: BulkMailResult | undefined;
    void mail.send(message).then((got) => {
      result = got;
    });
    await vi.advanceTimersByTimeAsync(9_999);
    expect(result).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    expect(BULK_DEADLINE_MS).toBe(10_000);
    expect(result).toBe("unsure");
    expect(signal?.aborted).toBe(true);
    expect(info).toStrictEqual([{ operation: "send_email", outcome: "timeout" }]);
  });
});

// A statement is not a list email: no name in the From, no unsubscribe headers. The same client,
// deadline and reading of SES's answers.
describe("a yearly statement", () => {
  const statement = { to: message.to, subject: "Synthetic\r\nsubject", text: "Synthetic body" };

  it("is one recipient and plain text, with no unsubscribe header", async () => {
    const commands: SendEmailCommand[] = [];
    const mail = createSesStatementMail({
      ...base,
      client: () => ({
        send: async (command) => {
          commands.push(command);
          return { MessageId: "synthetic" };
        },
      }),
      info: () => undefined,
    });
    expect(await mail.send(statement)).toBe("sent");
    expect(commands.map((command) => command.input)).toStrictEqual([
      {
        FromEmailAddress: base.from,
        Destination: { ToAddresses: [message.to] },
        ConfigurationSetName: base.configurationSet,
        Content: {
          Simple: {
            Subject: { Data: "Synthetic subject", Charset: "UTF-8" },
            Body: { Text: { Data: "Synthetic body", Charset: "UTF-8" } },
          },
        },
      },
    ]);
  });

  it.each([
    ["MessageRejected", 400, "refused"],
    ["TooManyRequestsException", 429, "throttled"],
    ["InternalServiceErrorException", 500, "unsure"],
  ] as const)("%s is %s, and is tried once", async (error, status, result) => {
    const { client, requests } = sdk({ status, error });
    const mail = createSesStatementMail({ ...base, client: () => client, info: () => undefined });
    expect(await mail.send(statement)).toBe(result);
    expect(requests).toHaveLength(1);
  });

  it("a timeout is unsure, not refused", async () => {
    vi.useFakeTimers();
    const mail = createSesStatementMail({
      ...base,
      client: () => ({ send: () => new Promise(() => undefined) }),
      info: () => undefined,
    });
    const result = mail.send(statement);
    await vi.advanceTimersByTimeAsync(BULK_DEADLINE_MS);
    expect(await result).toBe("unsure");
  });
});
