import { SendEmailCommand, SESv2Client, type SESv2ClientConfig } from "@aws-sdk/client-sesv2";
import type { BulkMail, BulkMailMessage, BulkMailResult } from "@community-hub/communications";
import type { StatementMail } from "@community-hub/giving";

import { errorClassOf, plainLine } from "./ses-form-notice.js";
import type { SesClientLike, SesInfoFields } from "./ses-otp-mail.js";

export type { SesClientLike, SesInfoFields };

// One email to one person through SES where an unclear answer matters: a broadcast (ADR 0046) or a
// yearly statement. The address, name, subject, text and link are never logged.

// The whole call. The email in hand must fit the shutdown drain and the sender's 2-minute lease.
export const BULK_DEADLINE_MS = 10_000;

// A Site Title is at most 120 characters, as a community's own name is.
const NAME_MAX = 120;
// An encoded word is at most 75 characters: 45 bytes of name each.
const WORD_BYTES = 45;

// A client of its own that never retries: a retry after a time-out could email someone twice.
export function createBulkSesClient(config: SESv2ClientConfig = {}): SESv2Client {
  return new SESv2Client({ region: "ap-southeast-2", ...config, maxAttempts: 1 });
}

// SES did not take the email, and the fault is the account's or ours.
const NOT_TAKEN = new Set([
  "TooManyRequestsException",
  "LimitExceededException",
  "SendingPausedException",
  "AccountSuspendedException",
  "MailFromDomainNotVerifiedException",
  "NotFoundException",
  "AccessDeniedException",
  "AccessDenied",
  "CredentialsProviderError",
  "ThrottlingException",
  "ExpiredTokenException",
  "UnrecognizedClientException",
]);
// A fault of this one email.
const REFUSED = new Set(["MessageRejected", "BadRequestException"]);

// Printable ASCII, one "@", and nothing that would make it a list or a name with an address.
const PART = String.raw`[^\s@<>()\[\]\\,;:"]+`;
const ADDRESS = new RegExp(`^${PART}@${PART}\\.${PART}$`);

export function isAddress(value: string): boolean {
  return value.length <= 254 && /^[\x21-\x7e]+$/.test(value) && ADDRESS.test(value);
}

// The name as RFC 2047 encoded words, so that nothing in it can change the header.
export function fromHeader(name: string, address: string): string {
  const words: string[] = [];
  let word = "";
  for (const character of [...plainLine(name)].slice(0, NAME_MAX)) {
    if (Buffer.byteLength(word + character) > WORD_BYTES) {
      words.push(word);
      word = "";
    }
    word += character;
  }
  if (word !== "") {
    words.push(word);
  }
  if (words.length === 0) {
    return address;
  }
  const encoded = words.map((part) => `=?UTF-8?B?${Buffer.from(part).toString("base64")}?=`);
  return `${encoded.join(" ")} <${address}>`;
}

function command(
  from: string,
  configurationSet: string,
  message: BulkMailMessage,
): SendEmailCommand {
  const { to, fromName, replyTo, subject, text, unsubscribeUrl } = message;
  return new SendEmailCommand({
    FromEmailAddress: fromHeader(fromName, from),
    Destination: { ToAddresses: [to] },
    ...(replyTo !== null && isAddress(replyTo) ? { ReplyToAddresses: [replyTo] } : {}),
    ConfigurationSetName: configurationSet,
    Content: {
      Simple: {
        Subject: { Data: plainLine(subject), Charset: "UTF-8" },
        Body: { Text: { Data: text, Charset: "UTF-8" } },
        Headers: [
          { Name: "List-Unsubscribe", Value: `<${unsubscribeUrl}>` },
          { Name: "List-Unsubscribe-Post", Value: "List-Unsubscribe=One-Click" },
        ],
      },
    },
  });
}

interface SesMailOptions {
  // Left out by the service, which gets the client that never retries.
  client?: () => SesClientLike;
  from: string;
  configurationSet: string;
  info: (fields: SesInfoFields) => void;
}

/** One try, cut off at the deadline, and what SES's answer says of whether it took the email. */
function singleTry(options: SesMailOptions): (email: SendEmailCommand) => Promise<BulkMailResult> {
  let own: SESv2Client | undefined;
  const client = options.client ?? (() => (own ??= createBulkSesClient()));

  return async (email) => {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let timedOut = false;
    try {
      const limit = new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          timedOut = true;
          controller.abort();
          reject(new Error("timeout"));
        }, BULK_DEADLINE_MS);
      });
      const sending = client().send(email, { abortSignal: controller.signal });
      sending.catch(() => {});
      await Promise.race([sending, limit]);
      options.info({ operation: "send_email", outcome: "ok" });
      return "sent";
    } catch (error) {
      // Cut off by our own limit: SES may have taken it.
      if (timedOut) {
        options.info({ operation: "send_email", outcome: "timeout" });
        return "unsure";
      }
      const errorClass = errorClassOf(error) ?? "Error";
      options.info({ operation: "send_email", outcome: "failed", errorClass });
      if (REFUSED.has(errorClass)) {
        return "refused";
      }
      return NOT_TAKEN.has(errorClass) ? "throttled" : "unsure";
    } finally {
      clearTimeout(timer);
    }
  };
}

export function createSesBulkMail(options: SesMailOptions): BulkMail {
  const attempt = singleTry(options);
  return {
    send: async (message) => attempt(command(options.from, options.configurationSet, message)),
  };
}

/** A yearly statement: plain, from the service's address, and not a list email. */
export function createSesStatementMail(options: SesMailOptions): StatementMail {
  const attempt = singleTry(options);
  return {
    send: async ({ to, subject, text }) =>
      attempt(
        new SendEmailCommand({
          FromEmailAddress: options.from,
          Destination: { ToAddresses: [to] },
          ConfigurationSetName: options.configurationSet,
          Content: {
            Simple: {
              Subject: { Data: plainLine(subject), Charset: "UTF-8" },
              Body: { Text: { Data: text, Charset: "UTF-8" } },
            },
          },
        }),
      ),
  };
}
