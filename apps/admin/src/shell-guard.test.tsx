import { cleanup, render, screen, act } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { router, Shell } from "./shell";
import {
  communitiesListResponse,
  communitiesLoaded,
  installCommunitiesList,
} from "./test-support/communities-list";

const SHELL_TOKEN = "guard-test-" + "token";

beforeEach(async () => {
  sessionStorage.clear();
  await router.navigate("/");
});

afterEach(() => {
  cleanup();
  sessionStorage.clear();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("the guest guard", () => {
  const RETURN_PATH = "community-hub.return-path";

  it("sends a signed-out visitor from /contacts to sign in, remembers the path, and calls nothing", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(() => {
      throw new Error("fetch called");
    });
    await router.navigate("/contacts");
    render(<Shell />);

    expect(await screen.findByRole("heading", { name: "Sign in", level: 1 })).toBeTruthy();
    expect(router.state.location.pathname).toBe("/sign-in");
    expect(router.state.location.search).toBe("");
    expect(sessionStorage.getItem(RETURN_PATH)).toBe("/contacts");
    expect(screen.queryByRole("navigation", { name: "Admin" })).toBeNull();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("replaces the history entry, so Back does not return to the guarded page", async () => {
    await router.navigate("/groups");
    render(<Shell />);
    await screen.findByRole("heading", { name: "Sign in", level: 1 });

    await act(async () => {
      await router.navigate(-1);
    });
    expect(router.state.location.pathname).not.toBe("/groups");
  });

  it("does not redirect while the list is loading", async () => {
    sessionStorage.setItem("community-hub.access-token", SHELL_TOKEN);
    vi.spyOn(globalThis, "fetch").mockImplementation(
      async () => new Response("{}", { status: 404 }),
    );
    const list = installCommunitiesList(["parish"]);
    let answer!: (response: Response) => void;
    list.queue.push(
      () =>
        new Promise<Response>((resolve) => {
          answer = resolve;
        }),
    );
    await router.navigate("/settings/general");
    render(<Shell />);

    expect(await screen.findByText("Loading your communities…")).toBeTruthy();
    expect(router.state.location.pathname).toBe("/settings/general");
    expect(sessionStorage.getItem(RETURN_PATH)).toBeNull();

    answer(communitiesListResponse(["parish"]));
    await communitiesLoaded();
  });

  it("does not redirect on a network error, and shows the error state", async () => {
    sessionStorage.setItem("community-hub.access-token", SHELL_TOKEN);
    vi.spyOn(globalThis, "fetch").mockRejectedValue(new TypeError("network down"));
    await router.navigate("/contacts");
    render(<Shell />);

    expect(await screen.findByText("We could not load your communities. Try again.")).toBeTruthy();
    expect(router.state.location.pathname).toBe("/contacts");
    expect(sessionStorage.getItem(RETURN_PATH)).toBeNull();
  });

  it("keeps the empty state for a signed-in person with no community", async () => {
    sessionStorage.setItem("community-hub.access-token", SHELL_TOKEN);
    vi.spyOn(globalThis, "fetch").mockImplementation(
      async () => new Response("{}", { status: 404 }),
    );
    installCommunitiesList([]);
    await router.navigate("/contacts");
    render(<Shell />);
    await communitiesLoaded();

    expect(await screen.findByRole("heading", { name: "Your communities" })).toBeTruthy();
    expect(router.state.location.pathname).toBe("/contacts");
    expect(sessionStorage.getItem(RETURN_PATH)).toBeNull();
  });

  it("never redirects /sign-in itself, signed out", async () => {
    await router.navigate("/sign-in");
    render(<Shell />);

    expect(await screen.findByRole("heading", { name: "Sign in", level: 1 })).toBeTruthy();
    expect(router.state.location.pathname).toBe("/sign-in");
    expect(sessionStorage.getItem(RETURN_PATH)).toBeNull();
  });
});
