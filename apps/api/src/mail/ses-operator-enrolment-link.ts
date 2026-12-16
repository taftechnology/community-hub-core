import { SendEmailCommand } from "@aws-sdk/client-sesv2";
import {
  OperatorEnrolmentMailUnavailable,
  type OperatorEnrolmentMail,
} from "@community-hub/identity";

export const DEFAULT_DEADLINE_MS = 5000;

export type SesOperation = "send_email";
export type SesOutcome = "ok" | "failed" | "timeout";

export type SesInfoFields = {
  operation: SesOperation;
  outcome: SesOutcome;
};

export type SesClientLike = {
  send: (
    command: SendEmailCommand,
    options?: { abortSignal?: AbortSignal },
  ) => Promise<{ MessageId?: string } | unknown>;
};

class TimeoutError extends Error {
  constructor() {
    super("timeout");
    this.name = "TimeoutError";
  }
}

/**
 * The link to the console's enrolment page. The origin is the service's configured ops origin and is
 * never read from a request. The code sits in the URL fragment, after the `#`, so a browser does not
 * send it to a server and no log of one holds it. There is no `?` before the `#`.
 */
export function enrolmentLinkFor(opsOrigin: string, code: string): string {
  const origin = opsOrigin.replace(/\/+$/, "");
  return `${origin}/#/enrol?code=${encodeURIComponent(code)}`;
}

/**
 * Emails an operator the enrolment link. The SES client is the service's shared one, built for the
 * Sydney region like every other sender. Nothing is logged on failure: not the address, not the code.
 */
export function createSesOperatorEnrolmentLink(options: {
  client: () => SesClientLike;
  from: string;
  configurationSet: string;
  /** The configured ops origin, for example `https://ops.example.test`. */
  opsOrigin: string;
  deadlineMs?: number;
  info?: (fields: SesInfoFields) => void;
}): OperatorEnrolmentMail {
  const deadlineMs = options.deadlineMs ?? DEFAULT_DEADLINE_MS;

  return {
    async send({ to, code }): Promise<void> {
      const controller = new AbortController();
      let timer: ReturnType<typeof setTimeout> | undefined;

      try {
        const sesClient = options.client();
        const link = enrolmentLinkFor(options.opsOrigin, code);
        const command = new SendEmailCommand({
          FromEmailAddress: options.from,
          Destination: {
            ToAddresses: [to],
          },
          ConfigurationSetName: options.configurationSet,
          Content: {
            Simple: {
              Subject: {
                Data: "Finish setting up your Community Hub operator access",
              },
              Body: {
                Text: {
                  Data: `Use this link to finish setting up your operator access. It works for 24 hours, and the older link no longer works.\n\n${link}\n\nYou will be asked for an email code and to create a passkey. If you were not expecting this, you can ignore it.`,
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
        options.info?.({ operation: "send_email", outcome: "ok" });
      } catch (error) {
        clearTimeout(timer);
        controller.abort();
        options.info?.({
          operation: "send_email",
          outcome: error instanceof TimeoutError ? "timeout" : "failed",
        });
        throw new OperatorEnrolmentMailUnavailable();
      }
    },
  };
}
