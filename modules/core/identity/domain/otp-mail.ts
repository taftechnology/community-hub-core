import { IdentityError } from "./error.js";

export type OtpMailPurpose = "sign_in" | "operator_enrolment" | "email_change" | "member_sign_in";

export type OtpMail = {
  /** `siteTitle` is the community's Site Title, carried only by a `member_sign_in` code. */
  send(input: {
    to: string;
    code: string;
    purpose: OtpMailPurpose;
    siteTitle?: string | undefined;
  }): Promise<void>;
};

export class OtpMailUnavailable extends IdentityError {
  constructor() {
    super("email_unavailable");
    this.name = "OtpMailUnavailable";
  }
}

export const rejectingOtpMail: OtpMail = {
  send() {
    return Promise.reject(new OtpMailUnavailable());
  },
};
