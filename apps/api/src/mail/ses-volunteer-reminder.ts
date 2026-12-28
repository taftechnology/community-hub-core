import { DEFAULT_DEADLINE_MS, type SesClientLike, type SesInfoFields } from "./ses-otp-mail.js";
import { sendPlain } from "./ses-form-notice.js";

export interface VolunteerReminderMail {
  /** Throws when the message was not accepted for sending. */
  send(input: { readonly to: string; readonly count: number }): Promise<void>;
}

/**
 * The staff email about volunteer checks: how many need attention and the admin address. It names no
 * volunteer, role or check number.
 */
export function createSesVolunteerReminder(options: {
  client: () => SesClientLike;
  from: string;
  configurationSet: string;
  /** The admin site's origin, as a sign-in link. */
  adminOrigin: string | undefined;
  deadlineMs?: number;
  info: (fields: SesInfoFields) => void;
}): VolunteerReminderMail {
  return {
    async send({ to, count }) {
      const one = count === 1;
      const lines = [
        `${count} volunteer ${one ? "check needs" : "checks need"} attention.`,
        "",
        `Sign in to Community Hub to see ${one ? "it" : "them"}.`,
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
        subject: "Volunteer checks need attention",
        text: lines.join("\n"),
      });
    },
  };
}
