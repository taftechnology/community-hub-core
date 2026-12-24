import type {
  AnnouncementListSwitch,
  AnnouncementSetting,
  AnnouncementState,
} from "@community-hub/contracts/announcements";
import type { Confirmations } from "./announcement-confirm";
import { post } from "./api";

export const BULLETIN_TITLE_MAX = 255;
export const BULLETIN_HTML_MAX = 100_000;

export type BulletinKind = "pdf" | "text";
export type BulletinStatus = "draft" | "scheduled" | "published" | "archived";

export interface BulletinRow {
  readonly id: string;
  readonly title: string;
  readonly kind: BulletinKind;
  readonly status: BulletinStatus;
  readonly publishDate: string;
  readonly publishAt: string | null;
  readonly publishedAt: string | null;
  readonly views: number;
  readonly downloads: number;
  readonly author: string;
  readonly createdAt: string;
  /** List rows: enough for the list's switch to know whether to ask. */
  readonly emailSwitch?: AnnouncementListSwitch;
  readonly pushSwitch?: AnnouncementListSwitch;
}

export interface BulletinDetail extends BulletinRow {
  readonly html: string | null;
  readonly fileId: string | null;
  readonly announcement?: AnnouncementState;
}

export interface BulletinStats {
  readonly total: number;
  readonly published: number;
  readonly draft: number;
  readonly views: number;
  readonly downloads: number;
}

export interface BulletinsList {
  readonly bulletins: readonly BulletinRow[];
  readonly stats: BulletinStats;
}

export interface SaveInput {
  readonly id?: string;
  readonly title: string;
  readonly kind: BulletinKind;
  readonly html?: string;
  readonly fileId?: string;
  readonly status: "draft" | "publish" | "archived";
  readonly publishAt?: string;
  readonly publishDate?: string;
  readonly announcement?: AnnouncementSetting;
  readonly emailConfirmed?: boolean;
  readonly pushConfirmed?: boolean;
}

/** What a call came to. `failed` carries the HTTP status and the API's error code, if any. */
export type Outcome<T> =
  | { readonly kind: "ok"; readonly data: T }
  | { readonly kind: "failed"; readonly status: number; readonly error: string | null }
  | { readonly kind: "unavailable" };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function isRow(value: unknown): value is BulletinRow {
  return (
    isRecord(value) &&
    typeof value.id === "string" &&
    typeof value.title === "string" &&
    (value.kind === "pdf" || value.kind === "text") &&
    typeof value.status === "string" &&
    typeof value.publishDate === "string" &&
    typeof value.views === "number" &&
    typeof value.downloads === "number" &&
    typeof value.author === "string"
  );
}

function isDetail(value: unknown): value is BulletinDetail {
  return isRow(value) && "html" in value && "fileId" in value;
}

function isStats(value: unknown): value is BulletinStats {
  return (
    isRecord(value) &&
    typeof value.total === "number" &&
    typeof value.published === "number" &&
    typeof value.draft === "number" &&
    typeof value.views === "number" &&
    typeof value.downloads === "number"
  );
}

function isList(value: unknown): value is BulletinsList {
  return (
    isRecord(value) &&
    Array.isArray(value.bulletins) &&
    value.bulletins.every(isRow) &&
    isStats(value.stats)
  );
}

function isUrl(value: unknown): value is { url: string } {
  return isRecord(value) && typeof value.url === "string";
}

async function call<T>(
  path: string,
  body: Record<string, unknown>,
  accept: (value: unknown) => value is T,
): Promise<Outcome<T>> {
  const response = await post(`/v1/engagement/bulletins/${path}`, body);
  if (response === "unavailable") {
    return { kind: "unavailable" };
  }
  let parsed: unknown = null;
  try {
    parsed = await response.json();
  } catch {
    parsed = null;
  }
  if (response.status !== 200) {
    const error = isRecord(parsed) && typeof parsed.error === "string" ? parsed.error : null;
    return { kind: "failed", status: response.status, error };
  }
  if (!accept(parsed)) {
    return { kind: "failed", status: 200, error: "unexpected_response" };
  }
  return { kind: "ok", data: parsed };
}

function isDeleted(value: unknown): value is { deleted: number } {
  return isRecord(value) && typeof value.deleted === "number";
}

export function browserTimeZone(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
}

export const listBulletins = (communitySlug: string) => call("list", { communitySlug }, isList);

export const getBulletin = (communitySlug: string, id: string) =>
  call("get", { communitySlug, id }, isDetail);

/** Opening View counts one view. */
export const viewBulletin = (communitySlug: string, id: string) =>
  call("view", { communitySlug, id }, isDetail);

export const openBulletinPdf = (communitySlug: string, id: string) =>
  call("open", { communitySlug, id }, isUrl);

/** Counts one download. */
export const downloadBulletinPdf = (communitySlug: string, id: string) =>
  call("download", { communitySlug, id }, isUrl);

export const duplicateBulletin = (communitySlug: string, id: string) =>
  call("duplicate", { communitySlug, id }, isDetail);

export const setBulletinStatus = (
  communitySlug: string,
  id: string,
  status: "published" | "draft",
  confirmed: Confirmations = {},
) =>
  call(
    "set-status",
    {
      communitySlug,
      id,
      status,
      timeZone: browserTimeZone(),
      ...confirmed,
    },
    isDetail,
  );

export const deleteBulletins = (communitySlug: string, ids: readonly string[]) =>
  call("delete", { communitySlug, ids }, isDeleted);

export const saveBulletin = (communitySlug: string, input: SaveInput) =>
  call("save", { communitySlug, ...input, timeZone: browserTimeZone() }, isDetail);
