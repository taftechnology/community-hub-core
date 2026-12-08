import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { post } from "./api";
import { isCommunitySuspendedHere, resetSuspendedCommunities } from "./suspended-communities";
import { ACCESS_TOKEN_KEY, SIGNOUT_HANDLE_KEY } from "./directory";

describe("admin api client post", () => {
  beforeEach(() => {
    sessionStorage.clear();
    vi.stubEnv("VITE_API_ORIGIN", "https://au.api.example.test");
    vi.stubEnv("VITE_AUTH_ORIGIN", "https://au.auth.example.test");
  });

  afterEach(() => {
    sessionStorage.clear();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it("clears access token on 401 response and returns response", async () => {
    sessionStorage.setItem(ACCESS_TOKEN_KEY, "test-token-1");
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify({ error: "unauthorized" }), {
        status: 401,
        headers: { "content-type": "application/json" },
      }),
    );

    const response = await post("/v1/billing/status", { communitySlug: "parish" });
    expect(response).not.toBe("unavailable");
    if (response !== "unavailable") {
      expect(response.status).toBe(401);
    }
    expect(sessionStorage.getItem(ACCESS_TOKEN_KEY)).toBeNull();
  });

  it("Pin 11: a 401 from post() removes community-hub.access-token and leaves community-hub.signout-handle", async () => {
    sessionStorage.setItem(ACCESS_TOKEN_KEY, "test-token-pin11");
    sessionStorage.setItem(SIGNOUT_HANDLE_KEY, "test-handle-pin11");
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify({ error: "unauthorized" }), {
        status: 401,
        headers: { "content-type": "application/json" },
      }),
    );

    const response = await post("/v1/billing/status", { communitySlug: "parish" });
    expect(response).not.toBe("unavailable");
    if (response !== "unavailable") {
      expect(response.status).toBe(401);
    }
    expect(sessionStorage.getItem(ACCESS_TOKEN_KEY)).toBeNull();
    expect(sessionStorage.getItem(SIGNOUT_HANDLE_KEY)).toBe("test-handle-pin11");
  });

  it("returns unavailable when no token is present without calling fetch", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const response = await post("/v1/billing/status", { communitySlug: "parish" });
    expect(response).toBe("unavailable");
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("sends Bearer token and JSON headers on POST", async () => {
    sessionStorage.setItem(ACCESS_TOKEN_KEY, "test-token-2");
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );

    const response = await post("/v1/access/grants/list", { communitySlug: "parish" });
    expect(response).not.toBe("unavailable");
    expect(fetchSpy).toHaveBeenCalledOnce();
    const [url, init] = fetchSpy.mock.calls[0] ?? [];
    expect(url).toBe("https://au.api.example.test/v1/access/grants/list");
    expect(init?.method).toBe("POST");
    expect(new Headers(init?.headers).get("authorization")).toBe("Bearer test-token-2");
    expect(new Headers(init?.headers).get("content-type")).toBe("application/json");
    expect(init?.body).toBe(JSON.stringify({ communitySlug: "parish" }));
  });

  it("returns unavailable when fetch rejects", async () => {
    sessionStorage.setItem(ACCESS_TOKEN_KEY, "test-token-3");
    vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("network failure"));

    const response = await post("/v1/access/grants/list", { communitySlug: "parish" });
    expect(response).toBe("unavailable");
  });

  it("a 423 community_suspended answer marks that community as suspended", async () => {
    resetSuspendedCommunities();
    sessionStorage.setItem(ACCESS_TOKEN_KEY, "test-token-423");
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      Response.json({ error: "community_suspended" }, { status: 423 }),
    );
    const response = await post("/v1/people/create", { communitySlug: "parish" });
    expect(response).not.toBe("unavailable");
    if (response !== "unavailable") {
      expect(response.status).toBe(423);
      // The caller can still read the answer: the guard read a copy.
      expect(await response.json()).toEqual({ error: "community_suspended" });
    }
    expect(isCommunitySuspendedHere("parish")).toBe(true);
    expect(isCommunitySuspendedHere("other")).toBe(false);
    resetSuspendedCommunities();
  });

  it("a 423 with another body, or a 402, does not mark a community", async () => {
    resetSuspendedCommunities();
    sessionStorage.setItem(ACCESS_TOKEN_KEY, "test-token-423b");
    const spy = vi.spyOn(globalThis, "fetch");
    spy.mockResolvedValueOnce(Response.json({ error: "locked" }, { status: 423 }));
    await post("/v1/people/create", { communitySlug: "parish" });
    spy.mockResolvedValueOnce(new Response(null, { status: 402 }));
    await post("/v1/people/create", { communitySlug: "parish" });
    expect(isCommunitySuspendedHere("parish")).toBe(false);
  });
});
