import type {
  MobileHomeGetResponse,
  MobileHomeSaveResponse,
} from "@community-hub/contracts/mobile-home";

export const MOBILE_TEXT = {
  title: "Mobile app",
  loading: "Loading the mobile app settings",
  loadFailed: "The mobile app settings could not be loaded.",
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
  saveFailed: "The settings could not be saved. Try again.",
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
