import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { router, Shell } from "./shell";
import { communitiesLoaded, installCommunitiesList } from "./test-support/communities-list";

const TOKEN = "session-ended-" + "token";
const HANDLE = "session-ended-" + "handle";
const GROUP_ID = "3f2b8c1e-5d4a-4e7b-9c10-2a6d8e4f1b37";
const NOTICE = "Your session ended. Sign in again to carry on.";

// Every data call the screens make is answered by `answer`; the community list is answered by the
// double, with one community.
function answerCalls(answer: (path: string) => Response): void {
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    const path = String(input).replace(/^https?:\/\/[^/]+/, "");
    return answer(path);
  });
  installCommunitiesList(["parish"]);
}

beforeEach(async () => {
  sessionStorage.clear();
  sessionStorage.setItem("community-hub.access-token", TOKEN);
  sessionStorage.setItem("community-hub.signout-handle", HANDLE);
  await router.navigate("/");
});

afterEach(() => {
  cleanup();
  sessionStorage.clear();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("a session that ends while the admin is in use", () => {
  it("sends the person to sign in when a post is answered 401, and remembers the page", async () => {
    answerCalls((path) =>
      path === "/v1/access/capabilities"
        ? new Response(null, { status: 401 })
        : new Response("{}", { status: 404 }),
    );
    await router.navigate(`/groups/${GROUP_ID}`);
    render(<Shell />);
    await communitiesLoaded();

    expect(await screen.findByText(NOTICE)).toBeTruthy();
    expect(router.state.location.pathname).toBe("/sign-in");
    expect(router.state.location.search).toBe("?signout=ended");
    expect(sessionStorage.getItem("community-hub.return-path")).toBe(`/groups/${GROUP_ID}`);
    expect(sessionStorage.getItem("community-hub.access-token")).toBeNull();
    expect(sessionStorage.getItem("community-hub.signout-handle")).toBeNull();
  });

  it("does the same when a postNoStore call is answered 401", async () => {
    answerCalls((path) =>
      path === "/v1/account/profile/read"
        ? new Response(null, { status: 401 })
        : new Response("{}", { status: 404 }),
    );
    await router.navigate(`/groups/${GROUP_ID}`);
    render(<Shell />);
    await communitiesLoaded();

    expect(await screen.findByText(NOTICE)).toBeTruthy();
    expect(router.state.location.pathname).toBe("/sign-in");
    expect(sessionStorage.getItem("community-hub.return-path")).toBe(`/groups/${GROUP_ID}`);
  });

  it("makes no sign-out call to the server", async () => {
    const paths: string[] = [];
    answerCalls((path) => {
      paths.push(path);
      return path === "/v1/account/profile/read"
        ? new Response(null, { status: 401 })
        : new Response("{}", { status: 404 });
    });
    await router.navigate("/contacts");
    render(<Shell />);
    await communitiesLoaded();
    await screen.findByText(NOTICE);

    expect(paths.some((path) => path.includes("/session/end"))).toBe(false);
  });
});
