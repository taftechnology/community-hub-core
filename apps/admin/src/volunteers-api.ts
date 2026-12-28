import {
  MAX_VOLUNTEER_DOCUMENTS_AT_ONCE,
  volunteersChecksAddResponse,
  volunteersChecksNumberResponse,
  volunteersChecksRemoveResponse,
  volunteersCreateResponse,
  volunteersDeleteResponse,
  volunteersDocumentsAddResponse,
  volunteersDocumentsListResponse,
  volunteersDocumentsRemoveResponse,
  volunteersListResponse,
  volunteersReadResponse,
  volunteersUpdateResponse,
  type VolunteersChecksAddBody,
  type VolunteersCreateBody,
  type VolunteersDocumentsAddBody,
  type VolunteersDocumentsListBody,
  type VolunteersDocumentsListResponse,
  type VolunteersListResponse,
  type VolunteersReadResponse,
  type VolunteersStatusBody,
  type VolunteersUpdateBody,
} from "@community-hub/contracts/volunteers";

import { postNoStore } from "./api";
import type { Failure, IsCurrent, Outcome } from "./events-api";
import { accepting, addDays, DOCUMENT_MAX_BYTES, MAX_FILE_NAME, send } from "./records-api";

export { MAX_VOLUNTEER_DOCUMENTS_AT_ONCE };

export type VolunteerRow = VolunteersListResponse["volunteers"][number];
export type VolunteersList = VolunteersListResponse;
export type VolunteerDetail = VolunteersReadResponse["volunteer"];
export type VolunteerCheck = VolunteerDetail["checks"][number];
export type VolunteerDocument = VolunteersReadResponse["documents"][number];
export type ListedVolunteerDocument = VolunteersDocumentsListResponse["documents"][number];
export type VolunteerStatus = VolunteerRow["status"];
export type CheckStanding = NonNullable<VolunteerRow["check"]>["status"];
export type CheckKind = VolunteerCheck["kind"];
export type CheckState = NonNullable<VolunteerCheck["state"]>;
export type CheckResult = VolunteerCheck["result"];
export type MinistryArea = VolunteerRow["ministryAreas"][number];

export const VOLUNTEER_PURPOSE = "volunteer_document";
export const VOLUNTEER_LIMIT = 1000;

export const STATUS_LABELS: Readonly<Record<VolunteerStatus, string>> = {
  pending_review: "Pending review",
  approved: "Approved",
  rejected: "Rejected",
  archived: "Archived",
};
export const STATUS_TONES = {
  pending_review: "warning",
  approved: "success",
  rejected: "danger",
  archived: "neutral",
} as const;

export const STANDING_LABELS: Readonly<Record<CheckStanding, string>> = {
  current: "Current",
  expiring: "Expiring soon",
  expired: "Expired",
  in_progress: "In progress",
  not_cleared: "Not cleared",
  not_checked: "Not checked",
};
export const STANDING_TONES = {
  current: "success",
  expiring: "warning",
  expired: "danger",
  in_progress: "info",
  not_cleared: "danger",
  not_checked: "neutral",
} as const;

export const AREA_LABELS: Readonly<Record<MinistryArea, string>> = {
  childrens_ministry: "Children's Ministry",
  youth_young_adults: "Youth/Young Adults",
  choir_music: "Choir/Music",
  pastoral_care: "Pastoral Care",
  hospitality: "Hospitality",
  finance: "Finance",
  safety: "Safety",
  facilities: "Facilities",
  other: "Other",
};
/** These two help children, so "Works with children" starts as Yes. */
export const CHILD_AREAS: readonly MinistryArea[] = ["childrens_ministry", "youth_young_adults"];

export const KIND_LABELS: Readonly<Record<CheckKind, string>> = {
  working_with_children: "Working With Children Check",
  blue_card: "Blue Card",
  ochre_card: "Ochre Card",
  vulnerable_people: "Working with Vulnerable People",
  police: "National Police Check",
  other: "Other",
};
export const RESULT_LABELS: Readonly<Record<CheckResult, string>> = {
  cleared: "Cleared",
  in_progress: "Application in progress",
  not_cleared: "Not cleared",
  not_found: "Not found",
};
/** A card named after one state starts with that state. The server pairs nothing. */
export const KIND_STATES: Partial<Record<CheckKind, CheckState>> = {
  blue_card: "QLD",
  ochre_card: "NT",
};

/** The official page of each state's service. No name, number or date is ever put in a link. */
export const STATE_PAGES: Readonly<Record<CheckState, string>> = {
  ACT: "https://www.accesscanberra.act.gov.au/business-and-work/working-with-vulnerable-people/wwvp-compliance-and-reporting",
  NSW: "https://www.service.nsw.gov.au/transaction/check-a-working-with-children-check-status",
  NT: "https://service.nt.gov.au/services/work-employment/working-with-children-clearance/check-validity",
  QLD: "https://www.qld.gov.au/jobs/blue-card/organisations/valid",
  SA: "https://www.sa.gov.au/topics/rights-and-law/rights-and-responsibilities/screening-checks/screening-wwcc/for-organisations",
  TAS: "https://www.justice.tas.gov.au/rwvp/check-a-registration",
  VIC: "https://www.service.vic.gov.au/services/working-with-children-check-status-checker/home",
  WA: "https://www.workingwithchildren.wa.gov.au/card-validation",
};
export const POLICE_PAGE = "https://www.afp.gov.au/our-services/national-police-checks";

export const MESSAGES = {
  offline: "You seem to be offline. Check your connection and try again.",
  invalid: "Check what you entered and try again.",
  readOnly: "Read-only until billing is settled.",
  forbidden: "You do not have permission to do that.",
  gone: "This volunteer no longer exists.",
  checkGone: "This check no longer exists.",
  documentGone: "This document no longer exists.",
  cannotAdd:
    "This person can't be added with that name, email and phone. Check them in All Contacts, or ask someone who manages contacts.",
  alreadyVolunteer: "This person is already a volunteer.",
  underAge: "Volunteers must be 18 or over. A person under 18 can't be added here.",
  needsCheck: "Record a cleared, current check for work with children first.",
  contactGone:
    "This volunteer's contact has been deleted, so nothing can be changed. You can delete the volunteer.",
  conflict: "Someone else changed this volunteer.",
  invalidStatus: "The status has already changed. Check it and try again.",
  volunteerLimit:
    "Your community has 1,000 volunteers, which is the most it can hold. Delete one you no longer need.",
  documentLimit: "A volunteer holds up to 20 documents. Remove one to add another.",
  fileInUse: "One of these files is already on a volunteer. Choose the files again.",
  notReady: "The upload did not finish. Choose the files again.",
  suspended: "This community is suspended, so nothing was changed.",
} as const;

const CODE_WORDS: Readonly<Record<string, string>> = {
  cannot_add: MESSAGES.cannotAdd,
  already_volunteer: MESSAGES.alreadyVolunteer,
  under_age: MESSAGES.underAge,
  needs_check: MESSAGES.needsCheck,
  contact_gone: MESSAGES.contactGone,
  conflict: MESSAGES.conflict,
  invalid_status: MESSAGES.invalidStatus,
  file_in_use: MESSAGES.fileInUse,
};

/** The words for an answer that was not a success; `fallback` is for any other failure. */
export function failureText(
  outcome: Failure,
  fallback: string,
  words: { readonly gone?: string; readonly limit?: string } = {},
): string {
  if (outcome.kind === "unavailable") {
    return MESSAGES.offline;
  }
  switch (outcome.status) {
    case 400:
      return MESSAGES.invalid;
    case 402:
      return MESSAGES.readOnly;
    case 403:
      return MESSAGES.forbidden;
    case 404:
      return words.gone ?? MESSAGES.gone;
    case 409:
      if (outcome.error === "limit_reached") {
        return words.limit ?? MESSAGES.volunteerLimit;
      }
      // An answer with no code is a document whose upload is not ready.
      return outcome.error === null ? MESSAGES.notReady : (CODE_WORDS[outcome.error] ?? fallback);
    case 423:
      return MESSAGES.suspended;
    default:
      return fallback;
  }
}

function call<T>(
  path: string,
  body: object,
  schema: Parameters<typeof accepting<T>>[0],
  isCurrent: IsCurrent,
): Promise<Outcome<T>> {
  return send(`/v1/volunteers/${path}`, body, accepting(schema), isCurrent);
}

export const listVolunteers = (communitySlug: string, isCurrent: IsCurrent) =>
  call("list", { communitySlug }, volunteersListResponse, isCurrent);

export const readVolunteer = (communitySlug: string, id: string, isCurrent: IsCurrent) =>
  call("read", { communitySlug, id }, volunteersReadResponse, isCurrent);

export const createVolunteer = (body: VolunteersCreateBody, isCurrent: IsCurrent) =>
  call("create", body, volunteersCreateResponse, isCurrent);

export const updateVolunteer = (body: VolunteersUpdateBody, isCurrent: IsCurrent) =>
  call("update", body, volunteersUpdateResponse, isCurrent);

export const setStatus = (body: VolunteersStatusBody, isCurrent: IsCurrent) =>
  call("status", body, volunteersUpdateResponse, isCurrent);

export const deleteVolunteer = (communitySlug: string, id: string, isCurrent: IsCurrent) =>
  call("delete", { communitySlug, id }, volunteersDeleteResponse, isCurrent);

export const setIdentityChecked = (
  communitySlug: string,
  id: string,
  checked: boolean,
  isCurrent: IsCurrent,
) => call("identity-checked", { communitySlug, id, checked }, volunteersUpdateResponse, isCurrent);

export const addCheck = (body: VolunteersChecksAddBody, isCurrent: IsCurrent) =>
  call("checks/add", body, volunteersChecksAddResponse, isCurrent);

export const removeCheck = (communitySlug: string, id: string, isCurrent: IsCurrent) =>
  call("checks/remove", { communitySlug, id }, volunteersChecksRemoveResponse, isCurrent);

/** One number. A POST nothing may store; the caller keeps it on the screen only. */
export const viewNumber = (communitySlug: string, id: string, isCurrent: IsCurrent) =>
  send(
    "/v1/volunteers/checks/number",
    { communitySlug, id },
    accepting(volunteersChecksNumberResponse),
    isCurrent,
    postNoStore,
  );

export const listDocuments = (
  communitySlug: string,
  filters: Pick<VolunteersDocumentsListBody, "search" | "cursor">,
  isCurrent: IsCurrent,
) =>
  call("documents/list", { communitySlug, ...filters }, volunteersDocumentsListResponse, isCurrent);

export const addDocuments = (body: VolunteersDocumentsAddBody, isCurrent: IsCurrent) =>
  call("documents/add", body, volunteersDocumentsAddResponse, isCurrent);

export const removeDocument = (communitySlug: string, id: string, isCurrent: IsCurrent) =>
  call("documents/remove", { communitySlug, id }, volunteersDocumentsRemoveResponse, isCurrent);

/** A document's link. A POST nothing may store; the caller opens it once and drops it. */
export const openDocument = (communitySlug: string, id: string, isCurrent: IsCurrent) =>
  send(
    "/v1/volunteers/documents/open",
    { communitySlug, id },
    (value) => {
      const url = (value as { url?: unknown } | null)?.url;
      return typeof url === "string" ? { url } : null;
    },
    isCurrent,
    postNoStore,
  );

export const FILE_REASONS = {
  type: "Only PDF, JPEG and PNG files can be added.",
  size: "The file is larger than 10 MB.",
  empty: "The file is empty.",
  name: "The file name is longer than 255 characters.",
} as const;

const TYPES = ["application/pdf", "image/jpeg", "image/png"];

/** Checked in the browser first, so a wrong file never reaches the API. The server checks again. */
export function refusalOf(file: File): string | null {
  if (!TYPES.includes(file.type)) {
    return FILE_REASONS.type;
  }
  if (file.size <= 0) {
    return FILE_REASONS.empty;
  }
  if (file.size > DOCUMENT_MAX_BYTES) {
    return FILE_REASONS.size;
  }
  return [...file.name.replace(/\p{Cc}/gu, "").trim()].length > MAX_FILE_NAME
    ? FILE_REASONS.name
    : null;
}

export const ADDED_FILTERS = [
  { value: "last30", label: "Last 30 Days" },
  { value: "last3months", label: "Last 3 Months" },
  { value: "year", label: "This Year" },
] as const;
export type AddedFilter = (typeof ADDED_FILTERS)[number]["value"] | "";

/** The same day `months` before; the last day of that month when it has no such day. */
function monthsBefore(day: string, months: number): string {
  const [year, month, date] = day.split("-").map(Number) as [number, number, number];
  const last = new Date(Date.UTC(year, month - months, 0)).getUTCDate();
  return new Date(Date.UTC(year, month - 1 - months, Math.min(date, last)))
    .toISOString()
    .slice(0, 10);
}

/** `added` and `today` are calendar days of the community. */
export function matchesAddedFilter(added: string, filter: AddedFilter, today: string): boolean {
  switch (filter) {
    case "last30":
      return added >= addDays(today, -30);
    case "last3months":
      return added >= monthsBefore(today, 3);
    case "year":
      return added.slice(0, 4) === today.slice(0, 4);
    default:
      return true;
  }
}

/** An approved volunteer who works with children and has no current check that covers it. */
export const notCleared = (row: VolunteerRow): boolean =>
  row.status === "approved" &&
  row.worksWithChildren &&
  row.check?.status !== "current" &&
  row.check?.status !== "expiring";
