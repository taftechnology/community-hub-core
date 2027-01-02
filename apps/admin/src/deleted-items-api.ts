import { deletedItemsListResponse } from "@community-hub/contracts/deleted-items";

import { post } from "./api";

// The Deleted lists of the six screens (ADR 0056): the calls, and the words for when things go.

export type DeletedKind = "notices" | "bulletins" | "events" | "records" | "volunteers" | "forms";

const BASES: Record<DeletedKind, string> = {
  notices: "/v1/engagement/notices",
  bulletins: "/v1/engagement/bulletins",
  events: "/v1/engagement/events",
  records: "/v1/records",
  volunteers: "/v1/volunteers",
  forms: "/v1/forms",
};

export interface DeletedItem {
  readonly id: string;
  readonly title: string;
  readonly deletedBy: string;
  readonly deletedAt: string;
  readonly purgeAfter: string;
}

// The server keeps a deleted item for 720 hours, whatever the calendar or the clocks do meanwhile.
const PURGE_AFTER_HOURS = 720;

const format = (timeZone: string, instant: number, withTime: boolean) =>
  new Intl.DateTimeFormat("en-AU", {
    timeZone,
    day: "numeric",
    month: "short",
    year: "numeric",
    ...(withTime ? { hour: "numeric", minute: "2-digit" } : {}),
  })
    .format(instant)
    .replace(/[   ]/g, " ");

export const deletedDay = (timeZone: string, iso: string) =>
  format(timeZone, Date.parse(iso), false);

export const deletedMoment = (timeZone: string, iso: string) =>
  format(timeZone, Date.parse(iso), true);

/** The day something deleted now goes for good. */
export const purgeDay = (timeZone: string, now: number = Date.now()) =>
  format(timeZone, now + PURGE_AFTER_HOURS * 3_600_000, false);

/** What every delete question says. `they` is for several items, and for a person. */
export const keptUntil = (timeZone: string, they = false) =>
  they
    ? `They are hidden now and can be restored until ${purgeDay(timeZone)}. Then they are deleted for good.`
    : `It is hidden now and can be restored until ${purgeDay(timeZone)}. Then it is deleted for good.`;

export interface DeletedFailure {
  readonly kind: "failed";
  /** 0 when there was no answer at all. */
  readonly status: number;
  readonly error: string | null;
}

export type DeletedOutcome<T> = { readonly kind: "ok"; readonly data: T } | DeletedFailure;

async function answer(
  response: Response | "unavailable",
): Promise<{ status: number; body: unknown }> {
  if (response === "unavailable") {
    return { status: 0, body: null };
  }
  let body: unknown = null;
  try {
    body = await response.json();
  } catch {
    body = null;
  }
  return { status: response.status, body };
}

const failed = (status: number, body: unknown): DeletedFailure => {
  const error =
    typeof body === "object" && body !== null ? (body as Record<string, unknown>).error : null;
  return { kind: "failed", status, error: typeof error === "string" ? error : null };
};

export async function listDeletedItems(
  kind: DeletedKind,
  communitySlug: string,
  cursor: string | null,
): Promise<DeletedOutcome<{ items: readonly DeletedItem[]; nextCursor: string | null }>> {
  const { status, body } = await answer(
    await post(`${BASES[kind]}/deleted/list`, {
      communitySlug,
      ...(cursor === null ? {} : { cursor }),
    }),
  );
  const parsed = status === 200 ? deletedItemsListResponse.safeParse(body) : null;
  return parsed?.success === true ? { kind: "ok", data: parsed.data } : failed(status, body);
}

export async function actOnDeletedItem(
  kind: DeletedKind,
  action: "restore" | "delete-now",
  communitySlug: string,
  id: string,
): Promise<DeletedOutcome<null>> {
  const { status, body } = await answer(
    await post(`${BASES[kind]}/${action}`, { communitySlug, id }),
  );
  return status === 204 ? { kind: "ok", data: null } : failed(status, body);
}
