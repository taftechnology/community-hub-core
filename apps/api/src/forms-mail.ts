import type { FormMailPort, FormRecipientPort, FormScope } from "@community-hub/forms";

import type { FormMailJob } from "./forms-public-routes.js";
import { limiterHash } from "./public-submit-kit.js";

export type FormsMailDeps = {
  /** `FORM_MAIL_ENABLED`. Read at each send, so a test (or an operator) can flip it. */
  readonly enabled: () => boolean;
  readonly recipients: FormRecipientPort;
  /** The user ids stored for a form. Ids only. */
  readonly readRecipientIds: (scope: FormScope, formId: string) => Promise<readonly string[]>;
  readonly notice: Pick<FormMailPort, "sendNotice">;
  readonly confirmation: Pick<FormMailPort, "sendConfirmation">;
  /** Counts one confirmation against this address key; false when over `forms.confirm`. */
  readonly confirmWithin: (scope: FormScope, keyHash: Uint8Array) => Promise<boolean>;
  readonly limiterKey: () => Uint8Array | undefined;
  readonly communityName: (communityId: string) => Promise<string | null>;
  readonly log: (message: string, fields: { errorClass: string }) => void;
};

function errorClassOf(error: unknown): string {
  if (typeof error === "object" && error !== null && "constructor" in error) {
    const name = (error as { constructor?: { name?: unknown } }).constructor?.name;
    if (typeof name === "string" && name.length > 0) {
      return name;
    }
  }
  return typeof error;
}

/** The fallback when a community has no display name set. */
export const COMMUNITY_NAME_FALLBACK = "our community";

/**
 * The mail after a submission: the staff notice (for an adult's and for a child's, in the same
 * words) and the confirmation (adults only, to the form's chosen field, 3 an hour per address).
 * Nothing here throws: a failure is logged by class and changes neither the submission nor the
 * other mail. No database connection is held while a message is sent.
 */
export function createFormsMail(deps: FormsMailDeps): (job: FormMailJob) => Promise<void> {
  const fail = (error: unknown): void => {
    try {
      deps.log("forms_mail_failed", { errorClass: errorClassOf(error) });
    } catch {
      // A failing logger must not break the mail work.
    }
  };

  async function notices(job: FormMailJob): Promise<void> {
    try {
      const ids = await deps.readRecipientIds(job.scope, job.formId);
      const addresses = await deps.recipients.eligibleRecipients(job.scope, ids);
      for (const to of addresses) {
        try {
          await deps.notice.sendNotice({
            to,
            formTitle: job.formTitle,
            communityId: job.scope.communityId,
          });
        } catch (error) {
          fail(error);
        }
      }
    } catch (error) {
      fail(error);
    }
  }

  async function confirmation(job: FormMailJob): Promise<void> {
    if (job.isChild || job.confirmationTo === null) {
      return;
    }
    try {
      const key = deps.limiterKey();
      if (key === undefined) {
        return;
      }
      const to = job.confirmationTo;
      const within = await deps.confirmWithin(
        job.scope,
        limiterHash(key, job.scope.communityId, to.toLowerCase()),
      );
      if (!within) {
        return;
      }
      const name = (await deps.communityName(job.scope.communityId)) ?? COMMUNITY_NAME_FALLBACK;
      await deps.confirmation.sendConfirmation({
        to,
        communityName: name,
        communityId: job.scope.communityId,
      });
    } catch (error) {
      fail(error);
    }
  }

  return async (job) => {
    if (!deps.enabled()) {
      return;
    }
    await notices(job);
    await confirmation(job);
  };
}
