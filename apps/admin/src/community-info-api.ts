import { post } from "./api";

export const DENOMINATIONS = [
  "Catholic",
  "Protestant",
  "Orthodox",
  "Baptist",
  "Methodist",
  "Lutheran",
  "Presbyterian",
  "Episcopal",
  "Other",
] as const;

export type FieldKey =
  | "siteTitle"
  | "siteDescription"
  | "denomination"
  | "missionStatement"
  | "description"
  | "physicalAddress"
  | "mailingAddress"
  | "phone"
  | "emergencyPhone"
  | "fax"
  | "generalEmail"
  | "website"
  | "timeZone"
  | "logo";

export interface InfoProfile {
  readonly siteTitle: string;
  readonly siteDescription: string | null;
  readonly denomination: string | null;
  readonly missionStatement: string | null;
  readonly description: string | null;
  readonly physicalAddress: string | null;
  readonly mailingAddress: string | null;
  readonly phone: string | null;
  readonly emergencyPhone: string | null;
  readonly fax: string | null;
  readonly generalEmail: string | null;
  readonly website: string | null;
  readonly timeZone: string;
  readonly logoFileId: string | null;
  readonly logoUrl: string | null;
  readonly version: number;
  readonly updatedAt: string;
}

export interface InfoRead {
  readonly profile: InfoProfile | null;
  readonly opsName: string | null;
}

/** The fields of the save body: everything the form holds, and the version it loaded. */
export interface InfoSaveInput {
  readonly version: number | null;
  readonly siteTitle: string;
  readonly siteDescription: string | null;
  readonly denomination: string | null;
  readonly missionStatement: string | null;
  readonly description: string | null;
  readonly physicalAddress: string | null;
  readonly mailingAddress: string | null;
  readonly phone: string | null;
  readonly emergencyPhone: string | null;
  readonly fax: string | null;
  readonly generalEmail: string | null;
  readonly website: string | null;
  readonly timeZone: string;
  readonly logoFileId: string | null;
}

export type InfoOutcome<T> =
  | { readonly kind: "ok"; readonly data: T }
  | { readonly kind: "invalid"; readonly fields: Partial<Record<FieldKey, string>> }
  | { readonly kind: "conflict" }
  | { readonly kind: "failed"; readonly status: number }
  | { readonly kind: "unavailable" };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

const NULLABLE_TEXT = [
  "siteDescription",
  "denomination",
  "missionStatement",
  "description",
  "physicalAddress",
  "mailingAddress",
  "phone",
  "emergencyPhone",
  "fax",
  "generalEmail",
  "website",
  "logoFileId",
  "logoUrl",
] as const;

function isProfile(value: unknown): value is InfoProfile {
  if (!isRecord(value)) {
    return false;
  }
  return (
    typeof value.siteTitle === "string" &&
    typeof value.timeZone === "string" &&
    typeof value.version === "number" &&
    typeof value.updatedAt === "string" &&
    NULLABLE_TEXT.every((key) => value[key] === null || typeof value[key] === "string")
  );
}

function isRead(value: unknown): value is InfoRead {
  return (
    isRecord(value) &&
    (value.profile === null || isProfile(value.profile)) &&
    (value.opsName === null || typeof value.opsName === "string")
  );
}

const FIELD_KEYS: readonly string[] = [
  "siteTitle",
  "siteDescription",
  "denomination",
  "missionStatement",
  "description",
  "physicalAddress",
  "mailingAddress",
  "phone",
  "emergencyPhone",
  "fax",
  "generalEmail",
  "website",
  "timeZone",
  "logo",
];

function fieldErrors(value: unknown): Partial<Record<FieldKey, string>> | null {
  if (!isRecord(value) || value.error !== "invalid" || !isRecord(value.fields)) {
    return null;
  }
  const out: Partial<Record<FieldKey, string>> = {};
  for (const [key, message] of Object.entries(value.fields)) {
    if (FIELD_KEYS.includes(key) && typeof message === "string") {
      out[key as FieldKey] = message;
    }
  }
  return out;
}

async function call<T>(
  path: string,
  body: Record<string, unknown>,
  accept: (value: unknown) => value is T,
): Promise<InfoOutcome<T>> {
  const response = await post(`/v1/community-info/${path}`, body);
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
    const fields = fieldErrors(parsed);
    return fields === null ? { kind: "failed", status: 400 } : { kind: "invalid", fields };
  }
  if (response.status === 409 && isRecord(parsed) && parsed.error === "version_conflict") {
    return { kind: "conflict" };
  }
  if (response.status !== 200 || !accept(parsed)) {
    return { kind: "failed", status: response.status };
  }
  return { kind: "ok", data: parsed };
}

export const getCommunityInfo = (communitySlug: string) => call("get", { communitySlug }, isRead);

export const saveCommunityInfo = (communitySlug: string, input: InfoSaveInput) =>
  call("save", { communitySlug, ...input }, isProfile);
