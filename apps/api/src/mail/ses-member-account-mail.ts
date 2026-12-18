import { SendEmailCommand } from "@aws-sdk/client-sesv2";
import { MemberAccountMailUnavailable, type MemberAccountMail } from "@community-hub/identity";
import { DEFAULT_DEADLINE_MS, type SesClientLike, type SesInfoFields } from "./ses-otp-mail.js";

export { DEFAULT_DEADLINE_MS, type SesClientLike, type SesInfoFields };

const ERROR_CLASS = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;
export const MEMBER_DELETED_SUBJECT = "Your Parish Hub account has been deleted";

/** The wording the project owner confirmed on 2026-12-17. Plain text, no link. */
export function memberDeletedBody(siteTitle: string): string {
  return `Your Parish Hub account for ${siteTitle} has been deleted. Your contact record and the details held with it have been removed.\n\nDonation records are kept for 7 years for tax and audit purposes.\n\nIf you didn't ask for this, contact your parish office.`;
}

function errorClassOf(error: unknown): string | undefined {
  try {
    if (!(error instanceof Error)) {
      return undefined;
    }
    const name: unknown = error.name;
    return typeof name === "string" && ERROR_CLASS.test(name) ? name : "Error";
  } catch {
    return "Error";
  }
}

class TimeoutError extends Error {
  constructor() {
    super("timeout");
    this.name = "TimeoutError";
  }
}

export function createSesMemberAccountMail(options: {
  client: () => SesClientLike;
  from: string;
  configurationSet: string;
  deadlineMs?: number;
  info: (fields: SesInfoFields) => void;
}): MemberAccountMail {
  const deadlineMs = options.deadlineMs ?? DEFAULT_DEADLINE_MS;

  return {
    async sendDeleted({ to, siteTitle }): Promise<void> {
      const controller = new AbortController();
      let timer: ReturnType<typeof setTimeout> | undefined;

      try {
        const sesClient = options.client();
        const command = new SendEmailCommand({
          FromEmailAddress: options.from,
          Destination: { ToAddresses: [to] },
          ConfigurationSetName: options.configurationSet,
          Content: {
            Simple: {
              Subject: { Data: MEMBER_DELETED_SUBJECT },
              Body: { Text: { Data: memberDeletedBody(siteTitle) } },
            },
          },
        });

        const timeoutPromise = new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            controller.abort();
            reject(new TimeoutError());
          }, deadlineMs);
        });

        const sendPromise = sesClient.send(command, { abortSignal: controller.signal });
        sendPromise.catch(() => {});

        await Promise.race([sendPromise, timeoutPromise]);
        clearTimeout(timer);
        options.info({ operation: "send_email", outcome: "ok" });
      } catch (error) {
        clearTimeout(timer);
        if (error instanceof TimeoutError) {
          options.info({ operation: "send_email", outcome: "timeout" });
        } else {
          const errorClass = errorClassOf(error);
          const fields: SesInfoFields = { operation: "send_email", outcome: "failed" };
          if (errorClass !== undefined) {
            fields.errorClass = errorClass;
          }
          options.info(fields);
        }
        throw new MemberAccountMailUnavailable();
      }
    },
  };
}
