import { Alert, RadioCards, Switch } from "@community-hub/ui";
import type {
  AnnouncementAudience,
  AnnouncementChoice,
  AnnouncementItemType,
  AnnouncementProgress,
  AnnouncementSetting,
  AnnouncementsAudienceCountBody,
  AnnouncementsAudienceCountResponse,
  AnnouncementState,
  AnnouncementStopReason,
} from "@community-hub/contracts/announcements";
import { type ReactNode, useEffect, useId, useState } from "react";

import { countAnnouncement, leftOut, NO_ONE, SENDING_OFF } from "./announcement-confirm";
import { ContactPicker, GroupPicker } from "./announcement-pickers";
import { formatMoment, people } from "./broadcasts-api";
import { usePeopleAccess } from "./people-access";
import { isSupportSession } from "./support-session";

// "Email this to your community", shared by the bulletin, notice and event forms
// (spec 2026-12-23-announcement-email).

export const SECTION_LABEL = "Email this to your community";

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

interface Edits {
  readonly email?: boolean;
  readonly audience?: AnnouncementAudience;
  readonly contacts?: AnnouncementChoice[];
  readonly groups?: AnnouncementChoice[];
}

type Counted = AnnouncementsAudienceCountResponse | "failed" | null;

export interface Announcement {
  readonly section: ReactNode;
  /** The switch, as the form shows it. */
  readonly email: boolean;
  /** Whether this person may change the setting: only then is it sent with a save. */
  readonly canEdit: boolean;
  /** Whether the audience in the form is not the stored one. */
  readonly audienceChanged: boolean;
  /** The `announcement` key of a save, when there is one to send. */
  readonly fields: () => { announcement?: AnnouncementSetting };
  /** What stops the save, shown in the section, or null. */
  readonly check: () => string | null;
  /** What to count before asking: the form's audience, or the item's stored one. */
  readonly countBody: () => AnnouncementsAudienceCountBody | null;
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
  const entitled = access.entitlements["communications.email"] === true;
  const mayPick = access.permissions["people.view"];
  const radioName = useId();

  const [edits, setEdits] = useState<Edits>({});
  const [counted, setCounted] = useState<{ key: string; answer: Counted }>({
    key: "",
    answer: null,
  });
  const [problem, setProblem] = useState<string | null>(null);

  const saved = stored?.audience;
  const hidden = saved?.audience === "hidden";
  const savedAudience: AnnouncementAudience =
    saved === undefined || saved.audience === "hidden" ? "everyone" : saved.audience;
  const email = edits.email ?? stored?.email ?? false;
  const audience = edits.audience ?? savedAudience;
  const contacts = edits.contacts ?? (saved?.audience === "contacts" ? saved.contacts : []);
  const groups = edits.groups ?? (saved?.audience === "groups" ? saved.groups : []);
  const chosen = audience === "contacts" ? contacts : audience === "groups" ? groups : [];
  const ids = chosen.map((choice) => choice.id);
  const empty = (audience === "contacts" || audience === "groups") && ids.length === 0;
  const canEdit = entitled && !support && (stored?.canChange ?? true);

  const savedIds =
    saved?.audience === "contacts"
      ? saved.contacts
      : saved?.audience === "groups"
        ? saved.groups
        : [];
  const sortedIds = (list: readonly string[]) => [...list].sort().join();
  const audienceChanged =
    !hidden &&
    (audience !== savedAudience || sortedIds(ids) !== sortedIds(savedIds.map((c) => c.id)));

  const formBody: AnnouncementsAudienceCountBody | null =
    canEdit && !hidden
      ? empty
        ? null
        : { communitySlug, audience, ids }
      : itemId === null
        ? null
        : { communitySlug, itemType, itemId };

  const progress = stored?.progress;
  const history = historyNote(progress);
  // Only a form that can still change the email needs a live count.
  const countKey =
    canEdit && email && history === null && formBody !== null ? JSON.stringify(formBody) : "";

  useEffect(() => {
    if (countKey === "") {
      return;
    }
    let current = true;
    void countAnnouncement(JSON.parse(countKey) as AnnouncementsAudienceCountBody).then(
      (answer) => {
        if (current) {
          setCounted({ key: countKey, answer: "error" in answer ? "failed" : answer });
        }
      },
    );
    return () => {
      current = false;
    };
  }, [countKey]);

  const count = countKey !== "" && counted.key === countKey ? counted.answer : null;
  const sendingEnabled =
    stored?.sendingEnabled ?? (count === null || count === "failed" ? true : count.sendingEnabled);

  function note(): string | null {
    if (history !== null) {
      return history;
    }
    if (!email) {
      return TEXT.nobody;
    }
    if (!sendingEnabled) {
      return SENDING_OFF;
    }
    if (progress?.state === "waiting") {
      return `This will be emailed on ${formatMoment(progress.at, progress.timeZone, "long")} (${progress.timeZone}).`;
    }
    if (!canEdit) {
      return null;
    }
    if (empty && !hidden) {
      return audience === "contacts" ? TEXT.noContacts : TEXT.noGroups;
    }
    if (count === "failed") {
      return TEXT.uncounted;
    }
    if (count === null) {
      return TEXT.counting;
    }
    if (count.recipients === 0) {
      return `${NO_ONE}${leftOut(count.unsubscribed)}`;
    }
    return `${people(count.recipients)} will be emailed once, when this is first published.${leftOut(count.unsubscribed)}`;
  }

  function change(next: Edits) {
    setProblem(null);
    setEdits((current) => ({ ...current, ...next }));
  }

  const shownNote = note();
  const options = (mayPick ? (Object.keys(AUDIENCE_LABELS) as AnnouncementAudience[]) : []).map(
    (value) => ({ value, label: AUDIENCE_LABELS[value] }),
  );

  const section = !entitled ? (
    <Alert variant="warning" role="note">
      {TEXT.upgrade}
    </Alert>
  ) : (
    <div className="grid gap-3">
      <Switch
        label={SECTION_LABEL}
        checked={email}
        disabled={!canEdit}
        onChange={(event) => {
          change({ email: event.target.checked });
        }}
      />
      {canEdit && email ? (
        hidden ? (
          <p className="m-0 text-sm text-foreground">{TEXT.hidden}</p>
        ) : (
          <>
            <RadioCards
              legend="Who should get it"
              name={radioName}
              value={audience}
              onChange={(value) => {
                change({ audience: value as AnnouncementAudience });
              }}
              options={mayPick ? options : [{ value: "everyone", label: "Everyone" }]}
            />
            {mayPick && audience === "contacts" ? (
              <ContactPicker
                communitySlug={communitySlug}
                chosen={contacts}
                onChange={(next) => {
                  change({ contacts: next });
                }}
              />
            ) : null}
            {mayPick && audience === "groups" ? (
              <GroupPicker
                communitySlug={communitySlug}
                chosen={groups}
                onChange={(next) => {
                  change({ groups: next });
                }}
              />
            ) : null}
          </>
        )
      ) : null}
      {problem !== null ? <Alert variant="destructive">{problem}</Alert> : null}
      {shownNote !== null ? (
        <p role="status" className="m-0 text-sm text-muted-foreground">
          {shownNote}
        </p>
      ) : null}
      {canEdit ? <p className="m-0 text-sm text-muted-foreground">{TEXT.hint}</p> : null}
    </div>
  );

  return {
    section,
    email,
    canEdit,
    audienceChanged,
    fields: () => {
      // Never sent by someone who can't change it, nor for an untouched item that has no state.
      if (!canEdit || (stored === undefined && !email)) {
        return {};
      }
      if (hidden || !email) {
        return { announcement: { email } };
      }
      return { announcement: { email, audience, ids } };
    },
    check: () => {
      const found =
        canEdit && email && !hidden && empty
          ? audience === "contacts"
            ? TEXT.noContacts
            : TEXT.noGroups
          : null;
      setProblem(found);
      return found;
    },
    countBody: () => formBody,
  };
}

/**
 * Whether a save puts the item's email in the queue or moves it, as far as the page knows. The
 * service decides: when the page is out of date it says so and the person is asked then.
 */
export function needsAsking(
  announcement: Pick<Announcement, "email" | "canEdit" | "audienceChanged">,
  stored: AnnouncementState | undefined,
  change: {
    /** The save leaves the item live, or due at a set time. */
    goesLive: boolean;
    /** It was already due at a set time before this save, with its email on. */
    wasDue: boolean;
    /** That time changes. */
    moved: boolean;
  },
): boolean {
  if (!change.goesLive) {
    return false;
  }
  if (stored?.progress.state === "waiting" && change.moved) {
    return true;
  }
  return (
    announcement.canEdit &&
    announcement.email &&
    (!change.wasDue || change.moved || announcement.audienceChanged)
  );
}
