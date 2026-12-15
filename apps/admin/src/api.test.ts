import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { authCall, endSession, onSessionEnded, post, postNoStore } from "./api";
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

describe("the session-ended notice", () => {
  beforeEach(() => {
    sessionStorage.clear();
    vi.stubEnv("VITE_API_ORIGIN", "https://au.api.example.test");
    vi.stubEnv("VITE_AUTH_ORIGIN", "https://au.auth.example.test");
    sessionStorage.setItem(ACCESS_TOKEN_KEY, "test-token-notice");
  });

  afterEach(() => {
    sessionStorage.clear();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  function answer(status: number): void {
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response(null, { status }));
  }

  it("post and postNoStore tell the listener once on a 401, after the token is cleared", async () => {
    const seen: (string | null)[] = [];
    const stop = onSessionEnded(() => {
      seen.push(sessionStorage.getItem(ACCESS_TOKEN_KEY));
    });
    answer(401);
    await post("/v1/billing/status", {});
    sessionStorage.setItem(ACCESS_TOKEN_KEY, "test-token-notice-2");
    await postNoStore("/v1/account/profile/read", {});
    stop();

    expect(seen).toEqual([null, null]);
  });

  it("does not tell the listener about other answers, or when the caller opts out", async () => {
    const listener = vi.fn();
    const stop = onSessionEnded(listener);
    answer(403);
    await post("/v1/billing/status", {});
    answer(401);
    await post("/v1/access/communities/list", {}, { announce: false });
    stop();

    expect(listener).not.toHaveBeenCalled();
    expect(sessionStorage.getItem(ACCESS_TOKEN_KEY)).toBe("test-token-notice");
  });

  it("an authCall 401, such as a wrong code, keeps the token and tells no one", async () => {
    const listener = vi.fn();
    const stop = onSessionEnded(listener);
    answer(401);
    const response = await authCall("POST", "/v1/auth/second-factor/fresh", { code: "000000" });
    stop();

    expect(response).not.toBe("unavailable");
    expect(listener).not.toHaveBeenCalled();
    expect(sessionStorage.getItem(ACCESS_TOKEN_KEY)).toBe("test-token-notice");
  });

  it("a late 401 from a call sent under an earlier token leaves the newer session alone", async () => {
    const listener = vi.fn();
    const stop = onSessionEnded(listener);
    let release: (response: Response) => void = () => {};
    vi.spyOn(globalThis, "fetch").mockImplementation(
      () =>
        new Promise<Response>((resolve) => {
          release = resolve;
        }),
    );
    const pending = post("/v1/billing/status", {});
    // The person signs in again as someone else while the call is out.
    sessionStorage.setItem(ACCESS_TOKEN_KEY, "test-token-session-b");
    release(new Response(null, { status: 401 }));
    await pending;
    stop();

    expect(sessionStorage.getItem(ACCESS_TOKEN_KEY)).toBe("test-token-session-b");
    expect(listener).not.toHaveBeenCalled();
  });

  it("endSession clears the token and tells the listener", () => {
    const listener = vi.fn();
    const stop = onSessionEnded(listener);
    endSession();
    stop();

    expect(sessionStorage.getItem(ACCESS_TOKEN_KEY)).toBeNull();
    expect(listener).toHaveBeenCalledTimes(1);
  });

  it("stops telling a listener that unsubscribed", async () => {
    const listener = vi.fn();
    onSessionEnded(listener)();
    answer(401);
    await post("/v1/billing/status", {});

    expect(listener).not.toHaveBeenCalled();
  });
});
