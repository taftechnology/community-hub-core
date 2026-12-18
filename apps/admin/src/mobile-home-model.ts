import type {
  MobileHomeGetResponse,
  MobileHomeSaveResponse,
} from "@community-hub/contracts/mobile-home";

export const MOBILE_TEXT = {
  title: "Mobile app",
  loading: "Loading the mobile app settings",
  loadFailed: "We couldn't load the mobile app settings. Try again.",
  tryAgain: "Try again",
  noPlan: "Your plan does not include the Parish Hub app",
  noPlanHelp: "Ask Community Hub support if you would like to add it.",
  noAccess: "You do not have access to the mobile app settings.",
  leaveTitle: "Leave without saving?",
  leaveBody: "You have changes that are not saved. If you leave now they are lost.",
  leaveConfirm: "Leave without saving",
  stay: "Keep editing",
  saved: "Mobile app settings saved.",
  notSaved: "Your changes were not saved.",
  conflict: "Someone else changed these settings. Reload to see their changes.",
  saveFailed: "Your changes were not saved.",
} as const;

/** What each tab is given, and what it tells the page. */
export interface TabProps {
  readonly slug: string;
  readonly home: MobileHomeGetResponse;
  /** A save went through: the page keeps the new version and the saved fields. */
  readonly onSaved: (saved: MobileHomeSaveResponse) => void;
  /** Reload from the server, for the conflict message's button. */
  readonly onReload: () => void;
  readonly onDirtyChange: (dirty: boolean) => void;
}

/** A short random id for a new screen, item, row or bar item. Lowercase letters and digits. */
export function randomId(prefix: string): string {
  const bytes = new Uint8Array(8);
  crypto.getRandomValues(bytes);
  return prefix + Array.from(bytes, (byte) => (byte % 36).toString(36)).join("");
}

/** A new custom screen's key: `custom_` and 8 lowercase letters or digits, never changed after. */
export const newScreenKey = (): string => randomId("custom_");

/** Moves one entry up (-1) or down (+1). Out of range leaves the list as it was. */
export function moved<T>(list: readonly T[], index: number, by: -1 | 1): T[] {
  const target = index + by;
  const next = [...list];
  if (index < 0 || index >= list.length || target < 0 || target >= list.length) {
    return next;
  }
  const [entry] = next.splice(index, 1);
  next.splice(target, 0, entry as T);
  return next;
}
