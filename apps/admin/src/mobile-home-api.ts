import {
  mobileHomeFieldErrors,
  mobileHomeGetResponse,
  mobileHomeSaveResponse,
  mobilePost,
  mobilePostsListResponse,
  type MobileHomeGetResponse,
  type MobileHomeSaveBody,
  type MobileHomeSaveResponse,
  type MobilePost,
} from "@community-hub/contracts/mobile-home";

import { post } from "./api";

/** What every call to the mobile home routes can come back as. No branch holds a typed value. */
export type MobileOutcome<T> =
  | { readonly kind: "ok"; readonly data: T }
  | {
      readonly kind: "invalid";
      readonly error:
        "validation_failed" | "picture_required" | "contact_title_required" | "form_not_found";
      readonly fields: Readonly<Record<string, string>>;
    }
  | { readonly kind: "conflict" }
  /** The community's plan does not include the Parish Hub app. */
  | { readonly kind: "plan" }
  /** The caller does not hold settings.manage here. */
  | { readonly kind: "forbidden" }
  | { readonly kind: "too_many_posts" }
  | { readonly kind: "not_found" }
  | { readonly kind: "failed"; readonly status: number }
  | { readonly kind: "unavailable" };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

async function call<T>(
  path: string,
  body: Record<string, unknown>,
  accept: (value: unknown) => T | null,
): Promise<MobileOutcome<T>> {
  const response = await post(`/v1/mobile-home/${path}`, body);
  if (response === "unavailable") {
    return { kind: "unavailable" };
  }
  let parsed: unknown = null;
  try {
    parsed = await response.json();
  } catch {
    parsed = null;
  }
  if (response.status === 400) {
    const fields = mobileHomeFieldErrors.safeParse(parsed);
    return fields.success
      ? { kind: "invalid", error: fields.data.error, fields: fields.data.fields }
      : { kind: "failed", status: 400 };
  }
  if (response.status === 403) {
    return isRecord(parsed) && parsed.error === "entitlement_missing"
      ? { kind: "plan" }
      : { kind: "forbidden" };
  }
  if (response.status === 404) {
    return { kind: "not_found" };
  }
  if (response.status === 409 && isRecord(parsed)) {
    if (parsed.error === "version_conflict") {
      return { kind: "conflict" };
    }
    if (parsed.error === "too_many_posts") {
      return { kind: "too_many_posts" };
    }
  }
  if (response.status === 204) {
    const empty = accept(null);
    return empty === null ? { kind: "failed", status: 204 } : { kind: "ok", data: empty };
  }
  if (response.status !== 200) {
    return { kind: "failed", status: response.status };
  }
  const data = accept(parsed);
  return data === null ? { kind: "failed", status: 200 } : { kind: "ok", data };
}

const parseWith =
  <T>(schema: { safeParse(value: unknown): { success: boolean; data?: T } }) =>
  (value: unknown): T | null => {
    const result = schema.safeParse(value);
    return result.success ? (result.data ?? null) : null;
  };

export const getMobileHome = (communitySlug: string) =>
  call<MobileHomeGetResponse>("get", { communitySlug }, parseWith(mobileHomeGetResponse));

/** Each tab sends only its own fields and the version it loaded. */
export type TabSave =
  | Omit<Extract<MobileHomeSaveBody, { tab: "latest" }>, "communitySlug">
  | Omit<Extract<MobileHomeSaveBody, { tab: "screens" }>, "communitySlug">
  | Omit<Extract<MobileHomeSaveBody, { tab: "navigation" }>, "communitySlug">;

export const saveMobileHome = (communitySlug: string, input: TabSave) =>
  call<MobileHomeSaveResponse>(
    "save",
    { communitySlug, ...input },
    parseWith(mobileHomeSaveResponse),
  );

export const listMobilePosts = (communitySlug: string) =>
  call<MobilePost[]>("posts/list", { communitySlug }, (value) => {
    const parsed = mobilePostsListResponse.safeParse(value);
    return parsed.success ? parsed.data.posts : null;
  });

export interface PostInput {
  readonly title: string;
  readonly text: string;
  readonly pictureFileId: string | null;
}

export const createMobilePost = (communitySlug: string, input: PostInput) =>
  call<MobilePost>("posts/create", { communitySlug, ...input }, parseWith(mobilePost));

export const updateMobilePost = (communitySlug: string, id: string, input: PostInput) =>
  call<MobilePost>("posts/update", { communitySlug, id, ...input }, parseWith(mobilePost));

export const deleteMobilePost = (communitySlug: string, id: string) =>
  call<true>("posts/delete", { communitySlug, id }, () => true);
