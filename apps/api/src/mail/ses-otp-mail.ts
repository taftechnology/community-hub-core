import { SendEmailCommand } from "@aws-sdk/client-sesv2";
import { OtpMailUnavailable, type OtpMail, type OtpMailPurpose } from "@community-hub/identity";

export const DEFAULT_DEADLINE_MS = 5000;

export type SesOperation = "send_email";
export type SesOutcome = "ok" | "failed" | "timeout";

export type SesInfoFields = {
  operation: SesOperation;
  outcome: SesOutcome;
  /** Class name of the caught error. Set only when the outcome is `failed`. */
  errorClass?: string;
};

export type SesClientLike = {
  send: (
    command: SendEmailCommand,
    options?: { abortSignal?: AbortSignal },
  ) => Promise<{ MessageId?: string } | unknown>;
};

const ERROR_CLASS = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;

/**
 * The caught error's class name and nothing else. The message can hold sensitive data, so it
 * is never read. A thrown non-Error has no class.
 */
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

function otpContentFor(
  purpose: OtpMailPurpose,
  code: string,
  siteTitle?: string,
): { subject: string; body: string } {
  switch (purpose) {
    case "member_sign_in":
      // A parishioner's code (ADR 0039): plain text, the community's Site Title, no link.
      return {
        subject: "Your Parish Hub sign-in code",
        body: `Your Parish Hub sign-in code for ${siteTitle ?? "your parish"} is ${code}. It expires in 10 minutes.\n\nIf you didn't ask for this code, you can ignore this email.`,
      };
    case "email_change":
      return {
        subject: "Confirm your new Community Hub email",
        body: `Your code to confirm this address is ${code}. It expires in 10 minutes. If you didn't ask for this, ignore this email.`,
      };
    case "sign_in":
    case "operator_enrolment":
      return {
        subject: "Your sign-in code",
        body: `Your sign-in code is ${code}. It expires in 10 minutes. If you did not request this code, you can safely ignore this email.`,
      };
  }
}

export function createSesOtpMail(options: {
  client: () => SesClientLike;
  from: string;
  configurationSet: string;
  deadlineMs?: number;
  info: (fields: SesInfoFields) => void;
}): OtpMail {
  const deadlineMs = options.deadlineMs ?? DEFAULT_DEADLINE_MS;

  return {
    async send({ to, code, purpose, siteTitle }): Promise<void> {
      const controller = new AbortController();
      let timer: ReturnType<typeof setTimeout> | undefined;

      try {
        const sesClient = options.client();
        const content = otpContentFor(purpose, code, siteTitle);
        const command = new SendEmailCommand({
          FromEmailAddress: options.from,
          Destination: {
            ToAddresses: [to],
          },
          ConfigurationSetName: options.configurationSet,
          Content: {
            Simple: {
              Subject: {
                Data: content.subject,
              },
              Body: {
                Text: {
                  Data: content.body,
                },
              },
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
          const fields: SesInfoFields = {
            operation: "send_email",
            outcome: "failed",
          };
          if (errorClass !== undefined) {
            fields.errorClass = errorClass;
          }
          options.info(fields);
        }
        throw new OtpMailUnavailable();
      }
    },
  };
}
