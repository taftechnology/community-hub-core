import { SendEmailCommand } from "@aws-sdk/client-sesv2";
import type { FormMailPort } from "@community-hub/forms";
import { DEFAULT_DEADLINE_MS, type SesClientLike, type SesInfoFields } from "./ses-otp-mail.js";

export { DEFAULT_DEADLINE_MS, type SesClientLike, type SesInfoFields };

const ERROR_CLASS = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;

/** What a failed send looks like to the caller: no address, no provider text. */
export class FormMailUnavailable extends Error {
  constructor() {
    super("form_mail_unavailable");
    this.name = "FormMailUnavailable";
  }
}

class TimeoutError extends Error {
  constructor() {
    super("timeout");
    this.name = "TimeoutError";
  }
}

// Only the class name of a provider error is ever logged; its message may hold the address.
export function errorClassOf(error: unknown): string | undefined {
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

/** Removes control characters (a title is staff-written, but a subject line takes no line breaks). */
export function plainLine(value: string): string {
  // eslint-disable-next-line no-control-regex
  return value.replace(/[\u0000-\u001f\u007f]+/g, " ").trim();
}

/**
 * Sends one plain-text message through SES with a deadline and an abort. Nothing about the address,
 * the subject or the body is logged. The caller supplies no reply-to: none is ever set.
 */
export async function sendPlain(options: {
  client: () => SesClientLike;
  from: string;
  configurationSet: string;
  deadlineMs: number;
  info: (fields: SesInfoFields) => void;
  to: string;
  subject: string;
  text: string;
}): Promise<void> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const sesClient = options.client();
    const command = new SendEmailCommand({
      FromEmailAddress: options.from,
      Destination: { ToAddresses: [options.to] },
      ConfigurationSetName: options.configurationSet,
      Content: {
        Simple: {
          Subject: { Data: options.subject },
          Body: { Text: { Data: options.text } },
        },
      },
    });
    const timeoutPromise = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        reject(new TimeoutError());
      }, options.deadlineMs);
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
    throw new FormMailUnavailable();
  }
}

/** The staff notice: fixed text, the form's title and the admin address. No answer, no reply-to. */
export function createSesFormNotice(options: {
  client: () => SesClientLike;
  from: string;
  configurationSet: string;
  /** The admin site's origin, as a sign-in link. */
  adminOrigin: string | undefined;
  deadlineMs?: number;
  info: (fields: SesInfoFields) => void;
}): Pick<FormMailPort, "sendNotice"> {
  return {
    async sendNotice({ to, formTitle }) {
      const title = plainLine(formTitle);
      const lines = [`A new enquiry arrived for ${title}. Sign in to Community Hub to read it.`];
      if (options.adminOrigin !== undefined) {
        lines.push("", options.adminOrigin);
      }
      await sendPlain({
        client: options.client,
        from: options.from,
        configurationSet: options.configurationSet,
        deadlineMs: options.deadlineMs ?? DEFAULT_DEADLINE_MS,
        info: options.info,
        to,
        subject: `New enquiry: ${title}`,
        text: lines.join("\n"),
      });
    },
  };
}
