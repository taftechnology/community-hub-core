import {
  membershipsAttentionListResponse,
  membershipsAttentionRemoveResponse,
  membershipsAttentionResolveResponse,
  membershipsCreateResponse,
  membershipsDeleteResponse,
  membershipsEmailsListResponse,
  membershipsEmailsRemoveResponse,
  membershipsListResponse,
  membershipsPaymentsCancelRepeatResponse,
  membershipsPaymentsRefundResponse,
  membershipsPaymentsResendReceiptResponse,
  membershipsPlansCreateResponse,
  membershipsPlansDeleteResponse,
  membershipsPlansListResponse,
  membershipsPlansUpdateResponse,
  membershipsQuoteResponse,
  membershipsReadResponse,
  membershipsRenewResponse,
  membershipsSettingsSaveResponse,
  membershipsTemplatesListResponse,
  membershipsTemplatesSaveResponse,
  membershipsTemplatesTestResponse,
  membershipsUpdateResponse,
  type MembershipsAttentionListResponse,
  type MembershipsCreateBody,
  type MembershipsEmailsListResponse,
  type MembershipsListBody,
  type MembershipsListResponse,
  type MembershipsPlansCreateBody,
  type MembershipsPlansListResponse,
  type MembershipsPlansUpdateBody,
  type MembershipsQuoteBody,
  type MembershipsQuoteResponse,
  type MembershipsReadResponse,
  type MembershipsRenewBody,
  type MembershipsStatusBody,
  type MembershipsTemplatesListResponse,
  type MembershipsUpdateBody,
} from "@community-hub/contracts/memberships";

import { post } from "./api";
import type { Failure, IsCurrent, Outcome } from "./events-api";
import type { Outcome as PaymentOutcome } from "./giving/api";
import { accepting, send } from "./records-api";

export type MembershipList = MembershipsListResponse;
export type MemberRow = MembershipsListResponse["memberships"][number];
export type MemberDetail = MembershipsReadResponse["membership"];
export type MemberTerm = MemberDetail["terms"][number];
export type Plan = MembershipsPlansListResponse["plans"][number];
export type MembershipSettings = MembershipsPlansListResponse["settings"];
export type Quote = MembershipsQuoteResponse;
export type MemberState = MemberRow["status"];
export type PlanType = Plan["type"];
export type EmailLog = MembershipsEmailsListResponse;
export type EmailLine = EmailLog["emails"][number];
export type Template = MembershipsTemplatesListResponse["templates"][number];
export type EmailKind = Template["kind"];
export type AttentionRequest = MembershipsAttentionListResponse["requests"][number];
export type TermPayment = NonNullable<MemberTerm["payment"]>;
export type Repeat = NonNullable<MemberDetail["repeat"]>;

export const PLAN_LIMIT = 50;
/** A$100,000. */
export const MAX_PRICE_CENTS = 10_000_000;
export const MAX_NOTES = 2000;
export const MAX_SEARCH = 100;
export const MAX_SUBJECT = 150;
export const MAX_TEXT = 10_000;

export const STATE_LABELS: Readonly<Record<MemberState, string>> = {
  pending: "Pending",
  active: "Active",
  expired: "Expired",
  inactive: "Inactive",
};
export const STATE_TONES = {
  pending: "warning",
  active: "success",
  expired: "danger",
  inactive: "neutral",
} as const;
export const TYPE_LABELS: Readonly<Record<PlanType, string>> = {
  monthly: "Monthly",
  annual: "Annual",
};
export const PLAN_STATUS_LABELS = { draft: "Draft", published: "Published" } as const;

export const KIND_LABELS: Readonly<Record<EmailKind, string>> = {
  welcome: "Welcome",
  renewal: "Renewal",
  expired: "Expired",
};
export const EMAIL_STATUS_LABELS: Readonly<Record<EmailLine["status"], string>> = {
  waiting: "Waiting",
  sent: "Sent",
  failed: "Failed",
  not_sent: "Not sent",
};
export const EMAIL_STATUS_TONES = {
  waiting: "info",
  sent: "success",
  failed: "danger",
  not_sent: "neutral",
} as const;
export const REASON_WORDS: Readonly<Record<NonNullable<EmailLine["reason"]>, string>> = {
  no_address: "No email address",
  contact_unavailable: "Contact is inactive or deleted",
  switched_off: "Switched off",
  too_late: "Too late",
};

// The words of an email as the service reads and counts them: a subject is one line, and a text
// keeps its line breaks and loses every other control character.
export const templateSubject = (value: string) => value.replace(/[\s\p{Cc}]+/gu, " ").trim();
export const templateText = (value: string) =>
  value
    .replace(/\r\n?/g, "\n")
    .replace(/(?!\n)\p{Cc}/gu, " ")
    .trim();

export const MESSAGES = {
  offline: "You seem to be offline. Check your connection and try again.",
  invalid: "Check what you entered and try again.",
  readOnly: "Read-only until billing is settled.",
  forbidden: "You do not have permission to do that.",
  gone: "This membership no longer exists.",
  planGone: "This plan no longer exists.",
  conflict: "Someone else changed this membership.",
  planConflict: "Someone else changed this plan.",
  planLimit:
    "Your community has 50 plans, which is the most it can hold. Delete one you no longer need.",
  nameTaken: "Another plan already has this name.",
  contactGone: "This contact can't be a member. Check the contact in All Contacts.",
  alreadyMember: "This person already has this membership. Renew it instead.",
  planUnavailable: "This plan can't be chosen now. Choose another plan.",
  invalidStatus: "The status has already changed. Check it and try again.",
  termEnded: "This membership has ended, so it can't be activated. Renew it instead.",
  termNotStarted:
    "This membership already has a term that hasn't started, so it can't be renewed yet.",
  overlaps: "The start date is inside an earlier term. Choose a later date.",
  tooFarAhead: "Choose a start date no more than a year ahead.",
  suspended: "This community is suspended, so nothing was changed.",
  stopUnconfirmed:
    "We couldn't confirm that the payments have stopped, so nothing was changed. Try again in a few minutes.",
  requestChanged: "This request has changed. The list has been loaded again.",
} as const;

const CODE_WORDS: Readonly<Record<string, string>> = {
  conflict: MESSAGES.conflict,
  limit_reached: MESSAGES.planLimit,
  name_taken: MESSAGES.nameTaken,
  contact_gone: MESSAGES.contactGone,
  already_member: MESSAGES.alreadyMember,
  plan_unavailable: MESSAGES.planUnavailable,
  invalid_status: MESSAGES.invalidStatus,
  term_ended: MESSAGES.termEnded,
  term_not_started: MESSAGES.termNotStarted,
  overlaps_term: MESSAGES.overlaps,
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
      return (outcome.error === null ? undefined : CODE_WORDS[outcome.error]) ?? fallback;
    case 423:
      return MESSAGES.suspended;
    default:
      return fallback;
  }
}

/** Cents as "A$1,200.50". The dollars and the cents are whole numbers: no sum uses a fraction. */
export function formatMoney(cents: number): string {
  const rest = cents % 100;
  const dollars = (cents - rest) / 100;
  return `A$${dollars.toLocaleString("en-AU")}.${String(rest).padStart(2, "0")}`;
}

/** Cents as a person would type them: "120" or "120.50". */
export function centsToInput(cents: number): string {
  const rest = cents % 100;
  const dollars = String((cents - rest) / 100);
  return rest === 0 ? dollars : `${dollars}.${String(rest).padStart(2, "0")}`;
}

/** "120", "120.50", "A$1,200" as cents, or null when it is not an amount of money. */
export function parseMoney(text: string): number | null {
  const match = /^(?:A?\$)?\s*(\d{1,3}(?:,\d{3})+|\d+)(?:\.(\d{1,2}))?$/.exec(text.trim());
  if (match === null) {
    return null;
  }
  const dollars = Number((match[1] as string).replaceAll(",", ""));
  return dollars * 100 + Number((match[2] ?? "").padEnd(2, "0"));
}

export const priceText = (cents: number, type: PlanType) =>
  `${formatMoney(cents)} ${type === "monthly" ? "a month" : "a year"}`;

function call<T>(
  path: string,
  body: object,
  schema: Parameters<typeof accepting<T>>[0],
  isCurrent: IsCurrent,
): Promise<Outcome<T>> {
  return send(`/v1/memberships/${path}`, body, accepting(schema), isCurrent);
}

export const listMembers = (body: MembershipsListBody, isCurrent: IsCurrent) =>
  call("list", body, membershipsListResponse, isCurrent);

export const readMember = (communitySlug: string, id: string, isCurrent: IsCurrent) =>
  call("read", { communitySlug, id }, membershipsReadResponse, isCurrent);

export const quote = (body: MembershipsQuoteBody, isCurrent: IsCurrent) =>
  call("quote", body, membershipsQuoteResponse, isCurrent);

export const createMember = (body: MembershipsCreateBody, isCurrent: IsCurrent) =>
  call("create", body, membershipsCreateResponse, isCurrent);

export const updateMember = (body: MembershipsUpdateBody, isCurrent: IsCurrent) =>
  call("update", body, membershipsUpdateResponse, isCurrent);

export const renewMember = (body: MembershipsRenewBody, isCurrent: IsCurrent) =>
  call("renew", body, membershipsRenewResponse, isCurrent);

export const setMemberStatus = (body: MembershipsStatusBody, isCurrent: IsCurrent) =>
  call("status", body, membershipsUpdateResponse, isCurrent);

export const deleteMember = (communitySlug: string, id: string, isCurrent: IsCurrent) =>
  call("delete", { communitySlug, id }, membershipsDeleteResponse, isCurrent);

export const listPlans = (communitySlug: string, isCurrent: IsCurrent) =>
  call("plans/list", { communitySlug }, membershipsPlansListResponse, isCurrent);

export const createPlan = (body: MembershipsPlansCreateBody, isCurrent: IsCurrent) =>
  call("plans/create", body, membershipsPlansCreateResponse, isCurrent);

export const updatePlan = (body: MembershipsPlansUpdateBody, isCurrent: IsCurrent) =>
  call("plans/update", body, membershipsPlansUpdateResponse, isCurrent);

export const deletePlan = (communitySlug: string, id: string, isCurrent: IsCurrent) =>
  call("plans/delete", { communitySlug, id }, membershipsPlansDeleteResponse, isCurrent);

export const listEmails = (
  communitySlug: string,
  cursor: string | undefined,
  isCurrent: IsCurrent,
) =>
  call(
    "emails/list",
    { communitySlug, ...(cursor === undefined ? {} : { cursor }) },
    membershipsEmailsListResponse,
    isCurrent,
  );

export const removeEmails = (communitySlug: string, ids: readonly string[], isCurrent: IsCurrent) =>
  call("emails/remove", { communitySlug, ids }, membershipsEmailsRemoveResponse, isCurrent);

export const listTemplates = (communitySlug: string, isCurrent: IsCurrent) =>
  call("templates/list", { communitySlug }, membershipsTemplatesListResponse, isCurrent);

/** The `{{…}}` a 422 names, or none. */
async function namedFillIns(response: Response): Promise<string[]> {
  try {
    const { fillIns } = (await response.json()) as { fillIns?: unknown };
    return Array.isArray(fillIns) ? fillIns.filter((name) => typeof name === "string") : [];
  } catch {
    return [];
  }
}

export async function saveTemplate(
  body: Template & { readonly communitySlug: string },
  isCurrent: IsCurrent,
) {
  let fillIns: readonly string[] = [];
  const outcome = await send(
    "/v1/memberships/templates/save",
    body,
    accepting(membershipsTemplatesSaveResponse),
    isCurrent,
    async (path, sent) => {
      const response = await post(path, sent);
      if (response !== "unavailable" && response.status === 422) {
        fillIns = await namedFillIns(response.clone());
      }
      return response;
    },
  );
  return { outcome, fillIns };
}

export const sendTestEmail = (communitySlug: string, kind: EmailKind, isCurrent: IsCurrent) =>
  call("templates/test", { communitySlug, kind }, membershipsTemplatesTestResponse, isCurrent);

export const listAttention = (
  communitySlug: string,
  cursor: string | undefined,
  isCurrent: IsCurrent,
) =>
  call(
    "attention/list",
    { communitySlug, ...(cursor === undefined ? {} : { cursor }) },
    membershipsAttentionListResponse,
    isCurrent,
  );

export const resolveRequest = (
  communitySlug: string,
  id: string,
  personId: string,
  isCurrent: IsCurrent,
) =>
  call(
    "attention/resolve",
    { communitySlug, id, personId },
    membershipsAttentionResolveResponse,
    isCurrent,
  );

export const removeRequest = (communitySlug: string, id: string, isCurrent: IsCurrent) =>
  call("attention/remove", { communitySlug, id }, membershipsAttentionRemoveResponse, isCurrent);

export const savePricesIncludeGst = (
  communitySlug: string,
  pricesIncludeGst: boolean,
  isCurrent: IsCurrent,
) =>
  call(
    "settings/save",
    { communitySlug, pricesIncludeGst },
    membershipsSettingsSaveResponse,
    isCurrent,
  );

// The payment routes refuse as Giving's do, with `error`, and membership's own refusals say
// `code`. Both are read, so that no reason is lost.
async function paymentCall<T>(
  path: string,
  body: Record<string, unknown>,
  schema: { safeParse(data: unknown): { success: true; data: T } | { success: false } },
): Promise<PaymentOutcome<T>> {
  const response = await post(`/v1/memberships/payments/${path}`, body);
  if (response === "unavailable") {
    return { kind: "unavailable" };
  }
  let answer: unknown = null;
  try {
    answer = await response.json();
  } catch {
    // An empty refusal: the status says it.
  }
  if (response.status !== 200) {
    const { error, code } = (answer ?? {}) as { error?: unknown; code?: unknown };
    const reason = typeof error === "string" ? error : typeof code === "string" ? code : null;
    return { kind: "failed", status: response.status, error: reason };
  }
  const parsed = schema.safeParse(answer);
  return parsed.success
    ? { kind: "ok", data: parsed.data }
    : { kind: "failed", status: 200, error: "unexpected_response" };
}

export const refundPayment = (communitySlug: string, id: string, amountCents: number | null) =>
  paymentCall(
    "refund",
    // No amount: all that is left.
    { communitySlug, id, ...(amountCents === null ? {} : { amountCents }) },
    membershipsPaymentsRefundResponse,
  );

export const cancelRepeating = (communitySlug: string, membershipId: string) =>
  paymentCall(
    "cancel-repeat",
    { communitySlug, id: membershipId },
    membershipsPaymentsCancelRepeatResponse,
  );

export const resendReceipt = (communitySlug: string, id: string) =>
  paymentCall("resend-receipt", { communitySlug, id }, membershipsPaymentsResendReceiptResponse);
