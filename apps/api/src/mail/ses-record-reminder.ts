import { DEFAULT_DEADLINE_MS, type SesClientLike, type SesInfoFields } from "./ses-otp-mail.js";
import { plainLine, sendPlain } from "./ses-form-notice.js";

export interface RecordReminderMail {
  /** Throws when the message was not accepted for sending. */
  send(input: {
    readonly to: string;
    readonly title: string;
    /** A calendar day, `YYYY-MM-DD`. */
    readonly dueDate: string;
    readonly autoRenewal: boolean;
  }): Promise<void>;
}

const DAY = new Intl.DateTimeFormat("en-AU", {
  day: "numeric",
  month: "long",
  year: "numeric",
  timeZone: "UTC",
});

/** The staff reminder: the record's title and due date and the admin address. No document, no link to one. */
export function createSesRecordReminder(options: {
  client: () => SesClientLike;
  from: string;
  configurationSet: string;
  /** The admin site's origin, as a sign-in link. */
  adminOrigin: string | undefined;
  deadlineMs?: number;
  info: (fields: SesInfoFields) => void;
}): RecordReminderMail {
  return {
    async send({ to, title, dueDate, autoRenewal }) {
      const line = plainLine(title);
      const lines = [
        `${line} is due on ${DAY.format(new Date(`${dueDate}T00:00:00Z`))}.`,
        autoRenewal ? "It renews by itself." : "It does not renew by itself.",
        "",
        "Sign in to Community Hub to see it.",
      ];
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
        subject: `Due soon: ${line}`,
        text: lines.join("\n"),
      });
    },
  };
}
