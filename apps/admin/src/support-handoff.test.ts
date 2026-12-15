import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { claimSupportHandoff, handleSupportFragment, takeSupportFragment } from "./support-handoff";
import { getSupportNotice, readSupportSession } from "./support-session";

// A synthetic one-time code: 43 characters from the alphabet the service issues.
const CODE = "Aa0_-".repeat(8) + "Aa0";
const AUTH = "https://auth.au.example.test";

function claimAnswer(): Response {
  return Response.json({
    accessToken: "synthetic-support-access",
    community: { slug: "parish", name: "St Brigid's" },
  });
}

beforeEach(() => {
  sessionStorage.clear();
  window.history.replaceState(null, "", "/");
});

afterEach(() => {
  vi.restoreAllMocks();
  sessionStorage.clear();
  window.history.replaceState(null, "", "/");
});

describe("the support fragment", () => {
  it("is removed from the address before anything else reads it", () => {
    window.history.replaceState(null, "", `/engagement/events?x=1#support=${CODE}`);

    expect(takeSupportFragment()).toBe(CODE);

    expect(window.location.hash).toBe("");
    expect(window.location.href).not.toContain(CODE);
    expect(window.location.pathname + window.location.search).toBe("/engagement/events?x=1");
  });

  it("claims the code once, strips it, and holds the token with the support marker", async () => {
    window.history.replaceState(null, "", `/#support=${CODE}`);
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(claimAnswer());

    await handleSupportFragment();

    expect(window.location.hash).toBe("");
    expect(window.location.href).not.toContain(CODE);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const [url, init] = fetchSpy.mock.calls[0] ?? [];
    // The code goes in the body of the claim, never in an address.
    expect(String(url)).toBe(`${AUTH}/v1/auth/support-session/claim`);
    expect(String(url)).not.toContain(CODE);
    expect(JSON.parse(String(init?.body))).toEqual({ code: CODE });
    expect(init?.method).toBe("POST");
    expect(sessionStorage.getItem("community-hub.access-token")).toBe("synthetic-support-access");
    expect(readSupportSession()).toEqual({ slug: "parish", name: "St Brigid's" });
    expect(sessionStorage.getItem("community-hub.signout-handle")).toBeNull();
    expect(getSupportNotice()).toBeUndefined();
  });

  it("does nothing when there is no fragment, and calls nothing", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    await handleSupportFragment();
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(readSupportSession()).toBeNull();
  });

  it("clears a staff session this tab held", async () => {
    sessionStorage.setItem("community-hub.access-token", "staff-token");
    sessionStorage.setItem("community-hub.signout-handle", "staff-handle");
    sessionStorage.setItem("community-hub.community", "someone-else");
    sessionStorage.setItem("community-hub.return-path", "/contacts");
    vi.spyOn(globalThis, "fetch").mockResolvedValue(claimAnswer());

    await claimSupportHandoff(CODE);

    expect(sessionStorage.getItem("community-hub.signout-handle")).toBeNull();
    expect(sessionStorage.getItem("community-hub.community")).toBeNull();
    expect(sessionStorage.getItem("community-hub.return-path")).toBeNull();
  });

  it("shows the expired message for a code the service refuses (401)", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      Response.json({ error: "invalid_code" }, { status: 401 }),
    );
    expect(await claimSupportHandoff(CODE)).toBe("expired");
    expect(getSupportNotice()).toBe("expired");
    expect(sessionStorage.getItem("community-hub.access-token")).toBeNull();
  });

  it("shows the expired message when the fragment held no code", async () => {
    window.history.replaceState(null, "", "/#support=");
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    await handleSupportFragment();
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(getSupportNotice()).toBe("expired");
  });

  it("shows the failed message when the call fails, or the answer is not understood", async () => {
    vi.spyOn(globalThis, "fetch").mockRejectedValueOnce(new TypeError("network down"));
    expect(await claimSupportHandoff(CODE)).toBe("failed");
    expect(getSupportNotice()).toBe("failed");

    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(Response.json({ accessToken: 4 }));
    expect(await claimSupportHandoff(CODE)).toBe("failed");

    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(new Response(null, { status: 500 }));
    expect(await claimSupportHandoff(CODE)).toBe("failed");
    expect(sessionStorage.getItem("community-hub.access-token")).toBeNull();
  });
});
