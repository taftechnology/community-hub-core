import {
  clearAccessToken,
  clearSignOutHandle,
  readAccessToken,
  storeAccessToken,
} from "./directory";

// An admin session (ADR 0034): an operator working in one community from the ops console. The tab
// holds the support token where it holds any access token, and a marker that says it is one. The
// marker is what the rest of the admin reads to behave differently: no profile read, no switcher,
// End session in place of Sign out, a banner, and never the staff sign-in page.

const MARKER_KEY = "community-hub.support-session";
// What the tab shows once the session is over, kept for the tab so a reload still says so.
const NOTICE_KEY = "community-hub.support-notice";

export type SupportNotice = "expired" | "ended" | "failed";

export const SUPPORT_MESSAGES: Readonly<Record<SupportNotice, string>> = {
  expired: "This support link has expired. Open the community again from the ops console.",
  ended: "Support session ended. You can close this tab.",
  failed: "Couldn't open the support session. Try again from the ops console.",
};

export type SupportMarker = { slug: string; name: string | null };

// The calls an admin session may make, as the service lists them (SUPPORT_SESSION_ROUTES in
// apps/api/src/support-actor.ts). The admin sends nothing else: a call outside the list would be
// answered 401 and read as the end of the session, so it is refused here, before it leaves.
export const SUPPORT_API_PATHS: ReadonlySet<string> = new Set([
  "/v1/access/communities/list",
  "/v1/access/capabilities",
  "/v1/entitlements/list",
  "/v1/entitlements/toggle",
  "/v1/engagement/service-times/get",
  "/v1/engagement/service-times/save",
  "/v1/files/uploads",
  "/v1/files/uploads/complete",
  "/v1/engagement/bulletins/list",
  "/v1/engagement/bulletins/recent",
  "/v1/engagement/bulletins/get",
  "/v1/engagement/bulletins/view",
  "/v1/engagement/bulletins/open",
  "/v1/engagement/bulletins/download",
  "/v1/engagement/bulletins/save",
  "/v1/engagement/bulletins/set-status",
  "/v1/engagement/bulletins/duplicate",
  "/v1/engagement/bulletins/delete",
  "/v1/engagement/notices/list",
  "/v1/engagement/notices/recent",
  "/v1/engagement/notices/get",
  "/v1/engagement/notices/view",
  "/v1/engagement/notices/create",
  "/v1/engagement/notices/update",
  "/v1/engagement/notices/duplicate",
  "/v1/engagement/notices/delete",
  "/v1/engagement/notices/approve",
  "/v1/engagement/notices/reject",
  "/v1/engagement/notices/pin",
  "/v1/engagement/notices/unpin",
  "/v1/engagement/events/list",
  "/v1/engagement/events/recent",
  "/v1/engagement/events/get",
  "/v1/engagement/events/view",
  "/v1/engagement/events/create",
  "/v1/engagement/events/update",
  "/v1/engagement/events/unpublish",
  "/v1/engagement/events/duplicate",
  "/v1/engagement/events/delete",
  "/v1/giving/campaigns/list",
  "/v1/giving/campaigns/get",
  "/v1/giving/campaigns/create",
  "/v1/giving/campaigns/update",
  "/v1/giving/campaigns/delete",
]);

// The screens an admin session opens. Any other path shows "Not available in a support session".
export const SUPPORT_SCREEN_PATHS: ReadonlySet<string> = new Set([
  "/",
  "/settings/modules",
  "/engagement/service-times",
  "/engagement/bulletins",
  "/engagement/events",
  "/engagement/notices",
  "/giving/campaigns",
]);

function readStorage(key: string): string | null {
  try {
    return sessionStorage.getItem(key);
  } catch {
    return null;
  }
}

function writeStorage(key: string, value: string): void {
  try {
    sessionStorage.setItem(key, value);
  } catch {
    // Storage that throws means no marker; the token is still held.
  }
}

function removeStorage(key: string): void {
  try {
    sessionStorage.removeItem(key);
  } catch {
    // ignore
  }
}

export function readSupportSession(): SupportMarker | null {
  const raw = readStorage(MARKER_KEY);
  if (raw === null || readAccessToken() === null) {
    return null;
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed === "object" && parsed !== null) {
      const { slug, name } = parsed as { slug?: unknown; name?: unknown };
      if (typeof slug === "string") {
        return { slug, name: typeof name === "string" ? name : null };
      }
    }
  } catch {
    // A marker that cannot be read is still a marker.
  }
  return { slug: "", name: null };
}

export function isSupportSession(): boolean {
  return readSupportSession() !== null;
}

// True when this tab is, or was a moment ago, an admin session: the guard that keeps it away from
// the staff sign-in page and keeps a return path from being stored for it.
export function isSupportTab(): boolean {
  return readStorage(MARKER_KEY) !== null || readStorage(NOTICE_KEY) !== null;
}

// Starts the session in this tab: the token is held as any access token is, and the marker says
// what it is. Nothing of a staff session in this tab survives.
export function beginSupportSession(token: string, community: SupportMarker): void {
  storeAccessToken(token);
  clearSignOutHandle();
  removeStorage("community-hub.community");
  removeStorage("community-hub.return-path");
  removeStorage(NOTICE_KEY);
  writeStorage(MARKER_KEY, JSON.stringify(community));
  announce();
}

const listeners = new Set<() => void>();
let snapshot: SupportNotice | undefined;

function readNotice(): SupportNotice | undefined {
  const raw = readStorage(NOTICE_KEY);
  return raw === "expired" || raw === "ended" || raw === "failed" ? raw : undefined;
}

function announce(): void {
  snapshot = readNotice();
  for (const listener of [...listeners]) {
    listener();
  }
}

export function getSupportNotice(): SupportNotice | undefined {
  snapshot = readNotice();
  return snapshot;
}

export function subscribeSupportNotice(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

// The tab is done with the session: the token and the marker go, and the page shows why. The shell
// is told by the notice alone, never by the signed-out path, so nothing remembers a page or goes to
// sign in.
export function finishSupportSession(notice: SupportNotice): void {
  try {
    clearAccessToken();
  } catch {
    // ignore
  }
  removeStorage(MARKER_KEY);
  removeStorage("community-hub.community");
  removeStorage("community-hub.return-path");
  writeStorage(NOTICE_KEY, notice);
  announce();
}

// A tab that goes on to staff sign-in no longer shows the notice of the session before it.
export function clearSupportNotice(): void {
  removeStorage(NOTICE_KEY);
  announce();
}
