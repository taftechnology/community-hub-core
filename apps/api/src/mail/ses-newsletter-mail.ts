import { SendEmailCommand } from "@aws-sdk/client-sesv2";
import type { NewsletterMail } from "@community-hub/communications";

import { createBulkSesClient, fromHeader, isAddress } from "./ses-bulk-mail.js";
import { errorClassOf, plainLine } from "./ses-form-notice.js";
import type { SesClientLike, SesInfoFields } from "./ses-otp-mail.js";

// One newsletter confirmation through SES. It isn't a list email, so it has no unsubscribe link or
// header: the configuration set only asks for TLS and drops bounced and complaining addresses. The
// address, name, subject, text and link are never logged.

export const NEWSLETTER_DEADLINE_MS = 10_000;

export function createSesNewsletterMail(options: {
  // Left out by the service, which gets the client that never retries.
  client?: () => SesClientLike;
  from: string;
  configurationSet: string;
  deadlineMs?: number;
  info: (fields: SesInfoFields) => void;
}): NewsletterMail {
  let own: ReturnType<typeof createBulkSesClient> | undefined;
  const client = options.client ?? (() => (own ??= createBulkSesClient()));

  return {
    async send({ to, fromName, replyTo, subject, text }) {
      const controller = new AbortController();
      let timer: ReturnType<typeof setTimeout> | undefined;
      let timedOut = false;
      try {
        const limit = new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            timedOut = true;
            controller.abort();
            reject(new Error("timeout"));
          }, options.deadlineMs ?? NEWSLETTER_DEADLINE_MS);
        });
        const sending = client().send(
          new SendEmailCommand({
            FromEmailAddress: fromHeader(fromName, options.from),
            Destination: { ToAddresses: [to] },
            ...(replyTo !== null && isAddress(replyTo) ? { ReplyToAddresses: [replyTo] } : {}),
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
        if (timedOut) {
          options.info({ operation: "send_email", outcome: "timeout" });
          return;
        }
        options.info({
          operation: "send_email",
          outcome: "failed",
          errorClass: errorClassOf(error) ?? "Error",
        });
      } finally {
        clearTimeout(timer);
      }
    },
  };
}
