import { useRef, useState } from "react";
import { Button } from "@community-hub/ui";

import { useBillingWriter, BillingDialog, restoreFocus } from "./billing-write.js";
import type { OpsDeps } from "./deps.js";
import {
  GIVING_EMAILS_CONFIRM_LABEL,
  GIVING_EMAILS_DESCRIPTION,
  GIVING_EMAILS_DIALOG_DESCRIPTION,
  GIVING_EMAILS_DIALOG_TITLE,
  GIVING_EMAILS_DONE_MESSAGE,
  GIVING_EMAILS_HEADING,
} from "./messages.js";
import type { useNotice } from "./notice.js";
import type { SessionClient } from "./session.js";

const CONFIRM_PATH = "/v1/ops/giving/stripe-emails-off/confirm";
const OPTIONS_PATH = "/v1/ops/giving/stripe-emails-off/options";

export type GivingStripeEmailsProps = {
  communityId: string;
  sessionClient: SessionClient;
  deps: OpsDeps;
  say: ReturnType<typeof useNotice>["say"];
  endSession: () => void;
};

// The step on a community's page: an operator confirms, with a ticket and a fresh passkey, that
// Stripe's own emails to this community's donors are off. Shown only to an operator who may.
export function GivingStripeEmails({
  communityId,
  sessionClient,
  deps,
  say,
  endSession,
}: GivingStripeEmailsProps) {
  const { pending, write } = useBillingWriter(sessionClient, deps);
  const [open, setOpen] = useState(false);
  const trigger = useRef<Element | null>(null);

  const confirm = async (ticketReference: string) => {
    const result = await write(CONFIRM_PATH, { communityId, ticketReference }, OPTIONS_PATH);
    if (result === undefined) {
      return;
    }
    setOpen(false);
    if (result.kind === "ended") {
      endSession();
    } else if (result.kind === "error") {
      say(result.message, "error");
    } else {
      say(GIVING_EMAILS_DONE_MESSAGE, "success");
    }
  };

  return (
    <div className="flex flex-col gap-2">
      <h4 className="m-0 text-sm font-semibold text-foreground">{GIVING_EMAILS_HEADING}</h4>
      <p className="m-0 max-w-3xl text-sm text-muted-foreground">{GIVING_EMAILS_DESCRIPTION}</p>
      <div>
        <Button
          type="button"
          variant="outline"
          onClick={(event) => {
            trigger.current = event.currentTarget;
            setOpen(true);
          }}
        >
          {GIVING_EMAILS_CONFIRM_LABEL}
        </Button>
      </div>
      {open && (
        <BillingDialog
          title={GIVING_EMAILS_DIALOG_TITLE}
          description={GIVING_EMAILS_DIALOG_DESCRIPTION}
          pending={pending}
          onConfirm={(ticket) => void confirm(ticket)}
          onCancel={() => {
            setOpen(false);
            restoreFocus(trigger.current);
          }}
        />
      )}
    </div>
  );
}
