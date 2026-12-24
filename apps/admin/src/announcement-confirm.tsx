import { ConfirmDialog } from "@community-hub/ui";
import type {
  AnnouncementsAudienceCountBody,
  AnnouncementsAudienceCountResponse,
} from "@community-hub/contracts/announcements";
import { type ReactNode, useEffect, useRef, useState } from "react";

import { post } from "./api";
import { people } from "./broadcasts-api";

// Asking before an item's email is queued or moved (spec 2026-12-23-announcement-email). The count
// is read again each time. When it can't be read, nothing is sent.

export const COUNT_FAILED =
  "We couldn't count who would be emailed, so nothing was saved. Try again.";
export const SENDING_OFF = "Sending is switched off at the moment, so nothing will be emailed.";

/** How many would be emailed, or the service's error code (null when there is none). */
export async function countAnnouncement(
  body: AnnouncementsAudienceCountBody,
): Promise<AnnouncementsAudienceCountResponse | { readonly error: string | null }> {
  const response = await post("/v1/announcements/audience-count", body);
  if (response === "unavailable") {
    return { error: null };
  }
  const value = (await response.json().catch(() => null)) as Record<string, unknown> | null;
  if (response.status !== 200) {
    return { error: typeof value?.error === "string" ? value.error : null };
  }
  return typeof value?.recipients === "number" &&
    typeof value.unsubscribed === "number" &&
    typeof value.sendingEnabled === "boolean"
    ? (value as unknown as AnnouncementsAudienceCountResponse)
    : { error: null };
}

export const NO_ONE = "No one in this audience can be emailed.";

export function leftOut(unsubscribed: number): string {
  if (unsubscribed === 0) {
    return "";
  }
  return unsubscribed === 1
    ? " 1 person is left out because they unsubscribed."
    : ` ${people(unsubscribed)} are left out because they unsubscribed.`;
}

/** The words for a refused save that is about the email, or null for any other error. */
export function announcementRefusal(error: string | null): string | null {
  switch (error) {
    case "announcement_needs_staff":
      return "This item is set to be emailed. A staff member of your community has to publish it.";
    case "audience_unknown":
      return "Someone you chose is no longer available. Choose again who to email.";
    case "email_confirm_required":
      return "Who would be emailed has changed. Reload the page and try again.";
    default:
      return null;
  }
}

type Result = { readonly kind: string; readonly status?: number; readonly error?: string | null };

export type AskedSend<T> =
  | { readonly kind: "sent"; readonly outcome: T }
  | { readonly kind: "cancelled" }
  | { readonly kind: "uncounted"; readonly message: string };

/** A save that was never sent: cancelled (no message) or not counted. */
export interface Held {
  readonly kind: "held";
  readonly message: string | null;
}

/** For a screen whose actions answer with the service's outcome: what was sent, or why not. */
export function held<T>(sent: AskedSend<T>): T | Held {
  return sent.kind === "sent"
    ? sent.outcome
    : { kind: "held", message: sent.kind === "uncounted" ? sent.message : null };
}

export interface SendAsking<T> {
  /** Whether this save puts an email in the queue or moves one, as far as the page knows. */
  readonly ask: boolean;
  readonly count: AnnouncementsAudienceCountBody | null;
  readonly send: (confirmed: boolean) => Promise<T>;
}

interface Asked {
  readonly answer: AnnouncementsAudienceCountResponse;
  readonly resolve: (yes: boolean) => void;
}

export function useEmailConfirm(): {
  sendAsking: <T extends Result>(options: SendAsking<T>) => Promise<AskedSend<T>>;
  dialog: ReactNode;
} {
  const [asked, setAsked] = useState<Asked | null>(null);
  const waiting = useRef<((yes: boolean) => void) | null>(null);
  const mounted = useRef(true);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      waiting.current?.(false);
    };
  }, []);

  function answer(yes: boolean) {
    const resolve = waiting.current;
    waiting.current = null;
    setAsked(null);
    resolve?.(yes);
  }

  async function confirm(
    body: AnnouncementsAudienceCountBody,
  ): Promise<"yes" | "no" | { readonly message: string }> {
    const counted = await countAnnouncement(body);
    if (!mounted.current) {
      return "no";
    }
    if ("error" in counted) {
      return { message: announcementRefusal(counted.error) ?? COUNT_FAILED };
    }
    const yes = await new Promise<boolean>((resolve) => {
      waiting.current = resolve;
      setAsked({ answer: counted, resolve });
    });
    return yes ? "yes" : "no";
  }

  async function sendAsking<T extends Result>({
    ask,
    count,
    send,
  }: SendAsking<T>): Promise<AskedSend<T>> {
    let confirmed = false;
    if (ask && count !== null) {
      const said = await confirm(count);
      if (said === "no") {
        return { kind: "cancelled" };
      }
      if (said !== "yes") {
        return { kind: "uncounted", message: said.message };
      }
      confirmed = true;
    }
    const outcome = await send(confirmed);
    // The page was out of date: the service says this save emails people, so ask now.
    if (
      !confirmed &&
      count !== null &&
      outcome.kind === "failed" &&
      outcome.status === 409 &&
      outcome.error === "email_confirm_required"
    ) {
      return sendAsking({ ask: true, count, send });
    }
    return { kind: "sent", outcome };
  }

  const sendingOff = asked?.answer.sendingEnabled === false;
  // Nobody gets an email, whether no one can or sending is off.
  const none = sendingOff || asked?.answer.recipients === 0;
  const dialog =
    asked === null ? null : (
      <ConfirmDialog
        open
        onOpenChange={(open) => {
          if (!open) {
            answer(false);
          }
        }}
        title={
          sendingOff
            ? "Nothing will be emailed"
            : none
              ? "Nobody will be emailed"
              : `Email ${people(asked.answer.recipients)}?`
        }
        description={
          sendingOff
            ? SENDING_OFF
            : none
              ? `${NO_ONE}${leftOut(asked.answer.unsubscribed)}`
              : `They are emailed once, when this is first published.${leftOut(asked.answer.unsubscribed)}`
        }
        confirmLabel={none ? "Publish anyway" : `Email ${people(asked.answer.recipients)}`}
        cancelLabel="Cancel"
        onConfirm={() => {
          answer(true);
        }}
      />
    );

  return { sendAsking, dialog };
}
