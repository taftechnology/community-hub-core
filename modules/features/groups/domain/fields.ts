import { GroupsError } from "./error.js";

// The ten design-system tones a group may take (packages/tokens/src/tokens.json). The database
// CHECK lists the same keys.
export const GROUP_COLOURS = [
  "blue",
  "green",
  "orange",
  "violet",
  "pink",
  "fuchsia",
  "teal",
  "amber",
  "rose",
  "cyan",
] as const;

export type GroupColour = (typeof GROUP_COLOURS)[number];

export const DEFAULT_GROUP_COLOUR: GroupColour = "blue";

const MAX_CATEGORY = 60;
const MAX_LOCATION = 200;
const MEETING_TIME_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;

// A free-text category: 1 to 60 characters after trimming. null clears it.
export function parseCategory(category: unknown): string | null {
  if (category === null) {
    return null;
  }
  if (typeof category !== "string") {
    throw new GroupsError("invalid_input");
  }
  const trimmed = category.trim();
  if (trimmed.length < 1 || trimmed.length > MAX_CATEGORY) {
    throw new GroupsError("invalid_input");
  }
  return trimmed;
}

export function parseColour(colour: unknown): GroupColour {
  if (typeof colour !== "string" || !(GROUP_COLOURS as readonly string[]).includes(colour)) {
    throw new GroupsError("invalid_input");
  }
  return colour as GroupColour;
}

// A location: 1 to 200 characters after trimming. null clears it. It is sealed before it is stored.
export function parseLocation(location: unknown): string | null {
  if (location === null) {
    return null;
  }
  if (typeof location !== "string") {
    throw new GroupsError("invalid_input");
  }
  const trimmed = location.trim();
  if (trimmed.length < 1 || trimmed.length > MAX_LOCATION) {
    throw new GroupsError("invalid_input");
  }
  return trimmed;
}

// ISO day of the week: Monday is 1, Sunday is 7. null clears it.
export function parseMeetingDay(day: unknown): number | null {
  if (day === null) {
    return null;
  }
  if (typeof day !== "number" || !Number.isInteger(day) || day < 1 || day > 7) {
    throw new GroupsError("invalid_input");
  }
  return day;
}

// 24-hour "HH:MM". null clears it.
export function parseMeetingTime(time: unknown): string | null {
  if (time === null) {
    return null;
  }
  if (typeof time !== "string" || !MEETING_TIME_RE.test(time)) {
    throw new GroupsError("invalid_input");
  }
  return time;
}

// A meeting time needs a meeting day (the database CHECK says the same).
export function checkMeetingPair(day: number | null, time: string | null): void {
  if (time !== null && day === null) {
    throw new GroupsError("invalid_input");
  }
}
