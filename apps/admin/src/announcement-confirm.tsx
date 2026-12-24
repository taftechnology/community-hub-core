import { Button, ConfirmDialog, Dialog } from "@community-hub/ui";
import type {
  AnnouncementsAudienceCountBody,
  AnnouncementsAudienceCountResponse,
  AnnouncementsPushCountResponse,
} from "@community-hub/contracts/announcements";
import { type ReactNode, useEffect, useRef, useState } from "react";

import { post } from "./api";
import { people } from "./broadcasts-api";

// Asking before an item's email or notification is queued or moved (specs
// 2026-12-23-announcement-email and 2026-12-24-push-and-inbox). The counts are read again each
// time. When one can't be read, nothing is sent.

export const COUNT_FAILED =
  "We couldn't count who would be emailed, so nothing was saved. Try again.";
export const PUSH_COUNT_FAILED =
  "We couldn't count who would be notified, so nothing was saved. Try again.";
export const SENDING_OFF = "Sending is switched off at the moment, so nothing will be emailed.";
/** Said beside the notification switch and again in the question. */
export const TITLE_REMINDER =
  "The title shows on phones, even when they're locked. Don't name a child in it.";

export function phones(count: number): string {
  return count === 1 ? "1 phone" : `${count.toLocaleString("en-AU")} phones`;
}

/** The confirmations a save carries. Neither stands for the other. */
export interface Confirmations {
  readonly emailConfirmed?: boolean;
  readonly pushConfirmed?: boolean;
}

type CountError = { readonly error: string | null };

async function readCount(
  body: AnnouncementsAudienceCountBody,
): Promise<Record<string, unknown> | CountError> {
  const response = await post("/v1/announcements/audience-count", body);
  if (response === "unavailable") {
    return { error: null };
  }
  const value = (await response.json().catch(() => null)) as Record<string, unknown> | null;
  if (response.status !== 200) {
    return { error: typeof value?.error === "string" ? value.error : null };
  }
  return value ?? { error: null };
}

/** How many would be emailed, or the service's error code (null when there is none). */
export async function countAnnouncement(
  body: AnnouncementsAudienceCountBody,
): Promise<AnnouncementsAudienceCountResponse | CountError> {
  const value = await readCount(body);
  if ("error" in value) {
    return value as CountError;
  }
  return typeof value.recipients === "number" &&
    typeof value.unsubscribed === "number" &&
    typeof value.sendingEnabled === "boolean"
    ? (value as unknown as AnnouncementsAudienceCountResponse)
    : { error: null };
}

/** How many phones would be notified. A chosen audience is refused: it has no count. */
export async function countPhones(
  body: AnnouncementsAudienceCountBody,
): Promise<AnnouncementsPushCountResponse | CountError> {
  const value = await readCount(body);
  if ("error" in value) {
    return value as CountError;
  }
  return typeof value.phones === "number" && typeof value.sendingEnabled === "boolean"
    ? (value as unknown as AnnouncementsPushCountResponse)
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

/** The words for a refused save that is about the email or notification, or null for any other. */
export function announcementRefusal(error: string | null): string | null {
  switch (error) {
    case "announcement_needs_staff":
      return "This item is set to send an email or a notification. A staff member of your community has to publish it.";
    case "audience_unknown":
      return "Someone you chose is no longer available. Choose again who should get it.";
    case "email_confirm_required":
      return "Who would be emailed has changed. Reload the page and try again.";
    case "push_confirm_required":
      return "Who would be notified has changed. Reload the page and try again.";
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

export interface EmailAsk {
  /** Whether this save puts an email in the queue or moves one, as far as the page knows. */
  readonly ask: boolean;
  /** Whether the item's email is on, so an out-of-date page could be asked about it too. */
  readonly possible: boolean;
  readonly count: AnnouncementsAudienceCountBody | null;
}

export interface PushAsk {
  readonly ask: boolean;
  readonly possible: boolean;
  /**
   * What to count: the item or Everyone, "chosen" for people or groups (never counted), or null
   * when no phone can be reached.
   */
  readonly count: AnnouncementsAudienceCountBody | "chosen" | null;
}

export interface SendAsking<T> {
  /** The item's title, shown in the question because a notification carries it. */
  readonly title: string;
  readonly email: EmailAsk;
  readonly push: PushAsk;
  readonly send: (confirmed: Confirmations) => Promise<T>;
}

type Channel = "email" | "push";
type PushReach = number | "chosen";

interface Question {
  /** Null when no email is part of the question. */
  readonly email: AnnouncementsAudienceCountResponse | null;
  /** Null when no notification would be sent: then this is the email's own question. */
  readonly push: PushReach | null;
  readonly title: string;
}

/** How many phones would be reached: null for none, or a message when it can't be told. */
async function pushReach(
  count: PushAsk["count"],
): Promise<PushReach | null | { readonly message: string }> {
  if (count === null || count === "chosen") {
    return count;
  }
  const counted = await countPhones(count);
  if (!("error" in counted)) {
    return counted.sendingEnabled && counted.phones > 0 ? counted.phones : null;
  }
  if (counted.error !== "audience_not_counted") {
    return { message: PUSH_COUNT_FAILED };
  }
  // The item's people were chosen. Whether anything can be sent is read from Everyone's count.
  const service = await countPhones({
    communitySlug: count.communitySlug,
    channel: "push",
    audience: "everyone",
  });
  if ("error" in service) {
    return { message: PUSH_COUNT_FAILED };
  }
  return service.sendingEnabled ? "chosen" : null;
}

export function useSendConfirm(): {
  sendAsking: <T extends Result>(options: SendAsking<T>) => Promise<AskedSend<T>>;
  dialog: ReactNode;
} {
  const [question, setQuestion] = useState<Question | null>(null);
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
    setQuestion(null);
    resolve?.(yes);
  }

  /** Counts what is asked about and asks, unless nothing would be sent. */
  async function confirm(
    channels: Readonly<Record<Channel, boolean>>,
    options: Pick<SendAsking<unknown>, "title" | "email" | "push">,
  ): Promise<"yes" | "no" | { readonly message: string }> {
    let email: AnnouncementsAudienceCountResponse | null = null;
    if (channels.email && options.email.count !== null) {
      const counted = await countAnnouncement(options.email.count);
      if ("error" in counted) {
        return mounted.current
          ? { message: announcementRefusal(counted.error) ?? COUNT_FAILED }
          : "no";
      }
      email = counted;
    }
    const push = channels.push ? await pushReach(options.push.count) : null;
    if (!mounted.current) {
      return "no";
    }
    if (typeof push === "object" && push !== null) {
      return push;
    }
    if (email === null && push === null) {
      return "yes";
    }
    const yes = await new Promise<boolean>((resolve) => {
      waiting.current = resolve;
      setQuestion({ email, push, title: options.title });
    });
    return yes ? "yes" : "no";
  }

  async function sendAsking<T extends Result>(options: SendAsking<T>): Promise<AskedSend<T>> {
    const needed = {
      email: options.email.ask && options.email.count !== null,
      push: options.push.ask,
    };
    const confirmed = { email: false, push: false };
    for (;;) {
      const fresh = {
        email: needed.email && !confirmed.email,
        push: needed.push && !confirmed.push,
      };
      if (fresh.email || fresh.push) {
        const said = await confirm(fresh, options);
        if (said === "no") {
          return { kind: "cancelled" };
        }
        if (said !== "yes") {
          return { kind: "uncounted", message: said.message };
        }
        confirmed.email ||= fresh.email;
        confirmed.push ||= fresh.push;
      }
      const outcome = await options.send({
        ...(confirmed.email ? { emailConfirmed: true } : {}),
        ...(confirmed.push ? { pushConfirmed: true } : {}),
      });
      // The page was out of date: the service says this save sends something, so ask now. Each
      // channel is asked about at most once, so this ends.
      if (outcome.kind === "failed" && outcome.status === 409) {
        if (
          outcome.error === "email_confirm_required" &&
          !confirmed.email &&
          options.email.count !== null
        ) {
          needed.email = true;
          needed.push ||= options.push.possible;
          continue;
        }
        if (outcome.error === "push_confirm_required" && !confirmed.push) {
          needed.push = true;
          continue;
        }
      }
      return { kind: "sent", outcome };
    }
  }

  return { sendAsking, dialog: <SendDialog question={question} onAnswer={answer} /> };
}

function SendDialog({
  question,
  onAnswer,
}: {
  question: Question | null;
  onAnswer: (yes: boolean) => void;
}) {
  if (question === null) {
    return null;
  }
  const onOpenChange = (open: boolean) => {
    if (!open) {
      onAnswer(false);
    }
  };
  const { email, push, title } = question;

  if (push === null) {
    const sendingOff = email?.sendingEnabled === false;
    // Nobody gets an email, whether no one can or sending is off.
    const none = sendingOff || email?.recipients === 0;
    const recipients = email?.recipients ?? 0;
    return (
      <ConfirmDialog
        open
        onOpenChange={onOpenChange}
        title={
          sendingOff
            ? "Nothing will be emailed"
            : none
              ? "Nobody will be emailed"
              : `Email ${people(recipients)}?`
        }
        description={
          sendingOff
            ? SENDING_OFF
            : none
              ? `${NO_ONE}${leftOut(email?.unsubscribed ?? 0)}`
              : `They are emailed once, when this is first published.${leftOut(email?.unsubscribed ?? 0)}`
        }
        confirmLabel={none ? "Publish anyway" : `Email ${people(recipients)}`}
        cancelLabel="Cancel"
        onConfirm={() => {
          onAnswer(true);
        }}
      />
    );
  }

  const emailed = email !== null && email.sendingEnabled && email.recipients > 0 ? email : null;
  return (
    <Dialog
      open
      onOpenChange={onOpenChange}
      title="Send this to your community?"
      description="It is sent once, when this is first published."
      className="max-w-md"
      footer={
        <>
          <Button
            type="button"
            variant="outline"
            onClick={() => {
              onAnswer(false);
            }}
          >
            Cancel
          </Button>
          <Button
            type="button"
            onClick={() => {
              onAnswer(true);
            }}
          >
            Send
          </Button>
        </>
      }
    >
      <ul className="m-0 grid list-none gap-1 p-0 text-sm text-foreground">
        {emailed !== null ? (
          <li>
            <strong>Email:</strong> {people(emailed.recipients)}
            {emailed.unsubscribed > 0 ? (
              <span className="block text-muted-foreground">
                {leftOut(emailed.unsubscribed).trim()}
              </span>
            ) : null}
          </li>
        ) : null}
        <li>
          <strong>Notification:</strong> {push === "chosen" ? "the people you chose" : phones(push)}
        </li>
      </ul>
      <div className="grid gap-1 rounded-md bg-muted p-3 text-sm">
        <p className="m-0 font-semibold break-words text-foreground">{title}</p>
        <p className="m-0 text-muted-foreground">{TITLE_REMINDER}</p>
      </div>
    </Dialog>
  );
}
