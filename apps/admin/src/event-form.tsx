import {
  Alert,
  Button,
  ChipsInput,
  DescriptionList,
  Field,
  Input,
  Panel,
  RadioCards,
  Select,
  Stepper,
  Switch,
  Textarea,
} from "@community-hub/ui";
import { useEffect, useId, useRef, useState } from "react";

import { useAnnouncement } from "./announcement";
import { announcementRefusal, useSendConfirm } from "./announcement-confirm";
import {
  browserTimeZone,
  createEvent,
  EVENT_CAPACITY_MAX,
  EVENT_DESCRIPTION_MAX,
  EVENT_LINK_MAX,
  EVENT_LIST_ITEM_MAX,
  EVENT_LIST_MAX,
  EVENT_MESSAGES,
  EVENT_POSTCODE_MAX,
  EVENT_TEXT_MAX,
  EVENT_TITLE_MAX,
  type EventDetail,
  type EventInput,
  type EventLocationType,
  eventPlace,
  type Failure,
  failureText,
  formatEventDays,
  formatEventTimes,
  getEvent,
  type IsCurrent,
  LOCATION_LABELS,
  updateEvent,
} from "./events-api";
import { NoChildrenBox, PicturesStep, useEventPictures, usePrivateLinks } from "./event-pictures";
import { isSupportSession } from "./support-session.js";

// Engagement -> Events: the create and edit form, in six steps. Which screen is showing lives in
// the page's state, never in the address. The edit form reads the event with `get` (it counts no
// view) and sends the version it read with the save.
//
// Every request this form starts takes a generation number. The API calls ask whether their
// generation is still the current one after the request and again after the body is read, and a
// response from an older one, or one that arrives after the form is gone, is dropped whole.

const TEXT = {
  uploading: "Pictures are uploading.",
  notUploaded: "A picture did not upload. Remove it, then add another.",
  picturesFailed: "The pictures could not be published. Try again.",
  pictureInvalid: "A picture could not be used. Remove it and add it again.",
  draftSaved: "Draft saved. You can come back to it from Events.",
  published: "Event published.",
  scheduled: "Event scheduled.",
  saved: "Event saved.",
  addressHint: "The address is shown on your website.",
  meetingHint: "The meeting link is shown on your website. Anyone who has it can join.",
  capacityHint: "Leave blank for unlimited.",
  rsvpHint: "Attendees must register to attend.",
  scheduleHint: "Automatically publish at a specific date and time.",
  publishAtHint: "The event will be published automatically at this time.",
  loading: "Loading event",
  loadFailed: "The event could not be loaded.",
  saveFailed: "The event could not be saved. Try again.",
  checkFields: "The event could not be saved. Check the fields and try again.",
  forbiddenSave: "You do not have permission to change events.",
  readOnly: "Your subscription is read-only, so the event was not saved.",
  suspended: "This community is suspended, so the event was not saved.",
} as const;

const ERRORS = {
  title: "Event title is required. Add a title and try again.",
  titleLong: `Event title must be ${String(EVENT_TITLE_MAX)} characters or fewer.`,
  description: "Add a description.",
  descriptionLong: "The description must be 5,000 characters or fewer.",
  categories: "Add at least one category.",
  startDate: "Choose a start date.",
  startTime: "Choose a start time.",
  endDate: "Choose an end date.",
  endTime: "Choose an end time.",
  endBeforeStart: "The end date cannot be before the start date.",
  endTimeBeforeStart: "The end time must be after the start time.",
  address: "Enter the address.",
  city: "Enter the city.",
  state: "Enter the state.",
  postcode: "Enter the postcode.",
  textLong: `Use ${String(EVENT_TEXT_MAX)} characters or fewer.`,
  postcodeLong: `The postcode must be ${String(EVENT_POSTCODE_MAX)} characters or fewer.`,
  onlinePlatform: "Choose an online platform.",
  meetingLink: "Enter the meeting link.",
  linkHttps: "Enter an address that starts with https://",
  linkLong: "The address must be 2,048 characters or fewer",
  linkSpaces: "The address cannot contain spaces",
  linkCredentials: "Remove the user name and password from the address",
  capacity: "Enter a whole number from 1 to 100,000, or leave it blank.",
  publishAt: "Choose a publish date and time.",
} as const;

const STEPS = [
  { id: "info", label: "Event info", heading: "Event Information" },
  { id: "when", label: "Date & time", heading: "Date & Time" },
  { id: "where", label: "Location & links", heading: "Location & Links" },
  { id: "capacity", label: "Capacity & RSVP", heading: "Capacity & RSVP" },
  { id: "media", label: "Media", heading: "Media" },
  { id: "publish", label: "Publish settings", heading: "Publish Settings" },
] as const;
const LAST_STEP = STEPS.length - 1;
const MEDIA_STEP = LAST_STEP - 1;

const PLATFORMS = ["Zoom", "Microsoft Teams", "Google Meet", "Webex", "Other"];

/** The fields that can carry an error, in the order they are on the form, with their step. */
const FIELDS = [
  ["title", 0],
  ["description", 0],
  ["categories", 0],
  ["startDate", 1],
  ["startTime", 1],
  ["endDate", 1],
  ["endTime", 1],
  ["address", 2],
  ["city", 2],
  ["state", 2],
  ["postcode", 2],
  ["onlinePlatform", 2],
  ["meetingLink", 2],
  ["videoUrl", 2],
  ["capacity", 3],
  ["externalTicketingUrl", 3],
  ["publishAt", LAST_STEP],
] as const;

type FieldName = (typeof FIELDS)[number][0];
type FieldErrors = Partial<Record<FieldName, string>>;

interface Values {
  readonly title: string;
  readonly description: string;
  readonly categories: string[];
  readonly tags: string[];
  readonly startDate: string;
  readonly startTime: string;
  readonly endDate: string;
  readonly endTime: string;
  readonly locationType: EventLocationType;
  readonly address: string;
  readonly city: string;
  readonly state: string;
  readonly postcode: string;
  readonly onlinePlatform: string;
  readonly meetingLink: string;
  readonly videoUrl: string;
  readonly capacity: string;
  readonly externalTicketingUrl: string;
  readonly requireRsvp: boolean;
  readonly schedule: boolean;
  /** The value of the `datetime-local` control, in the viewer's zone. */
  readonly publishLocal: string;
}

const EMPTY: Values = {
  title: "",
  description: "",
  categories: [],
  tags: [],
  startDate: "",
  startTime: "",
  endDate: "",
  endTime: "",
  locationType: "physical",
  address: "",
  city: "",
  state: "",
  postcode: "",
  onlinePlatform: "",
  meetingLink: "",
  videoUrl: "",
  capacity: "",
  externalTicketingUrl: "",
  requireRsvp: true,
  schedule: false,
  publishLocal: "",
};

/** What the person last asked for: it decides which errors are shown. */
type Check =
  | { readonly kind: "step"; readonly step: number }
  | { readonly kind: "draft" }
  | { readonly kind: "publish" };

function length(value: string): number {
  return Array.from(value.trim()).length;
}

/** The wall clock of an instant in a time zone, as the value of a `datetime-local` control. */
function localInZone(instant: number, timeZone: string): string {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(new Date(instant));
  const part = (type: Intl.DateTimeFormatPartTypes) =>
    parts.find((found) => found.type === type)?.value ?? "";
  return `${part("year")}-${part("month")}-${part("day")}T${part("hour")}:${part("minute")}`;
}

/** The instant at which the clock in a time zone reads this `datetime-local` value. */
function instantInZone(local: string, timeZone: string): string | null {
  const wall = Date.parse(`${local}:00.000Z`);
  if (Number.isNaN(wall)) {
    return null;
  }
  const offset = (instant: number) =>
    Date.parse(`${localInZone(instant, timeZone)}:00.000Z`) - instant;
  // The offset at the first guess may be the other side of a daylight saving change: ask again.
  return new Date(wall - offset(wall - offset(wall))).toISOString();
}

function linkError(value: string): string | undefined {
  const link = value.trim();
  if (link === "") {
    return undefined;
  }
  if (!/^https:\/\//i.test(link)) {
    return ERRORS.linkHttps;
  }
  if (/\s/.test(link)) {
    return ERRORS.linkSpaces;
  }
  let url: URL;
  try {
    url = new URL(link);
  } catch {
    return ERRORS.linkHttps;
  }
  if (url.username !== "" || url.password !== "") {
    return ERRORS.linkCredentials;
  }
  return url.href.length > EVENT_LINK_MAX ? ERRORS.linkLong : undefined;
}

function capacityNumber(value: string): number | null | "invalid" {
  const text = value.trim();
  if (text === "") {
    return null;
  }
  const number = /^\d+$/.test(text) ? Number(text) : 0;
  return number >= 1 && number <= EVENT_CAPACITY_MAX ? number : "invalid";
}

const inPerson = (type: EventLocationType) => type !== "online";
const online = (type: EventLocationType) => type !== "physical";

/**
 * The same rules the service applies. A draft needs only a title; whatever else is filled in is
 * still checked. Publishing needs every required field.
 */
function validate(values: Values, publishing: boolean): FieldErrors {
  const errors: { -readonly [K in FieldName]?: string } = {};
  const required = (name: FieldName, value: string, message: string) => {
    if (publishing && value.trim() === "") {
      errors[name] = message;
    }
  };

  if (values.title.trim() === "") {
    errors.title = ERRORS.title;
  } else if (length(values.title) > EVENT_TITLE_MAX) {
    errors.title = ERRORS.titleLong;
  }
  required("description", values.description, ERRORS.description);
  if (length(values.description) > EVENT_DESCRIPTION_MAX) {
    errors.description = ERRORS.descriptionLong;
  }
  if (publishing && values.categories.length === 0) {
    errors.categories = ERRORS.categories;
  }

  required("startDate", values.startDate, ERRORS.startDate);
  required("startTime", values.startTime, ERRORS.startTime);
  required("endDate", values.endDate, ERRORS.endDate);
  required("endTime", values.endTime, ERRORS.endTime);
  if (values.startDate !== "" && values.endDate !== "") {
    if (values.endDate < values.startDate) {
      errors.endDate = ERRORS.endBeforeStart;
    } else if (
      values.endDate === values.startDate &&
      values.startTime !== "" &&
      values.endTime !== "" &&
      values.endTime <= values.startTime
    ) {
      errors.endTime = ERRORS.endTimeBeforeStart;
    }
  }

  if (inPerson(values.locationType)) {
    for (const name of ["address", "city", "state"] as const) {
      required(name, values[name], ERRORS[name]);
      if (length(values[name]) > EVENT_TEXT_MAX) {
        errors[name] = ERRORS.textLong;
      }
    }
    required("postcode", values.postcode, ERRORS.postcode);
    if (length(values.postcode) > EVENT_POSTCODE_MAX) {
      errors.postcode = ERRORS.postcodeLong;
    }
  }
  if (online(values.locationType)) {
    required("onlinePlatform", values.onlinePlatform, ERRORS.onlinePlatform);
    required("meetingLink", values.meetingLink, ERRORS.meetingLink);
    const meeting = linkError(values.meetingLink);
    if (meeting !== undefined) {
      errors.meetingLink = meeting;
    }
  }
  for (const name of ["videoUrl", "externalTicketingUrl"] as const) {
    const found = linkError(values[name]);
    if (found !== undefined) {
      errors[name] = found;
    }
  }
  if (capacityNumber(values.capacity) === "invalid") {
    errors.capacity = ERRORS.capacity;
  }
  if (publishing && values.schedule && values.publishLocal === "") {
    errors.publishAt = ERRORS.publishAt;
  }
  return errors;
}

function errorsFor(values: Values, check: Check | null): FieldErrors {
  if (check === null) {
    return {};
  }
  const all = validate(values, check.kind !== "draft");
  if (check.kind !== "step") {
    return all;
  }
  return Object.fromEntries(
    FIELDS.filter(([name, step]) => step === check.step && all[name] !== undefined).map(
      ([name]) => [name, all[name]],
    ),
  ) as FieldErrors;
}

function orNull(value: string): string | null {
  const text = value.trim();
  return text === "" ? null : text;
}

function valuesOf(detail: EventDetail, timeZone: string): Values {
  const scheduled = detail.status === "scheduled" && detail.publishAt !== null;
  return {
    title: detail.title,
    description: detail.description ?? "",
    categories: [...detail.categories],
    tags: [...detail.tags],
    startDate: detail.startDate ?? "",
    startTime: detail.startTime?.slice(0, 5) ?? "",
    endDate: detail.endDate ?? "",
    endTime: detail.endTime?.slice(0, 5) ?? "",
    locationType: detail.locationType,
    address: detail.address ?? "",
    city: detail.city ?? "",
    state: detail.state ?? "",
    postcode: detail.postcode ?? "",
    onlinePlatform: detail.onlinePlatform ?? "",
    meetingLink: detail.meetingLink ?? "",
    videoUrl: detail.videoUrl ?? "",
    capacity: detail.capacity === null ? "" : String(detail.capacity),
    externalTicketingUrl: detail.externalTicketingUrl ?? "",
    requireRsvp: detail.requireRsvp,
    schedule: scheduled,
    publishLocal: scheduled ? localInZone(Date.parse(detail.publishAt!), timeZone) : "",
  };
}

/** The publish time to send, if any: a kept schedule goes back exactly as it was read. */
function publishAtOf(
  values: Values,
  original: EventDetail | null,
  timeZone: string,
): string | null {
  if (!values.schedule) {
    return null;
  }
  const kept = original?.publishAt ?? null;
  if (kept !== null && localInZone(Date.parse(kept), timeZone) === values.publishLocal) {
    return kept;
  }
  return instantInZone(values.publishLocal, timeZone);
}

function inputOf(
  values: Values,
  action: "draft" | "publish",
  publishAt: string | null,
): EventInput {
  const here = inPerson(values.locationType);
  const there = online(values.locationType);
  const capacity = capacityNumber(values.capacity);
  return {
    title: values.title.trim(),
    description: orNull(values.description),
    categories: values.categories,
    tags: values.tags,
    startDate: orNull(values.startDate),
    startTime: orNull(values.startTime),
    endDate: orNull(values.endDate),
    endTime: orNull(values.endTime),
    locationType: values.locationType,
    address: here ? orNull(values.address) : null,
    city: here ? orNull(values.city) : null,
    state: here ? orNull(values.state) : null,
    postcode: here ? orNull(values.postcode) : null,
    onlinePlatform: there ? orNull(values.onlinePlatform) : null,
    meetingLink: there ? orNull(values.meetingLink) : null,
    capacity: capacity === "invalid" ? null : capacity,
    requireRsvp: values.requireRsvp,
    externalTicketingUrl: orNull(values.externalTicketingUrl),
    videoUrl: orNull(values.videoUrl),
    action,
    ...(publishAt !== null ? { publishAt } : {}),
  };
}

function saveFailure(outcome: Failure): string {
  if (outcome.kind === "unavailable") {
    return EVENT_MESSAGES.offline;
  }
  const refusal = announcementRefusal(outcome.error);
  if (refusal !== null) {
    return refusal;
  }
  if (outcome.error === "pictures_failed") {
    return TEXT.picturesFailed;
  }
  if (outcome.error === "picture_invalid") {
    return TEXT.pictureInvalid;
  }
  switch (outcome.status) {
    case 400:
      return TEXT.checkFields;
    case 402:
      return TEXT.readOnly;
    case 403:
      return TEXT.forbiddenSave;
    case 404:
      return EVENT_MESSAGES.gone;
    case 409:
      return outcome.error === "stale" ? EVENT_MESSAGES.stale : TEXT.saveFailed;
    case 423:
      return TEXT.suspended;
    default:
      return TEXT.saveFailed;
  }
}

type LoadState =
  | { readonly kind: "loading" }
  | { readonly kind: "ready" }
  | { readonly kind: "failed"; readonly message: string; readonly canRetry: boolean };

export interface EventFormProps {
  readonly communitySlug: string;
  /** The event to edit, or null to create one. */
  readonly editingId: string | null;
  /** `message` says what was saved, for the screen the person returns to. */
  readonly onSaved: (saved: EventDetail, message: string) => void;
  readonly onCancel: () => void;
  /** The zone the publish time is picked in. */
  readonly timeZone?: string;
}

export function EventForm({
  communitySlug,
  editingId,
  onSaved,
  onCancel,
  timeZone,
}: EventFormProps) {
  const zone = timeZone ?? browserTimeZone();
  const prefix = useId();
  const idOf = (name: string) => `${prefix}${name}`;
  const headingRef = useRef<HTMLHeadingElement>(null);

  const [load, setLoad] = useState<LoadState>(
    editingId === null ? { kind: "ready" } : { kind: "loading" },
  );
  const [attempt, setAttempt] = useState(0);
  const [original, setOriginal] = useState<EventDetail | null>(null);
  const [values, setValues] = useState<Values>(EMPTY);
  const [step, setStep] = useState(0);
  const [check, setCheck] = useState<Check | null>(null);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [capacityRefused, setCapacityRefused] = useState<string | null>(null);
  // Where focus goes after the next render: a field with an error, or the step's heading.
  const [focusOn, setFocusOn] = useState<
    | { readonly target: FieldName | "heading" | "box" }
    | { readonly target: "failed"; readonly key: string }
    | null
  >(null);

  const announcement = useAnnouncement({
    communitySlug,
    itemType: "event",
    itemId: editingId,
    stored: original?.announcement,
  });
  const { sendAsking, dialog } = useSendConfirm();
  const pictures = useEventPictures(communitySlug);
  const links = usePrivateLinks(async () => {
    if (editingId !== null) {
      const outcome = await getEvent(communitySlug, editingId, zone, () => mounted.current);
      if (outcome.kind === "ok") {
        pictures.relink(outcome.data);
      }
    }
  });

  const gens = useRef({ load: 0, write: 0 });
  const mounted = useRef(false);
  const startedKey = useRef<string | null>(null);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  function guard(kind: "load" | "write"): IsCurrent {
    const mine = ++gens.current[kind];
    return () => mounted.current && gens.current[kind] === mine;
  }

  // The edit form reads the event with `get`. One request for one event, also when React runs
  // this effect twice in development.
  useEffect(() => {
    if (editingId === null) {
      return;
    }
    const key = `${communitySlug}|${editingId}|${String(attempt)}`;
    if (startedKey.current === key) {
      return;
    }
    startedKey.current = key;
    setLoad({ kind: "loading" });
    const isCurrent = guard("load");
    void (async () => {
      const outcome = await getEvent(communitySlug, editingId, zone, isCurrent);
      if (outcome.kind === "stale") {
        return;
      }
      if (outcome.kind !== "ok") {
        setLoad({
          kind: "failed",
          message: failureText(outcome, TEXT.loadFailed),
          canRetry:
            outcome.kind === "unavailable" || (outcome.status !== 403 && outcome.status !== 404),
        });
        return;
      }
      setOriginal(outcome.data);
      setValues(valuesOf(outcome.data, zone));
      pictures.load(outcome.data);
      setLoad({ kind: "ready" });
    })();
  }, [communitySlug, editingId, attempt]);

  // The form opening moves focus to its heading.
  const ready = load.kind === "ready";
  useEffect(() => {
    if (ready) {
      headingRef.current?.focus();
    }
  }, [ready]);

  useEffect(() => {
    if (focusOn === null) {
      return;
    }
    if (focusOn.target === "heading") {
      headingRef.current?.focus();
    } else if (focusOn.target === "box") {
      document.getElementById(`${prefix}box`)?.focus();
    } else if (focusOn.target === "failed") {
      // A picture that can't be opened has no Try again, only its Remove or Dismiss.
      (
        document.querySelector<HTMLElement>(`[data-focus="${focusOn.key}:again"]`) ??
        document.querySelector<HTMLElement>(`[data-focus="${focusOn.key}:remove"]`)
      )?.focus();
    } else {
      document.getElementById(`${prefix}${focusOn.target}`)?.focus();
    }
  }, [focusOn, prefix]);

  function set<K extends keyof Values>(name: K, value: Values[K]) {
    setValues((current) => ({ ...current, [name]: value }));
    if (name === "capacity") {
      setCapacityRefused(null);
    }
  }

  function goTo(next: number) {
    setCheck(null);
    setStep(next);
    setFocusOn({ target: "heading" });
  }

  /** Shows the errors of this check and moves to the first one. True when there is none. */
  function passes(next: Check): boolean {
    const found = errorsFor(values, next);
    const first = FIELDS.find(([name]) => found[name] !== undefined);
    if (first === undefined) {
      return true;
    }
    setCheck(next);
    setStep(first[1]);
    setFocusOn({ target: first[0] });
    return false;
  }

  function next() {
    if (!pictures.uploading && passes({ kind: "step", step })) {
      goTo(step + 1);
    }
  }

  async function save(action: "draft" | "publish") {
    setSaveError(null);
    setCapacityRefused(null);
    if (pictures.uploading) {
      return;
    }
    if (!passes({ kind: action })) {
      return;
    }
    if (announcement.check() !== null) {
      setStep(LAST_STEP);
      return;
    }
    if (pictures.failed !== null) {
      setStep(MEDIA_STEP);
      setSaveError(TEXT.notUploaded);
      setFocusOn({ target: "failed", key: pictures.failed });
      return;
    }
    const confirming = action === "publish" && pictures.needsConfirm;
    // A support session has no box: the community's own people confirm and publish.
    if (confirming && (isSupportSession() || !pictures.ticked)) {
      refuseBox();
      return;
    }
    const publishAt = action === "publish" ? publishAtOf(values, original, zone) : null;
    const input = {
      ...inputOf(values, action, publishAt),
      ...pictures.changes(original),
      ...(confirming ? { noChildrenConfirmed: true as const } : {}),
      ...announcement.fields(),
    };
    const effect = {
      // An event that has ended is never emailed.
      goesLive:
        action === "publish" &&
        (values.endDate === "" || values.endDate >= localInZone(Date.now(), zone).slice(0, 10)),
      wasDue: original?.status === "scheduled",
      moved: original === null || publishAt !== original.publishAt,
    };
    const isCurrent = guard("write");
    setSaving(true);
    const sent = await sendAsking({
      title: input.title,
      ...announcement.asks(effect),
      send: (confirmed) => {
        const body = { ...input, ...confirmed };
        return original === null
          ? createEvent(communitySlug, zone, body, isCurrent)
          : updateEvent(communitySlug, zone, original.id, original.updatedAt, body, isCurrent);
      },
    });
    if (sent.kind !== "sent") {
      if (isCurrent()) {
        setSaving(false);
        setSaveError(sent.kind === "uncounted" ? sent.message : null);
      }
      return;
    }
    const { outcome } = sent;
    if (outcome.kind === "stale") {
      return;
    }
    setSaving(false);
    if (outcome.kind === "ok") {
      onSaved(
        outcome.data,
        action === "draft"
          ? TEXT.draftSaved
          : original !== null && original.status !== "draft"
            ? TEXT.saved
            : outcome.data.status === "scheduled"
              ? TEXT.scheduled
              : TEXT.published,
      );
      return;
    }
    if (
      outcome.kind === "failed" &&
      outcome.status === 409 &&
      outcome.error === "capacity_below_seats"
    ) {
      setCapacityRefused(
        `Capacity cannot be lower than the seats already taken (${String(
          original?.seatsTaken ?? 0,
        )}).`,
      );
      setStep(3);
      setFocusOn({ target: "capacity" });
      return;
    }
    if (outcome.kind === "failed" && outcome.error === "confirm_no_children") {
      pictures.tick(false);
      refuseBox();
      return;
    }
    if (outcome.kind === "failed" && outcome.error === "picture_invalid") {
      setStep(MEDIA_STEP);
    }
    setSaveError(saveFailure(outcome));
  }

  function refuseBox() {
    pictures.refuseBox();
    setStep(LAST_STEP);
    setFocusOn({ target: "box" });
  }

  if (load.kind === "loading") {
    return (
      <div role="status" aria-live="polite" className="text-sm text-muted-foreground">
        {TEXT.loading}
      </div>
    );
  }
  if (load.kind === "failed") {
    return (
      <div className="flex flex-col items-start gap-3">
        <Alert variant="warning">{load.message}</Alert>
        <div className="flex flex-wrap gap-2">
          {load.canRetry ? (
            <Button
              type="button"
              variant="outline"
              onClick={() => {
                setAttempt((current) => current + 1);
              }}
            >
              Retry
            </Button>
          ) : null}
          <Button type="button" variant="outline" onClick={onCancel}>
            Back to Events
          </Button>
        </div>
      </div>
    );
  }

  const errors = errorsFor(values, check);
  const capacityError = errors.capacity ?? capacityRefused ?? undefined;
  const errorProp = (message: string | undefined) =>
    message !== undefined ? { error: message } : {};
  const draftAllowed = original === null || original.status === "draft";
  const platforms =
    values.onlinePlatform !== "" && !PLATFORMS.includes(values.onlinePlatform)
      ? [...PLATFORMS, values.onlinePlatform]
      : PLATFORMS;

  const times = {
    startDate: orNull(values.startDate),
    startTime: orNull(values.startTime),
    endDate: orNull(values.endDate),
    endTime: orNull(values.endTime),
  };
  const days = formatEventDays(times);
  const clock = formatEventTimes(times);
  const summary = [
    { term: "Title", value: orNull(values.title) ?? "None" },
    {
      term: "Date",
      value: days === null ? "None" : clock === null ? days : `${days}, ${clock}`,
    },
    {
      term: "Location",
      value:
        eventPlace({
          locationType: values.locationType,
          address: orNull(values.address),
          onlinePlatform: orNull(values.onlinePlatform),
        }) ?? "None",
    },
    { term: "Capacity", value: orNull(values.capacity) ?? "Unlimited" },
    { term: "Tags", value: values.tags.length === 0 ? "None" : values.tags.join(", ") },
  ];

  function textField(
    name: "address" | "city" | "state" | "postcode",
    label: string,
    help?: string,
  ) {
    return (
      <Field label={label} {...(help !== undefined ? { help } : {})} {...errorProp(errors[name])}>
        <Input
          id={idOf(name)}
          value={values[name]}
          onChange={(event) => {
            set(name, event.target.value);
          }}
        />
      </Field>
    );
  }

  function linkField(
    name: "meetingLink" | "videoUrl" | "externalTicketingUrl",
    label: string,
    help?: string,
  ) {
    return (
      <Field label={label} {...(help !== undefined ? { help } : {})} {...errorProp(errors[name])}>
        <Input
          id={idOf(name)}
          type="url"
          autoComplete="off"
          value={values[name]}
          onChange={(event) => {
            set(name, event.target.value);
          }}
        />
      </Field>
    );
  }

  function moment(
    name: "startDate" | "startTime" | "endDate" | "endTime",
    label: string,
    type: "date" | "time",
  ) {
    return (
      <Field label={label} {...errorProp(errors[name])}>
        <Input
          id={idOf(name)}
          type={type}
          value={values[name]}
          onChange={(event) => {
            set(name, event.target.value);
          }}
        />
      </Field>
    );
  }

  function chips(name: "categories" | "tags", label: string, placeholder: string) {
    const error = name === "categories" ? errors.categories : undefined;
    const errorId = `${idOf(name)}-error`;
    return (
      <div className="grid gap-1">
        <ChipsInput
          id={idOf(name)}
          label={label}
          placeholder={placeholder}
          value={values[name]}
          onChange={(value) => {
            set(name, value);
          }}
          maxItems={EVENT_LIST_MAX}
          maxLength={EVENT_LIST_ITEM_MAX}
          invalid={error !== undefined}
          {...(error !== undefined ? { "aria-describedby": errorId } : {})}
        />
        {error !== undefined ? (
          <p id={errorId} className="m-0 text-sm leading-5 text-destructive-ink">
            {error}
          </p>
        ) : null}
      </div>
    );
  }

  const busyClasses =
    "aria-disabled:cursor-not-allowed aria-disabled:border-border aria-disabled:bg-muted aria-disabled:text-muted-foreground aria-disabled:hover:bg-muted";
  const current = STEPS[step]!;

  return (
    <form
      noValidate
      onSubmit={(event) => {
        event.preventDefault();
      }}
      className="flex flex-col gap-4"
    >
      <div>
        <Button type="button" variant="outline" onClick={onCancel}>
          Back to Events
        </Button>
      </div>
      <Stepper
        aria-label="Event form steps"
        steps={STEPS.map(({ id, label }, index) => ({ id, label, reachable: index < step }))}
        current={current.id}
        onStepClick={(id) => {
          goTo(STEPS.findIndex((entry) => entry.id === id));
        }}
      />
      {saveError && !(saveError === TEXT.notUploaded && pictures.failed === null) ? (
        <Alert variant="destructive">{saveError}</Alert>
      ) : null}

      <div className="grid gap-4 lg:grid-cols-[minmax(0,1fr)_18rem] lg:items-start">
        <Panel title={current.heading} headingRef={headingRef} headingTabIndex={-1}>
          {step === 0 ? (
            <>
              <Field label="Event title" {...errorProp(errors.title)}>
                <Input
                  id={idOf("title")}
                  value={values.title}
                  onChange={(event) => {
                    set("title", event.target.value);
                  }}
                />
              </Field>
              <Field label="Description" {...errorProp(errors.description)}>
                <Textarea
                  id={idOf("description")}
                  placeholder="Describe your event..."
                  rows={5}
                  value={values.description}
                  onChange={(event) => {
                    set("description", event.target.value);
                  }}
                />
              </Field>
              {chips("categories", "Categories", "Add a category")}
              {chips("tags", "Tags", "Add a tag")}
            </>
          ) : null}

          {step === 1 ? (
            <div className="grid gap-4 sm:grid-cols-2">
              {moment("startDate", "Start date", "date")}
              {moment("startTime", "Start time", "time")}
              {moment("endDate", "End date", "date")}
              {moment("endTime", "End time", "time")}
            </div>
          ) : null}

          {step === 2 ? (
            <>
              <RadioCards
                legend="Location type"
                name={idOf("locationType")}
                value={values.locationType}
                onChange={(value) => {
                  set("locationType", value as EventLocationType);
                }}
                options={Object.entries(LOCATION_LABELS).map(([value, label]) => ({
                  value,
                  label,
                }))}
              />
              {inPerson(values.locationType) ? (
                <>
                  {textField("address", "Address", TEXT.addressHint)}
                  <div className="grid gap-4 sm:grid-cols-3">
                    {textField("city", "City")}
                    {textField("state", "State")}
                    {textField("postcode", "Postcode")}
                  </div>
                </>
              ) : null}
              {online(values.locationType) ? (
                <>
                  <Field label="Online platform" {...errorProp(errors.onlinePlatform)}>
                    <Select
                      id={idOf("onlinePlatform")}
                      value={values.onlinePlatform}
                      onChange={(event) => {
                        set("onlinePlatform", event.target.value);
                      }}
                    >
                      <option value="">Choose a platform</option>
                      {platforms.map((platform) => (
                        <option key={platform} value={platform}>
                          {platform}
                        </option>
                      ))}
                    </Select>
                  </Field>
                  {linkField("meetingLink", "Meeting link", TEXT.meetingHint)}
                </>
              ) : null}
              {linkField("videoUrl", "Video link")}
            </>
          ) : null}

          {step === 3 ? (
            <>
              <Field label="Event capacity" help={TEXT.capacityHint} {...errorProp(capacityError)}>
                <Input
                  id={idOf("capacity")}
                  inputMode="numeric"
                  value={values.capacity}
                  onChange={(event) => {
                    set("capacity", event.target.value);
                  }}
                />
              </Field>
              {linkField("externalTicketingUrl", "External ticketing link")}
              <div className="grid justify-items-start gap-1">
                <Switch
                  label="Require RSVP"
                  aria-describedby={idOf("rsvpHint")}
                  checked={values.requireRsvp}
                  onChange={(event) => {
                    set("requireRsvp", event.target.checked);
                  }}
                />
                <p id={idOf("rsvpHint")} className="m-0 text-[13px] text-muted-foreground">
                  {TEXT.rsvpHint}
                </p>
              </div>
            </>
          ) : null}

          {step === MEDIA_STEP ? <PicturesStep pictures={pictures} links={links} /> : null}

          {step === LAST_STEP ? (
            <>
              <div className="grid justify-items-start gap-1">
                <Switch
                  label="Schedule publishing"
                  aria-describedby={idOf("scheduleHint")}
                  checked={values.schedule}
                  onChange={(event) => {
                    set("schedule", event.target.checked);
                  }}
                />
                <p id={idOf("scheduleHint")} className="m-0 text-[13px] text-muted-foreground">
                  {TEXT.scheduleHint}
                </p>
              </div>
              {values.schedule ? (
                <Field
                  label="Publish date and time"
                  help={TEXT.publishAtHint}
                  {...errorProp(errors.publishAt)}
                >
                  <Input
                    id={idOf("publishAt")}
                    type="datetime-local"
                    value={values.publishLocal}
                    onChange={(event) => {
                      set("publishLocal", event.target.value);
                    }}
                  />
                </Field>
              ) : null}
              {pictures.needsConfirm ? (
                <NoChildrenBox pictures={pictures} id={idOf("box")} />
              ) : null}
              {announcement.section}
            </>
          ) : null}

          <p role="status" className="m-0 text-[13px] text-muted-foreground empty:hidden">
            {pictures.uploading ? TEXT.uploading : ""}
          </p>
          <div className="flex flex-wrap gap-2">
            <Button
              type="button"
              variant="outline"
              disabled={step === 0}
              onClick={() => {
                goTo(step - 1);
              }}
            >
              Previous
            </Button>
            {draftAllowed ? (
              <Button
                type="button"
                variant="outline"
                disabled={saving || pictures.uploading}
                focusableWhenDisabled
                className={busyClasses}
                onClick={() => void save("draft")}
              >
                Save draft
              </Button>
            ) : null}
            {step < LAST_STEP ? (
              <Button
                key="next"
                type="button"
                disabled={pictures.uploading}
                focusableWhenDisabled
                className={busyClasses}
                onClick={next}
              >
                Next
              </Button>
            ) : (
              <Button
                key="publish"
                type="button"
                disabled={saving || pictures.uploading}
                focusableWhenDisabled
                className={busyClasses}
                onClick={() => void save("publish")}
              >
                {draftAllowed ? "Publish event" : "Save changes"}
              </Button>
            )}
          </div>
        </Panel>

        <div role="group" aria-label="Event Summary">
          <Panel title="Event Summary">
            <DescriptionList items={summary} stackOnLarge />
          </Panel>
        </div>
      </div>
      {dialog}
    </form>
  );
}
