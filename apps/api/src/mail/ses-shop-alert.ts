import { sendPlain } from "./ses-form-notice.js";
import { DEFAULT_DEADLINE_MS, type SesClientLike, type SesInfoFields } from "./ses-otp-mail.js";

export interface ShopAlertMail {
  /** Throws when the message was not accepted for sending. */
  send(input: {
    readonly to: string;
    readonly subject: string;
    readonly text: string;
  }): Promise<void>;
}

/**
 * The staff email about a new shop order, from the platform's own address. Its words are composed
 * by the shop and name no buyer, product or amount.
 */
export function createSesShopAlert(options: {
  client: () => SesClientLike;
  from: string;
  configurationSet: string;
  deadlineMs?: number;
  info: (fields: SesInfoFields) => void;
}): ShopAlertMail {
  return {
    async send({ to, subject, text }) {
      await sendPlain({
        client: options.client,
        from: options.from,
        configurationSet: options.configurationSet,
        deadlineMs: options.deadlineMs ?? DEFAULT_DEADLINE_MS,
        info: options.info,
        to,
        subject,
        text,
      });
    },
  };
}
