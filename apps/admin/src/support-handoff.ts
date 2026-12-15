import { claimSupportCode } from "./api";
import { beginSupportSession, finishSupportSession, type SupportMarker } from "./support-session";

// The ops console opens the admin at /#support=<one-time code>. The code is in the fragment so it
// never goes to a server in a request line or a log. It is taken into memory and removed from the
// address bar before the router is loaded (createBrowserRouter captures the location when the shell
// is evaluated), then claimed once.
const SUPPORT_PREFIX = "#support=";

// Reads the code from the fragment and removes the fragment. Undefined when there is none; an empty
// string when the fragment held no code.
export function takeSupportFragment(): string | undefined {
  if (!window.location.hash.startsWith(SUPPORT_PREFIX)) {
    return undefined;
  }
  const code = window.location.hash.slice(SUPPORT_PREFIX.length);
  window.history.replaceState(null, "", window.location.pathname + window.location.search);
  return code;
}

export type ClaimOutcome = "claimed" | "expired" | "failed";

function isClaim(
  value: unknown,
): value is { accessToken: string; community: { slug: string; name: string | null } } {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  const { accessToken, community } = value as { accessToken?: unknown; community?: unknown };
  if (typeof accessToken !== "string" || accessToken === "") {
    return false;
  }
  if (typeof community !== "object" || community === null) {
    return false;
  }
  const { slug, name } = community as { slug?: unknown; name?: unknown };
  return typeof slug === "string" && slug !== "" && (name === null || typeof name === "string");
}

// Claims the code. On success the token is held with the support marker. Otherwise the tab shows
// the expired message (the code was wrong, used or too old) or the failed one (the call did not
// complete, or the answer was not understood).
export async function claimSupportHandoff(code: string): Promise<ClaimOutcome> {
  const response = await claimSupportCode(code);
  if (response === "unavailable") {
    finishSupportSession("failed");
    return "failed";
  }
  if (response.status === 401) {
    finishSupportSession("expired");
    return "expired";
  }
  if (response.status !== 200) {
    finishSupportSession("failed");
    return "failed";
  }
  try {
    const body: unknown = await response.json();
    if (!isClaim(body)) {
      finishSupportSession("failed");
      return "failed";
    }
    const marker: SupportMarker = { slug: body.community.slug, name: body.community.name };
    beginSupportSession(body.accessToken, marker);
    return "claimed";
  } catch {
    finishSupportSession("failed");
    return "failed";
  }
}

// What main.tsx runs before the shell loads.
export async function handleSupportFragment(): Promise<void> {
  const code = takeSupportFragment();
  if (code === undefined) {
    return;
  }
  if (code === "") {
    finishSupportSession("expired");
    return;
  }
  await claimSupportHandoff(code);
}
