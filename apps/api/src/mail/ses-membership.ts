import { SendEmailCommand, type SESv2Client } from "@aws-sdk/client-sesv2";

import { BULK_DEADLINE_MS, createBulkSesClient, fromHeader, isAddress } from "./ses-bulk-mail.js";
import { errorClassOf, plainLine } from "./ses-form-notice.js";
import type { SesClientLike, SesInfoFields } from "./ses-otp-mail.js";

// One email to one member about their own membership (spec 2026-12-27-membership). It goes from
// the community's name with replies to its general email, and has no unsubscribe link: it is not
// a news list. The address, name, subject and text are never logged or kept.

export interface MembershipMessage {
  readonly to: string;
  /** The sender's display name. */
  readonly fromName: string;
  readonly replyTo: string | null;
  readonly subject: string;
  readonly text: string;
}

export interface MembershipMail {
  /** Throws when the message was not accepted for sending. */
  send(message: MembershipMessage): Promise<void>;
}

/** What a failed send looks like to the caller: no address, no provider text. */
export class MembershipMailUnavailable extends Error {
  constructor() {
    super("membership_mail_unavailable");
    this.name = "MembershipMailUnavailable";
  }
}

/** True when a reply to an email from this community reaches it. */
export function canReplyTo(replyTo: string | null): boolean {
  return replyTo !== null && isAddress(replyTo);
}

export function createSesMembershipMail(options: {
  // Left out by the service, which gets the client that never retries.
  client?: () => SesClientLike;
  from: string;
  configurationSet: string;
  info: (fields: SesInfoFields) => void;
}): MembershipMail {
  let own: SESv2Client | undefined;
  const client = options.client ?? (() => (own ??= createBulkSesClient()));

  return {
    async send({ to, fromName, replyTo, subject, text }) {
      const controller = new AbortController();
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const limit = new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            controller.abort();
            reject(new Error("timeout"));
          }, BULK_DEADLINE_MS);
        });
        const sending = client().send(
          new SendEmailCommand({
            FromEmailAddress: fromHeader(fromName, options.from),
            Destination: { ToAddresses: [to] },
            ...(canReplyTo(replyTo) ? { ReplyToAddresses: [replyTo!] } : {}),
            ConfigurationSetName: options.configurationSet,
            Content: {
              Simple: {
                Subject: { Data: plainLine(subject), Charset: "UTF-8" },
                Body: { Text: { Data: text, Charset: "UTF-8" } },
              },
            },
          }),
          { abortSignal: controller.signal },
        );
        sending.catch(() => {});
        await Promise.race([sending, limit]);
        options.info({ operation: "send_email", outcome: "ok" });
      } catch (error) {
        options.info({
          operation: "send_email",
          outcome: "failed",
          errorClass: errorClassOf(error) ?? "Error",
        });
        throw new MembershipMailUnavailable();
      } finally {
        clearTimeout(timer);
      }
    },
  };
}
