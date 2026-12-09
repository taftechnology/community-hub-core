import { VERTICAL_PACKS, type VerticalPack } from "./packs.js";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TYPE_KEY = /^[a-z][a-z0-9-]{1,31}$/;

// The database counts characters (code points), so a string of emoji is measured the same way.
function lengthBetween(value: unknown, min: number, max: number): value is string {
  // A code point is at most two UTF-16 units, so a longer string cannot fit and is not spread.
  if (typeof value !== "string" || value.length > max * 2) {
    return false;
  }
  const count = [...value].length;
  return count >= min && count <= max;
}

export function isOrganisationName(value: unknown): value is string {
  return lengthBetween(value, 1, 120);
}

export function isCommunityName(value: unknown): value is string {
  return lengthBetween(value, 1, 120);
}

export function isCommunityTypeKey(value: unknown): value is string {
  return typeof value === "string" && TYPE_KEY.test(value);
}

export function isCommunityTypeLabel(value: unknown): value is string {
  return lengthBetween(value, 1, 60);
}

export function isVerticalPackKey(value: unknown): value is VerticalPack {
  return typeof value === "string" && (VERTICAL_PACKS as readonly string[]).includes(value);
}

export function isUuid(value: unknown): value is string {
  return typeof value === "string" && UUID.test(value);
}
