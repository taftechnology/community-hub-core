import { SendEmailCommand } from "@aws-sdk/client-sesv2";
import { SupportReceiptMailUnavailable, type SupportReceiptMail } from "@community-hub/support";
import { DEFAULT_DEADLINE_MS, type SesClientLike, type SesInfoFields } from "./ses-otp-mail.js";

export { DEFAULT_DEADLINE_MS, type SesClientLike, type SesInfoFields };

const ERROR_CLASS = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;

class TimeoutError extends Error {
  constructor() {
    super("timeout");
    this.name = "TimeoutError";
  }
}

// Only the class name of a provider error is ever logged; its message may hold the address.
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

export function createSesSupportReceipt(options: {
  client: () => SesClientLike;
  from: string;
  configurationSet: string;
  deadlineMs?: number;
  info: (fields: SesInfoFields) => void;
}): SupportReceiptMail {
  const deadlineMs = options.deadlineMs ?? DEFAULT_DEADLINE_MS;

  return {
    async send({ to, reference, kind }): Promise<void> {
      const controller = new AbortController();
      let timer: ReturnType<typeof setTimeout> | undefined;

      try {
        const sesClient = options.client();
        const command = new SendEmailCommand({
          FromEmailAddress: options.from,
          Destination: {
            ToAddresses: [to],
          },
          ConfigurationSetName: options.configurationSet,
          Content: {
            Simple: {
              Subject: {
                Data:
                  kind === "answered"
                    ? `There's a reply to your Community Hub support request ${reference}`
                    : `Your Community Hub support request ${reference}`,
              },
              Body: {
                Text: {
                  Data:
                    kind === "answered"
                      ? `Community Hub support has replied to your request ${reference}. You can read it under Help & Support in Community Hub. Please don't reply to this email with personal details.`
                      : `We've received your support request. Your reference is ${reference}. You can see it any time under Help & Support in Community Hub. Please don't reply to this email with personal details.`,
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
        controller.abort();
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
        throw new SupportReceiptMailUnavailable();
      }
    },
  };
}
