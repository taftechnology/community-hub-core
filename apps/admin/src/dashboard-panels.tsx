import type {
  BulletinRecentRow,
  BulletinsRecentResponse,
} from "@community-hub/contracts/bulletins";
import type { EventRecentRow, EventsRecentResponse } from "@community-hub/contracts/events";
import type { EnquiriesRecentResponse } from "@community-hub/contracts/forms";
import type { NoticeRecentRow, NoticesRecentResponse } from "@community-hub/contracts/notices";
import { Button, Panel, Skeleton, StatusBadge } from "@community-hub/ui";
import type { ReactNode } from "react";
import { Link } from "react-router";

import {
  eventBadge,
  type EventLifecycle,
  formatEventDate,
  formatEventTime,
  type Outcome,
} from "./events-api";
import { formatNoticeDate, formatNoticeInstant } from "./notices-api";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

function count(n: number, unit: string): string {
  return `${n} ${unit}${n === 1 ? "" : "s"} ago`;
}

/**
 * How long ago an instant was, in words: "Just now" under a minute (and for an instant in the
 * future), then minutes, hours and days, and from 7 days the instant as a date. A date string that
 * is not a date is shown as it came.
 */
export function ageLabel(iso: string, now: Date): string {
  const then = new Date(iso).getTime();
  if (Number.isNaN(then)) {
    return formatNoticeInstant(iso);
  }
  const elapsed = now.getTime() - then;
  if (elapsed < MINUTE) {
    return "Just now";
  }
  if (elapsed < HOUR) {
    return count(Math.floor(elapsed / MINUTE), "minute");
  }
  if (elapsed < DAY) {
    return count(Math.floor(elapsed / HOUR), "hour");
  }
  if (elapsed < 7 * DAY) {
    return count(Math.floor(elapsed / DAY), "day");
  }
  return formatNoticeInstant(iso);
}

// The focus ring every Dashboard link shows, as the rest of the admin draws it.
export const FOCUS_RING =
  "focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-ring focus-visible:outline-offset-2";
const ROW = `grid min-w-0 gap-1 break-words py-3 text-foreground underline-offset-4 hover:underline ${FOCUS_RING}`;
const MUTED = "text-sm text-muted-foreground";

// The four panels read the same way: a head with its "View all" link, then the loading state, the
// failure with Try again, the empty sentence, or the rows. Each row opens its record by navigation
// state, so a click or the keyboard reaches the record through the screen's own open route.

function PanelFrame({
  title,
  viewAll,
  viewAllTo,
  children,
}: {
  readonly title: string;
  readonly viewAll: string;
  readonly viewAllTo: string;
  readonly children: ReactNode;
}): ReactNode {
  return (
    <Panel
      title={title}
      actions={
        <Link
          to={viewAllTo}
          className={`text-sm font-medium text-primary-ink underline-offset-4 hover:underline ${FOCUS_RING}`}
        >
          {viewAll}
        </Link>
      }
    >
      {children}
    </Panel>
  );
}

function PanelBody<T>({
  answer,
  retry,
  loading,
  empty,
  isEmpty,
  render,
}: {
  readonly answer: Outcome<T> | undefined;
  readonly retry: () => void;
  readonly loading: string;
  readonly empty: string;
  readonly isEmpty: (data: T) => boolean;
  readonly render: (data: T) => ReactNode;
}): ReactNode {
  if (answer === undefined) {
    return (
      <>
        <Skeleton />
        <span className="sr-only">{loading}</span>
      </>
    );
  }
  if (answer.kind !== "ok") {
    return (
      <div className="grid gap-2">
        <p role="alert" className="text-sm text-foreground">
          Could not load
        </p>
        <div>
          <Button type="button" variant="outline" onClick={retry}>
            Try again
          </Button>
        </div>
      </div>
    );
  }
  if (isEmpty(answer.data)) {
    return <p className={MUTED}>{empty}</p>;
  }
  return render(answer.data);
}

// The lifecycle words the Dashboard shows; the tones are the ones the Events screen uses.
const LIFECYCLE_WORDS: Readonly<Record<EventLifecycle, string>> = {
  upcoming: "Upcoming",
  ongoing: "On now",
  completed: "Completed",
};

function lifecycleBadge(lifecycle: EventLifecycle | null): ReactNode {
  if (lifecycle === null) {
    return null;
  }
  const { tone } = eventBadge({ status: "published", lifecycle });
  return <StatusBadge tone={tone}>{LIFECYCLE_WORDS[lifecycle]}</StatusBadge>;
}

/** The place of an event: its address; else "Online" for an online or mixed event; else "To be confirmed". */
export function eventPlaceWords(row: Pick<EventRecentRow, "locationType" | "address">): string {
  if (row.address !== null && row.address.trim() !== "") {
    return row.address;
  }
  return row.locationType === "physical" ? "To be confirmed" : "Online";
}

function eventRow(row: EventRecentRow): ReactNode {
  const day = row.startDate === null ? null : formatEventDate(row.startDate);
  const time = row.startTime === null ? null : formatEventTime(row.startTime);
  const when = [day, time].filter((part) => part !== null).join(", ");
  const seats =
    row.capacity === null ? null : row.capacity === 1 ? "1 seat" : `${row.capacity} seats`;
  return (
    <li key={row.id}>
      <Link to="/engagement/events" state={{ open: row.id }} className={ROW}>
        {when === "" ? null : <span className={MUTED}>{when}</span>}
        <span className="flex flex-wrap items-center gap-2">
          <span className="font-medium">{row.title}</span>
          {lifecycleBadge(row.lifecycle)}
        </span>
        <span className={MUTED}>{eventPlaceWords(row)}</span>
        {seats === null ? null : <span className={MUTED}>{seats}</span>}
        <span className={MUTED}>Organiser: {row.organiser}</span>
      </Link>
    </li>
  );
}

export function RecentEventsPanel({
  answer,
  retry,
}: {
  readonly answer: Outcome<EventsRecentResponse> | undefined;
  readonly retry: () => void;
}): ReactNode {
  return (
    <PanelFrame title="Recent Events" viewAll="View all events" viewAllTo="/engagement/events">
      <PanelBody
        answer={answer}
        retry={retry}
        loading="Loading recent events"
        empty="No upcoming events"
        isEmpty={(data) => data.events.length === 0}
        render={(data) => (
          <ul className="grid divide-y divide-border">{data.events.map(eventRow)}</ul>
        )}
      />
    </PanelFrame>
  );
}

type EnquiryRow = EnquiriesRecentResponse["rows"][number];

// A child's row shows the words and the time only (Q6). The response's title, reference and
// answers are never read for it.
function enquiryRow(row: EnquiryRow, now: Date): ReactNode {
  const when = <time dateTime={row.submittedAt}>{ageLabel(row.submittedAt, now)}</time>;
  return (
    <li key={row.id}>
      <Link to="/enquiries" state={{ open: row.id }} className={ROW}>
        {row.isMinor ? (
          <span className="font-medium">Child's submission</span>
        ) : (
          <span className="font-medium">{row.formTitle}</span>
        )}
        <span className={MUTED}>{when}</span>
        {row.isMinor
          ? null
          : row.preview.slice(0, 2).map((answer, position) => (
              <span key={position} className={MUTED}>
                {answer.label}: {answer.text}
              </span>
            ))}
      </Link>
    </li>
  );
}

export function NewEnquiriesPanel({
  answer,
  retry,
  now,
}: {
  readonly answer: Outcome<EnquiriesRecentResponse> | undefined;
  readonly retry: () => void;
  readonly now: Date;
}): ReactNode {
  return (
    <PanelFrame title="New Enquiries" viewAll="View all new enquiries" viewAllTo="/enquiries">
      <PanelBody
        answer={answer}
        retry={retry}
        loading="Loading new enquiries"
        empty="No new enquiries"
        isEmpty={(data) => data.rows.length === 0}
        render={(data) => (
          <ul className="grid divide-y divide-border">
            {data.rows.map((row) => enquiryRow(row, now))}
          </ul>
        )}
      />
    </PanelFrame>
  );
}

function bulletinRow(row: BulletinRecentRow): ReactNode {
  const views = row.views === 0 ? null : row.views === 1 ? "1 view" : `${row.views} views`;
  return (
    <li key={row.id}>
      <Link to="/engagement/bulletins" state={{ open: row.id }} className={ROW}>
        <span className="font-medium">{row.title}</span>
        <span className={MUTED}>{row.author}</span>
        <span className={MUTED}>{formatNoticeDate(row.publishDate)}</span>
        {views === null ? null : <span className={MUTED}>{views}</span>}
      </Link>
    </li>
  );
}

export function RecentBulletinsPanel({
  answer,
  retry,
}: {
  readonly answer: Outcome<BulletinsRecentResponse> | undefined;
  readonly retry: () => void;
}): ReactNode {
  return (
    <PanelFrame
      title="Recent Bulletins"
      viewAll="View all bulletins"
      viewAllTo="/engagement/bulletins"
    >
      <PanelBody
        answer={answer}
        retry={retry}
        loading="Loading recent bulletins"
        empty="No bulletins published yet"
        isEmpty={(data) => data.bulletins.length === 0}
        render={(data) => (
          <ul className="grid divide-y divide-border">{data.bulletins.map(bulletinRow)}</ul>
        )}
      />
    </PanelFrame>
  );
}

function noticeRow(row: NoticeRecentRow, now: Date): ReactNode {
  return (
    <li key={row.id}>
      <Link to="/engagement/notices" state={{ open: row.id }} className={ROW}>
        <span className="font-medium">{row.title}</span>
        <span className={MUTED}>{ageLabel(row.createdAt, now)}</span>
        {row.excerpt === "" ? null : <span className={MUTED}>{row.excerpt}</span>}
      </Link>
    </li>
  );
}

export function RecentNoticesPanel({
  answer,
  retry,
  now,
}: {
  readonly answer: Outcome<NoticesRecentResponse> | undefined;
  readonly retry: () => void;
  readonly now: Date;
}): ReactNode {
  return (
    <PanelFrame title="Recent Notices" viewAll="View all notices" viewAllTo="/engagement/notices">
      <PanelBody
        answer={answer}
        retry={retry}
        loading="Loading recent notices"
        empty="No live notices"
        isEmpty={(data) => data.notices.length === 0}
        render={(data) => (
          <ul className="grid divide-y divide-border">
            {data.notices.map((row) => noticeRow(row, now))}
          </ul>
        )}
      />
    </PanelFrame>
  );
}
