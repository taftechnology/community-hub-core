import { IdentityError } from "./error.js";

/**
 * Sends an operator the link to the console's enrolment page. The code goes to the adapter, which
 * builds the link from the service's configured ops origin and puts the code in the URL fragment.
 */
export type OperatorEnrolmentMail = {
  send(input: { to: string; code: string }): Promise<void>;
};

export class OperatorEnrolmentMailUnavailable extends IdentityError {
  constructor() {
    super("email_unavailable");
    this.name = "OperatorEnrolmentMailUnavailable";
  }
}

export const rejectingOperatorEnrolmentMail: OperatorEnrolmentMail = {
  send() {
    return Promise.reject(new OperatorEnrolmentMailUnavailable());
  },
};
