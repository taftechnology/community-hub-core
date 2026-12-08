import type { OpsOrganisationDetailResponse } from "@community-hub/contracts/ops";

import { KIND_SEVERAL_LABEL, KIND_SINGLE_LABEL } from "./messages.js";

// The packs the server knows (modules/core/tenancy/domain/packs.ts). The pickers also offer every
// pack a type already names, and the server refuses a pack it does not know (`pack_unknown`).
export const KNOWN_PACKS: readonly string[] = ["faith-church"];

export type CommunityType = {
  key: string;
  label: string;
  defaultVerticalPack: string;
  communityCount: number;
};

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

export function isCommunityTypeList(value: unknown): value is CommunityType[] {
  return (
    Array.isArray(value) &&
    value.every(
      (item) =>
        isObject(item) &&
        typeof item.key === "string" &&
        typeof item.label === "string" &&
        typeof item.defaultVerticalPack === "string" &&
        typeof item.communityCount === "number",
    )
  );
}

export function isOrganisationDetail(value: unknown): value is OpsOrganisationDetailResponse {
  if (!isObject(value)) return false;
  if (typeof value.id !== "string" || typeof value.slug !== "string") return false;
  if (value.name !== null && typeof value.name !== "string") return false;
  if (typeof value.kind !== "string" || typeof value.region !== "string") return false;
  if (!Array.isArray(value.communities)) return false;
  for (const community of value.communities) {
    if (!isObject(community)) return false;
    if (typeof community.id !== "string" || typeof community.slug !== "string") return false;
    if (community.name !== null && typeof community.name !== "string") return false;
    if (typeof community.typeKey !== "string" || typeof community.typeLabel !== "string") {
      return false;
    }
    if (typeof community.verticalPack !== "string") return false;
    if (community.suspendedAt !== null && typeof community.suspendedAt !== "string") return false;
    if (community.suspendedReason !== null && typeof community.suspendedReason !== "string") {
      return false;
    }
  }
  const billing = value.billingCollection;
  if (billing !== null) {
    if (!isObject(billing)) return false;
    if (billing.expected !== "paused" && billing.expected !== "active") return false;
    if (
      billing.actual !== "paused" &&
      billing.actual !== "active" &&
      billing.actual !== "unknown"
    ) {
      return false;
    }
  }
  return true;
}

// Implicit organisations are the single-community ones.
export function kindLabel(kind: string): string {
  if (kind === "implicit") return KIND_SINGLE_LABEL;
  if (kind === "explicit") return KIND_SEVERAL_LABEL;
  return kind;
}

export function packOptions(types: readonly CommunityType[], current?: string): string[] {
  const packs = new Set<string>(KNOWN_PACKS);
  for (const type of types) {
    packs.add(type.defaultVerticalPack);
  }
  if (current !== undefined) {
    packs.add(current);
  }
  return [...packs];
}

// A slug suggested from a name: lower case, dashes between words.
export function suggestSlug(name: string): string {
  return name
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 63)
    .replace(/-+$/g, "");
}
