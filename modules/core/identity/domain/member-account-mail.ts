import { IdentityError } from "./error.js";

/**
 * The emails about a parishioner's account. `sendDeleted` is the confirmation after they delete it
 * (ADR 0040): it names the community's Site Title and goes to the address the account had before it
 * was closed. The two passkey notices (ADR 0045) name no child, parish or device.
 */
export type MemberAccountMail = {
  sendDeleted(input: { to: string; siteTitle: string }): Promise<void>;
  sendPasskeyAdded(input: { to: string }): Promise<void>;
  sendPasskeyReset(input: { to: string }): Promise<void>;
};

export class MemberAccountMailUnavailable extends IdentityError {
  constructor() {
    super("email_unavailable");
    this.name = "MemberAccountMailUnavailable";
  }
}

export const rejectingMemberAccountMail: MemberAccountMail = {
  sendDeleted() {
    return Promise.reject(new MemberAccountMailUnavailable());
  },
  sendPasskeyAdded() {
    return Promise.reject(new MemberAccountMailUnavailable());
  },
  sendPasskeyReset() {
    return Promise.reject(new MemberAccountMailUnavailable());
  },
};
