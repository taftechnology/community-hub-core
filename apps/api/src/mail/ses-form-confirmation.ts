import type { FormMailPort } from "@community-hub/forms";
import {
  DEFAULT_DEADLINE_MS,
  plainLine,
  sendPlain,
  type SesClientLike,
  type SesInfoFields,
} from "./ses-form-notice.js";

/** The confirmation to the submitter: fixed wording and the community's name. No answers. */
export function createSesFormConfirmation(options: {
  client: () => SesClientLike;
  from: string;
  configurationSet: string;
  deadlineMs?: number;
  info: (fields: SesInfoFields) => void;
}): Pick<FormMailPort, "sendConfirmation"> {
  return {
    async sendConfirmation({ to, communityName }) {
      const name = plainLine(communityName);
      await sendPlain({
        client: options.client,
        from: options.from,
        configurationSet: options.configurationSet,
        deadlineMs: options.deadlineMs ?? DEFAULT_DEADLINE_MS,
        info: options.info,
        to,
        subject: `Thank you for contacting ${name}`,
        text: `Thank you for contacting ${name}. We have received your message.`,
      });
    },
  };
}
