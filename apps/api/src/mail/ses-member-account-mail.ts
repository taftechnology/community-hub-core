import { SendEmailCommand } from "@aws-sdk/client-sesv2";
import { MemberAccountMailUnavailable, type MemberAccountMail } from "@community-hub/identity";
import { DEFAULT_DEADLINE_MS, type SesClientLike, type SesInfoFields } from "./ses-otp-mail.js";

export { DEFAULT_DEADLINE_MS, type SesClientLike, type SesInfoFields };

const ERROR_CLASS = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;
export const MEMBER_DELETED_SUBJECT = "Your Parish Hub account has been deleted";

/**
 * The wording the project owner confirmed on 2026-12-17, plus the volunteer sentence of spec
 * 2026-12-27-volunteers, which everyone gets. The records sentence names membership payments too:
 * approved 2026-12-28, spec 2026-12-27-membership. Plain text, no link.
 */
export function memberDeletedBody(siteTitle: string): string {
  return `Your Parish Hub account for ${siteTitle} has been deleted. Your contact record and the details held with it have been removed.\n\nDonation and membership payment records are kept for 7 years for tax and audit purposes. If you volunteered, your parish may keep the record of your volunteer checks.\n\nIf you didn't ask for this, contact your parish office.`;
}

// The two passkey notices, word for word from the spec. No child, parish or device is named.
const PASSKEY_ADDED = {
  subject: "A passkey was added to your Parish Hub account",
  body: "A passkey was added to your Parish Hub account. It lets the person holding that phone see and remove your children's records in the app. If this was not you, contact your parish straight away and ask them to reset it.",
};
const PASSKEY_RESET = {
  subject: "Your Parish Hub passkey was reset",
  body: "Your parish reset the passkey on your Parish Hub account and signed you out of the app. Sign in again to set up a new one. If you did not ask for this, contact your parish.",
};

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

  async function send(to: string, subject: string, body: string): Promise<void> {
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
            Subject: { Data: subject },
            Body: { Text: { Data: body } },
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
  }

  return {
    sendDeleted: ({ to, siteTitle }) =>
      send(to, MEMBER_DELETED_SUBJECT, memberDeletedBody(siteTitle)),
    sendPasskeyAdded: ({ to }) => send(to, PASSKEY_ADDED.subject, PASSKEY_ADDED.body),
    sendPasskeyReset: ({ to }) => send(to, PASSKEY_RESET.subject, PASSKEY_RESET.body),
  };
}
