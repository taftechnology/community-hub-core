import { Alert, RadioCards, Switch } from "@community-hub/ui";
import type {
  AnnouncementAudience,
  AnnouncementAudienceState,
  AnnouncementChoice,
  AnnouncementItemType,
  AnnouncementProgress,
  AnnouncementPushProgress,
  AnnouncementPushSetting,
  AnnouncementSetting,
  AnnouncementsAudienceCountBody,
  AnnouncementState,
  AnnouncementStopReason,
} from "@community-hub/contracts/announcements";
import { type ReactNode, useEffect, useId, useState } from "react";

import {
  countAnnouncement,
  countPhones,
  type EmailAsk,
  leftOut,
  NO_ONE,
  phones,
  type PushAsk,
  SENDING_OFF,
  TITLE_REMINDER,
} from "./announcement-confirm";
import { ContactPicker, GroupPicker } from "./announcement-pickers";
import { formatMoment, people } from "./broadcasts-api";
import { usePeopleAccess } from "./people-access";
import { isSupportSession } from "./support-session";

// "Email this to your community" and "Notify people in the app", shared by the bulletin, notice and
// event forms (specs 2026-12-23-announcement-email and 2026-12-24-push-and-inbox).

export const SECTION_LABEL = "Email this to your community";
export const PUSH_SECTION_LABEL = "Notify people in the app";

const TEXT = {
  upgrade: "Emailing your community is not included in your plan. Upgrade your plan to email this.",
  hint: "Don't include private details, such as a child's name or anything about someone's health. Each person's mail provider may store email outside Australia.",
  hidden: "The people to email were already chosen by someone else.",
  nobody: "Nobody will be emailed.",
  never: "This wasn't emailed. An item can only be emailed when it's first published.",
  counting: "Counting who would be emailed...",
  uncounted: "We couldn't count who would be emailed.",
  noContacts: "Choose at least one contact.",
  noGroups: "Choose at least one group.",
} as const;

const PUSH_TEXT = {
  upgrade:
    "Notifying people in the app is not included in your plan. Upgrade your plan to notify them.",
  hidden: "The people to notify were already chosen by someone else.",
  off: "No notification will be sent.",
  switchedOff: "Notifications aren't switched on yet, so nothing will be sent.",
  included: "Only people who turned on your notifications in the app are included.",
  chosen:
    "Sent once, when this is first published. It only reaches the people you choose who are signed in to the app and have turned on notifications.",
  never: "No notification was sent. An item can only be sent when it's first published.",
  nobodyHad: "Nobody in this audience had notifications on.",
  counting: "Counting phones...",
  uncounted: "We couldn't count the phones.",
} as const;

const AUDIENCE_LABELS: Readonly<Record<AnnouncementAudience, string>> = {
  everyone: "Everyone",
  contacts: "Specific contacts",
  all_groups: "All groups",
  groups: "Specific groups",
};

const STOPPED: Readonly<Record<AnnouncementStopReason, string>> = {
  withdrawn: "it was unpublished",
  suspended: "the community was suspended",
  read_only: "the subscription was read-only",
  no_plan: "the plan did not include email",
  expired: "it was not finished within 48 hours",
};

const PUSH_STOPPED: Readonly<Record<AnnouncementStopReason, string>> = {
  ...STOPPED,
  no_plan: "the plan did not include notifications",
};

function waitingAt(progress: { at: string; timeZone: string }): string {
  return `${formatMoment(progress.at, progress.timeZone, "long")} (${progress.timeZone}).`;
}

/** What happened to the email, for the states that no longer depend on the form. */
function historyNote(progress: AnnouncementProgress | undefined): string | null {
  switch (progress?.state) {
    case "sending":
      return `Sending: ${String(progress.sent)} of ${String(progress.people)} so far.`;
    case "finished":
      return [
        `Emailed to ${people(progress.sent)}.`,
        progress.failed > 0 ? `${String(progress.failed)} failed.` : "",
        progress.unsure > 0 ? `${String(progress.unsure)} unsure.` : "",
        progress.notSent > 0 ? `${String(progress.notSent)} not sent.` : "",
      ]
        .filter((part) => part !== "")
        .join(" ");
    case "stopped":
      return `Stopped after ${String(progress.sent)} of ${people(progress.people)}: ${STOPPED[progress.reason]}.`;
    case "never":
      return TEXT.never;
    default:
      return null;
  }
}

const number = (value: number) => value.toLocaleString("en-AU");

/** The same for the notification, whose counts are of phones. */
function pushHistoryNote(progress: AnnouncementPushProgress | undefined): string | null {
  switch (progress?.state) {
    case "sending_uncounted":
      return "Sending to the people chosen.";
    case "finished_uncounted":
      return "Sent to the people chosen who had notifications on.";
    case "stopped_uncounted":
      return `Stopped before it finished: ${PUSH_STOPPED[progress.reason]}.`;
    case "sending":
      return `Sending: ${number(progress.sent)} of ${phones(progress.people)} so far.`;
    case "finished": {
      const parts = [
        progress.sent > 0 ? `Sent to ${phones(progress.sent)}.` : "",
        progress.failed > 0 ? `${number(progress.failed)} couldn't be reached.` : "",
        progress.unsure > 0 ? `${number(progress.unsure)} unsure.` : "",
        progress.notSent > 0 ? `${number(progress.notSent)} not sent.` : "",
      ].filter((part) => part !== "");
      return parts.length === 0 ? PUSH_TEXT.nobodyHad : parts.join(" ");
    }
    case "stopped":
      return `Stopped after ${number(progress.sent)} of ${phones(progress.people)}: ${PUSH_STOPPED[progress.reason]}.`;
    case "never":
      return PUSH_TEXT.never;
    default:
      return null;
  }
}

interface Edits {
  readonly on?: boolean;
  readonly audience?: AnnouncementAudience;
  readonly contacts?: AnnouncementChoice[];
  readonly groups?: AnnouncementChoice[];
}

const sortedIds = (list: readonly string[]) => [...list].sort().join();

/** One channel's switch and audience: what is stored, with what the person has changed. */
function useChoice(saved: AnnouncementAudienceState | undefined, storedOn: boolean) {
  const [edits, setEdits] = useState<Edits>({});
  const [problem, setProblem] = useState<string | null>(null);

  const hidden = saved?.audience === "hidden";
  const savedAudience: AnnouncementAudience =
    saved === undefined || saved.audience === "hidden" ? "everyone" : saved.audience;
  const audience = edits.audience ?? savedAudience;
  const contacts = edits.contacts ?? (saved?.audience === "contacts" ? saved.contacts : []);
  const groups = edits.groups ?? (saved?.audience === "groups" ? saved.groups : []);
  const chosen = audience === "contacts" ? contacts : audience === "groups" ? groups : [];
  const ids = chosen.map((choice) => choice.id);
  const savedChoices =
    saved?.audience === "contacts"
      ? saved.contacts
      : saved?.audience === "groups"
        ? saved.groups
        : [];

  return {
    on: edits.on ?? storedOn,
    audience,
    contacts,
    groups,
    ids,
    hidden,
    empty: (audience === "contacts" || audience === "groups") && ids.length === 0,
    audienceChanged:
      !hidden &&
      (audience !== savedAudience || sortedIds(ids) !== sortedIds(savedChoices.map((c) => c.id))),
    problem,
    setProblem,
    change: (next: Edits) => {
      setProblem(null);
      setEdits((current) => ({ ...current, ...next }));
    },
  };
}

type Choice = ReturnType<typeof useChoice>;

const emptyWords = (choice: Choice) =>
  choice.audience === "contacts" ? TEXT.noContacts : TEXT.noGroups;

/** The count for `key` (a request body as JSON; "" for none), read again when the key changes. */
function useCount<T extends object>(
  key: string,
  read: (body: AnnouncementsAudienceCountBody) => Promise<T | { readonly error: string | null }>,
): T | "failed" | null {
  const [counted, setCounted] = useState<{ key: string; answer: T | "failed" | null }>({
    key: "",
    answer: null,
  });
  useEffect(() => {
    if (key === "") {
      return;
    }
    let current = true;
    void read(JSON.parse(key) as AnnouncementsAudienceCountBody).then((answer) => {
      if (current) {
        setCounted({ key, answer: "error" in answer ? "failed" : answer });
      }
    });
    return () => {
      current = false;
    };
  }, [key, read]);
  return key !== "" && counted.key === key ? counted.answer : null;
}

interface SectionProps {
  readonly communitySlug: string;
  readonly label: string;
  readonly legend: string;
  readonly contactsLabel?: string;
  readonly groupsLabel?: string;
  readonly hiddenText: string;
  readonly choice: Choice;
  readonly checked: boolean;
  readonly canEdit: boolean;
  readonly disabled: boolean;
  readonly mayPick: boolean;
  readonly note: string | null;
  readonly reminder: string | null;
}

function Section({
  communitySlug,
  label,
  legend,
  contactsLabel,
  groupsLabel,
  hiddenText,
  choice,
  checked,
  canEdit,
  disabled,
  mayPick,
  note,
  reminder,
}: SectionProps) {
  const radioName = useId();
  const options = (Object.keys(AUDIENCE_LABELS) as AnnouncementAudience[]).map((value) => ({
    value,
    label: AUDIENCE_LABELS[value],
  }));
  return (
    <div role="group" aria-label={label} className="grid gap-3 rounded-lg border border-border p-3">
      <Switch
        label={<span className="font-semibold">{label}</span>}
        checked={checked}
        disabled={disabled}
        onChange={(event) => {
          choice.change({ on: event.target.checked });
        }}
      />
      {canEdit && checked ? (
        choice.hidden ? (
          <p className="m-0 text-sm text-foreground">{hiddenText}</p>
        ) : (
          <>
            <RadioCards
              legend={legend}
              name={radioName}
              value={choice.audience}
              onChange={(value) => {
                choice.change({ audience: value as AnnouncementAudience });
              }}
              options={mayPick ? options : options.slice(0, 1)}
            />
            {mayPick && choice.audience === "contacts" ? (
              <ContactPicker
                communitySlug={communitySlug}
                {...(contactsLabel === undefined ? {} : { label: contactsLabel })}
                chosen={choice.contacts}
                onChange={(next) => {
                  choice.change({ contacts: next });
                }}
              />
            ) : null}
            {mayPick && choice.audience === "groups" ? (
              <GroupPicker
                communitySlug={communitySlug}
                {...(groupsLabel === undefined ? {} : { label: groupsLabel })}
                chosen={choice.groups}
                onChange={(next) => {
                  choice.change({ groups: next });
                }}
              />
            ) : null}
          </>
        )
      ) : null}
      {choice.problem !== null ? <Alert variant="destructive">{choice.problem}</Alert> : null}
      {note !== null ? (
        <p role="status" className="m-0 text-sm text-muted-foreground">
          {note}
        </p>
      ) : null}
      {reminder !== null ? <p className="m-0 text-sm text-muted-foreground">{reminder}</p> : null}
    </div>
  );
}

const upgrade = (words: string) => (
  <Alert variant="warning" role="note">
    {words}
  </Alert>
);

/** What a save does to the item, as far as the form can tell. */
export interface SaveEffect {
  /** The save leaves the item live, or due at a set time. */
  readonly goesLive: boolean;
  /** It was already due at a set time before this save. */
  readonly wasDue: boolean;
  /** That time changes. */
  readonly moved: boolean;
}

/**
 * Whether a save puts a channel's message in the queue or moves it, as far as the page knows. The
 * service decides: when the page is out of date it says so and the person is asked then.
 */
function needsAsking(
  channel: { on: boolean; canEdit: boolean; audienceChanged: boolean },
  stored: { on: boolean; progress: AnnouncementPushProgress } | undefined,
  { goesLive, wasDue, moved }: SaveEffect,
): boolean {
  if (!goesLive) {
    return false;
  }
  if (stored?.progress.state === "waiting" && moved) {
    return true;
  }
  return (
    channel.canEdit &&
    channel.on &&
    (!(wasDue && stored?.on === true) || moved || channel.audienceChanged)
  );
}

export interface Announcement {
  /** Both sections. */
  readonly section: ReactNode;
  /** The `announcement` key of a save, when there is one to send. */
  readonly fields: () => { announcement?: AnnouncementSetting };
  /** What stops the save, shown in its section, or null. */
  readonly check: () => string | null;
  /** What to ask before the save, for each channel. */
  readonly asks: (effect: SaveEffect) => { email: EmailAsk; push: PushAsk };
}

export function useAnnouncement({
  communitySlug,
  itemType,
  itemId,
  stored,
}: {
  communitySlug: string;
  itemType: AnnouncementItemType;
  itemId: string | null;
  /** What the item's read said; absent for a new item. */
  stored: AnnouncementState | undefined;
}): Announcement {
  const { access } = usePeopleAccess();
  const support = access.supportSession !== undefined || isSupportSession();
  const mayPick = access.permissions["people.view"];
  const isNew = itemId === null;
  // Each channel has its own plan key: a community may have either without the other.
  const emailEntitled = access.entitlements["communications.email"] === true;
  const pushEntitled = access.entitlements["communications.push"] === true;

  // ---- Email
  const email = useChoice(stored?.audience, stored?.email ?? false);
  const emailEdit = emailEntitled && !support && (stored?.canChange ?? true);
  const emailBody: AnnouncementsAudienceCountBody | null =
    emailEdit && !email.hidden
      ? email.empty
        ? null
        : { communitySlug, audience: email.audience, ids: email.ids }
      : isNew
        ? null
        : { communitySlug, itemType, itemId };
  const emailHistory = historyNote(stored?.progress);
  // Only a form that can still change the email needs a live count.
  const emailCount = useCount(
    emailEdit && email.on && emailHistory === null && emailBody !== null
      ? JSON.stringify(emailBody)
      : "",
    countAnnouncement,
  );
  const emailSending =
    stored?.sendingEnabled ??
    (emailCount === null || emailCount === "failed" ? true : emailCount.sendingEnabled);

  function emailNote(): string | null {
    if (emailHistory !== null) {
      return emailHistory;
    }
    if (!email.on) {
      return TEXT.nobody;
    }
    if (!emailSending) {
      return SENDING_OFF;
    }
    if (stored?.progress.state === "waiting") {
      return `This will be emailed on ${waitingAt(stored.progress)}`;
    }
    if (!emailEdit) {
      return null;
    }
    if (email.empty && !email.hidden) {
      return emptyWords(email);
    }
    if (emailCount === "failed") {
      return TEXT.uncounted;
    }
    if (emailCount === null) {
      return TEXT.counting;
    }
    if (emailCount.recipients === 0) {
      return `${NO_ONE}${leftOut(emailCount.unsubscribed)}`;
    }
    return `${people(emailCount.recipients)} will be emailed once, when this is first published.${leftOut(emailCount.unsubscribed)}`;
  }

  // ---- Notification
  // On for a new item. A stored item, loaded or not, is never given the default.
  const push = useChoice(stored?.push.audience, stored?.push.on ?? isNew);
  const pushEdit = pushEntitled && !support && (stored?.push.canChange ?? true);
  const everyonePhones: AnnouncementsAudienceCountBody = {
    communitySlug,
    channel: "push",
    audience: "everyone",
    ids: [],
  };
  const pushChosen = push.hidden || push.audience !== "everyone";
  const pushHistory = pushHistoryNote(stored?.push.progress);
  // A new item also learns from this whether anything can be sent, so it is read even when off.
  const pushCount = useCount(
    pushEdit && pushHistory === null && (isNew || (push.on && !pushChosen))
      ? JSON.stringify(everyonePhones)
      : "",
    countPhones,
  );
  const pushSending =
    stored?.push.sendingEnabled ??
    (pushCount === null || pushCount === "failed" ? true : pushCount.sendingEnabled);
  // While nothing can be sent the switch shows off and is saved off, so nothing goes later that
  // nobody was asked about.
  const pushSwitchedOff = !pushSending && pushHistory === null;
  const pushOn = push.on && !pushSwitchedOff;

  function pushNote(): string | null {
    if (pushHistory !== null) {
      return pushHistory;
    }
    if (pushSwitchedOff) {
      return PUSH_TEXT.switchedOff;
    }
    if (!push.on) {
      return PUSH_TEXT.off;
    }
    if (stored?.push.progress.state === "waiting") {
      return `This will be sent on ${waitingAt(stored.push.progress)}`;
    }
    if (!pushEdit) {
      return null;
    }
    if (pushChosen) {
      return push.empty && !push.hidden ? emptyWords(push) : PUSH_TEXT.chosen;
    }
    if (pushCount === "failed") {
      return PUSH_TEXT.uncounted;
    }
    if (pushCount === null) {
      return PUSH_TEXT.counting;
    }
    if (pushCount.phones === 0) {
      return `Nobody has notifications on yet. ${PUSH_TEXT.included}`;
    }
    return `${phones(pushCount.phones)} will get this once, when it's first published. ${PUSH_TEXT.included}`;
  }

  const section = (
    <div className="grid gap-3">
      {!emailEntitled ? (
        upgrade(TEXT.upgrade)
      ) : (
        <Section
          communitySlug={communitySlug}
          label={SECTION_LABEL}
          legend="Who should get it"
          hiddenText={TEXT.hidden}
          choice={email}
          checked={email.on}
          canEdit={emailEdit}
          disabled={!emailEdit}
          mayPick={mayPick}
          note={emailNote()}
          reminder={emailEdit ? TEXT.hint : null}
        />
      )}
      {!pushEntitled ? (
        upgrade(PUSH_TEXT.upgrade)
      ) : (
        <Section
          communitySlug={communitySlug}
          label={PUSH_SECTION_LABEL}
          legend="Who should get the notification"
          contactsLabel="Contacts to notify"
          groupsLabel="Groups to notify"
          hiddenText={PUSH_TEXT.hidden}
          choice={push}
          checked={pushOn}
          canEdit={pushEdit}
          disabled={!pushEdit || pushSwitchedOff}
          mayPick={mayPick}
          note={pushNote()}
          reminder={pushEdit && pushOn && pushHistory === null ? TITLE_REMINDER : null}
        />
      )}
    </div>
  );

  function pushSetting(): AnnouncementPushSetting {
    // A hidden audience is someone else's choice, and without people.view only the switch is sent.
    return pushSwitchedOff || !pushOn || push.hidden || !mayPick
      ? { on: pushOn }
      : { on: true, audience: push.audience, ids: push.ids };
  }

  return {
    section,
    fields: () => {
      // A channel is never sent by someone who can't change it, nor for an untouched item that
      // has no state.
      const sendsEmail = emailEdit && !(stored === undefined && !email.on);
      const sendsPush = pushEdit && (stored !== undefined || isNew || push.on);
      if (!sendsEmail && !sendsPush) {
        return {};
      }
      // The service requires `email`: when it isn't ours to change, what is stored goes back.
      const emailSetting = !sendsEmail
        ? { email: stored?.email ?? false }
        : email.hidden || !email.on
          ? { email: email.on }
          : { email: true, audience: email.audience, ids: email.ids };
      return {
        announcement: { ...emailSetting, ...(sendsPush ? { push: pushSetting() } : {}) },
      };
    },
    check: () => {
      const emailFound =
        emailEdit && email.on && !email.hidden && email.empty ? emptyWords(email) : null;
      const pushFound = pushEdit && pushOn && !push.hidden && push.empty ? emptyWords(push) : null;
      email.setProblem(emailFound);
      push.setProblem(pushFound);
      return emailFound ?? pushFound;
    },
    asks: (effect) => {
      // What an out-of-date page could still be asked about: a switch this page believes is on.
      const emailPossible = emailEdit ? email.on : (stored?.email ?? false);
      const pushPossible = !pushSwitchedOff && (pushEdit ? pushOn : (stored?.push.on ?? false));
      return {
        email: {
          ask: needsAsking(
            { on: email.on, canEdit: emailEdit, audienceChanged: email.audienceChanged },
            stored === undefined ? undefined : { on: stored.email, progress: stored.progress },
            effect,
          ),
          possible: emailPossible,
          count: emailBody,
        },
        push: {
          ask:
            !support &&
            !pushSwitchedOff &&
            (!pushEdit || pushOn) &&
            needsAsking(
              { on: pushOn, canEdit: pushEdit, audienceChanged: push.audienceChanged },
              stored?.push,
              effect,
            ),
          possible: pushPossible,
          count: !pushEntitled || pushSwitchedOff ? null : pushChosen ? "chosen" : everyonePhones,
        },
      };
    },
  };
}
