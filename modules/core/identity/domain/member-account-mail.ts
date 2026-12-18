import { IdentityError } from "./error.js";

/**
 * The confirmation sent after a parishioner deletes their account (ADR 0040). It names the
 * community's Site Title. It goes to the address the account had before it was closed.
 */
export type MemberAccountMail = {
  sendDeleted(input: { to: string; siteTitle: string }): Promise<void>;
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
};
