// Announcements and audiences: the words for them, and what a change to an item does to its email
// or its push notification (spec docs/specs/2026-12-23-announcement-email.md, "When it goes"; push
// follows the same rules, docs/specs/2026-12-24-push-and-inbox.md). No database here.
import {
  ANNOUNCEMENT_AUDIENCES,
  BROADCAST_AUDIENCES,
  MAX_AUDIENCE_CONTACTS,
  MAX_AUDIENCE_GROUPS,
  type ANNOUNCEMENT_ITEM_TYPES,
  type ANNOUNCEMENT_OUTCOMES,
} from "../db/schema.js";
import { BroadcastsError } from "./error.js";

export type AnnouncementItemType = (typeof ANNOUNCEMENT_ITEM_TYPES)[number];
export type AnnouncementAudience = (typeof ANNOUNCEMENT_AUDIENCES)[number];
export type BroadcastAudience = (typeof BROADCAST_AUDIENCES)[number];
export type AnnouncementOutcome = (typeof ANNOUNCEMENT_OUTCOMES)[number];

// Who is chosen. ids: the contacts, the groups or the one event; empty for the other three.
export interface AudienceChoice {
  audience: BroadcastAudience;
  ids: readonly string[];
}

export const EVERYONE: AudienceChoice = { audience: "everyone", ids: [] };

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ID_LIMITS: Record<BroadcastAudience, { min: number; max: number }> = {
  everyone: { min: 0, max: 0 },
  contacts: { min: 1, max: MAX_AUDIENCE_CONTACTS },
  all_groups: { min: 0, max: 0 },
  groups: { min: 1, max: MAX_AUDIENCE_GROUPS },
  event_rsvps: { min: 1, max: 1 },
  members: { min: 0, max: 0 },
};

// The ids come back lower case, once each and sorted, so two choices compare by value.
function parseChoice(
  audience: unknown,
  ids: unknown,
  allowed: readonly BroadcastAudience[],
): AudienceChoice {
  const chosen = allowed.find((candidate) => candidate === audience);
  if (
    chosen === undefined ||
    !Array.isArray(ids) ||
    !ids.every((id): id is string => typeof id === "string" && UUID_RE.test(id))
  ) {
    throw new BroadcastsError("invalid_input");
  }
  const distinct = [...new Set(ids.map((id) => id.toLowerCase()))].sort();
  const limit = ID_LIMITS[chosen];
  if (distinct.length < limit.min || distinct.length > limit.max) {
    throw new BroadcastsError("invalid_input");
  }
  return { audience: chosen, ids: distinct };
}

// The audience of an item's email: the four choices of the form.
export function parseAnnouncementAudience(input: {
  audience: unknown;
  ids: unknown;
}): AudienceChoice {
  return parseChoice(input.audience, input.ids, ANNOUNCEMENT_AUDIENCES);
}

// The audience of a message staff write: everyone, the people who RSVP'd to one event, or the
// community's active members.
export function parseMessageAudience(value: unknown): AudienceChoice {
  if (value === undefined) {
    return EVERYONE;
  }
  if (typeof value !== "object" || value === null) {
    throw new BroadcastsError("invalid_input");
  }
  const { audience, ids } = value as { audience?: unknown; ids?: unknown };
  return parseChoice(audience, ids, ["everyone", "event_rsvps", "members"]);
}

export function sameAudience(a: AudienceChoice, b: AudienceChoice): boolean {
  return (
    a.audience === b.audience &&
    a.ids.length === b.ids.length &&
    [...a.ids].sort().join() === [...b.ids].sort().join()
  );
}

// An item as a change leaves it.
export interface ItemState {
  type: AnnouncementItemType;
  // Whether it was live before the change, read under the item's lock.
  wasLive: boolean;
  // When it went or will go live; null for a draft, rejected, inactive, archived or deleted item.
  // For a bulletin: the time it was published, or the time it is scheduled for.
  liveAt: Date | null;
  // Bulletins only (others pass null or anything): the time still ahead that it was scheduled for
  // before this change, or null.
  wasDueAt: Date | null;
  // The event has ended, or the notice has expired.
  over: boolean;
}

// The item's queued or sent message of one channel, as stored.
export interface AnnouncementMessage {
  status: "scheduled" | "sending" | "sent" | "stopped";
  stopReason: string | null;
  started: boolean;
  scheduledAt: Date;
  audience: AudienceChoice;
  createdBy: string;
}

// A message that was cancelled before anyone got it doesn't count as the item's message.
function hasSent(message: AnnouncementMessage | null): boolean {
  return message !== null && (message.started || message.stopReason !== "withdrawn");
}

// The outcome before the change: an item that was already live, by a write or by its time simply
// arriving, is settled and its setting can't change what happens.
export function settledOutcome(
  stored: AnnouncementOutcome | null,
  wasLive: boolean,
  message: AnnouncementMessage | null,
): AnnouncementOutcome | null {
  if (stored !== null) {
    return stored;
  }
  // Past waiting in the queue, unless it was withdrawn first: the sender only takes a due one.
  const past =
    message !== null &&
    (message.started || (message.status !== "scheduled" && message.stopReason !== "withdrawn"));
  if (!wasLive && !past) {
    return null;
  }
  return hasSent(message) ? "queued" : "skipped";
}

export type MessageStep =
  | { kind: "none" }
  | { kind: "queue"; at: Date }
  // The waiting message is withdrawn and a new one queued: its audience or who set it changed.
  | { kind: "requeue"; at: Date }
  | { kind: "move"; at: Date }
  | { kind: "withdraw" };

// "queues" and "moves" are what staff must be asked about, and what a support operator may not do.
export type AnnouncementEffect = "queues" | "moves" | "none";

export interface AnnouncementPlan {
  outcome: AnnouncementOutcome | null;
  step: MessageStep;
  effect: AnnouncementEffect;
}

const NOTHING: MessageStep = { kind: "none" };
const WITHDRAW: MessageStep = { kind: "withdraw" };

function effectOf(step: MessageStep): AnnouncementEffect {
  if (step.kind === "queue" || step.kind === "requeue") {
    return "queues";
  }
  return step.kind === "move" ? "moves" : "none";
}

export function planAnnouncement(input: {
  item: ItemState;
  // From settledOutcome.
  outcome: AnnouncementOutcome | null;
  // The setting after the change.
  setting: { enabled: boolean; audience: AudienceChoice; setBy: string };
  settingChanged: boolean;
  message: AnnouncementMessage | null;
  // Whether the channel can send now. False queues and moves nothing, withdraws what is waiting,
  // and settles an item going live as never sent.
  canSend: boolean;
  now: Date;
}): AnnouncementPlan {
  const { item, setting, message, now } = input;
  const { liveAt } = item;
  const isLive = liveAt !== null && liveAt.getTime() <= now.getTime();
  // A bulletin has no email until it is published: publishing it is what queues it.
  const gone = liveAt === null || (item.type === "bulletin" && !isLive);
  const unfinished =
    message !== null && (message.status === "scheduled" || message.status === "sending");

  if (input.outcome !== null) {
    let step: MessageStep = NOTHING;
    if (unfinished) {
      if (gone || (!input.canSend && message.status === "scheduled")) {
        step = WITHDRAW;
      } else if (!input.canSend) {
        // Already sending: the sender decides what becomes of it.
      } else if (isLive) {
        // A time moved into the past: it goes at once.
        if (message.scheduledAt.getTime() > now.getTime()) {
          step = { kind: "move", at: now };
        }
      } else if (message.scheduledAt.getTime() !== liveAt!.getTime()) {
        step = { kind: "move", at: liveAt! };
      }
    }
    return { outcome: input.outcome, step, effect: effectOf(step) };
  }

  const wanted = setting.enabled && !item.over && !gone && input.canSend;
  const waiting = message !== null && message.status === "scheduled" ? message : null;
  let step: MessageStep = NOTHING;
  if (wanted) {
    const at = isLive ? now : liveAt!;
    if (waiting === null) {
      step = { kind: "queue", at };
    } else if (
      !sameAudience(waiting.audience, setting.audience) ||
      waiting.createdBy !== setting.setBy
    ) {
      step = { kind: "requeue", at };
    } else if (
      isLive
        ? waiting.scheduledAt.getTime() > now.getTime()
        : waiting.scheduledAt.getTime() !== at.getTime()
    ) {
      step = { kind: "move", at };
    }
  } else if (waiting !== null) {
    step = WITHDRAW;
  }

  let effect = effectOf(step);
  // A scheduled bulletin has no row to compare, but scheduling it still decides when it's sent.
  const bulletinAhead = item.type === "bulletin" && !isLive && liveAt !== null;
  if (bulletinAhead && setting.enabled && !item.over && input.canSend) {
    if (input.settingChanged || item.wasDueAt === null) {
      effect = "queues";
    } else if (item.wasDueAt.getTime() !== liveAt.getTime()) {
      effect = "moves";
    }
  }
  const outcome = isLive ? (wanted ? "queued" : "skipped") : null;
  return { outcome, step, effect };
}
