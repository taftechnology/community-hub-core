import { act, cleanup, fireEvent, screen, within } from "@testing-library/react";
import axe from "axe-core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { communitiesLoaded } from "./test-support/communities-list";
import {
  accessFor,
  deferred,
  installApi,
  json,
  manager,
  noAccess,
  ORIGINS_GET,
  ORIGINS_SAVE,
  renderOrigins,
} from "./test-support/forms-harness";

const pageRules = { rules: { region: { enabled: false } } };

async function open(
  start: string[] = ["https://www.example.org"],
  extra: Parameters<typeof installApi>[0] = {},
  who = manager,
) {
  const api = installApi({
    [ORIGINS_GET]: () => json(200, { origins: start }),
    [ORIGINS_SAVE]: (body) => json(200, { origins: body.origins }),
    ...extra,
  });
  const view = renderOrigins(who);
  await communitiesLoaded();
  await screen.findByRole("heading", { name: "Website addresses" });
  await act(async () => {});
  return { api, ...view };
}

const input = () => screen.getByRole("textbox", { name: "Website address" }) as HTMLInputElement;
const add = (value: string) => {
  fireEvent.change(input(), { target: { value } });
  fireEvent.click(screen.getByRole("button", { name: "Add address" }));
};

describe("FormOrigins", () => {
  beforeEach(() => {
    sessionStorage.clear();
  });
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    delete document.documentElement.dataset.theme;
  });

  it("lists the addresses the route returns", async () => {
    await open(["https://www.example.org", "https://events.example.com"]);
    const list = screen.getByRole("list", { name: "Website addresses" });
    expect(within(list).getAllByRole("listitem")).toHaveLength(2);
    expect(within(list).getByText("https://events.example.com")).toBeTruthy();
  });

  it("adding an https origin sends the whole list and shows what the route answered", async () => {
    const { api } = await open();
    add("https://Events.Example.com");
    expect(await screen.findByText("https://events.example.com")).toBeTruthy();
    expect(api.bodies(ORIGINS_SAVE)).toEqual([
      expect.objectContaining({
        origins: ["https://www.example.org", "https://events.example.com"],
      }),
    ]);
    expect(input().value).toBe("");
    expect(screen.getByText("Website address added.")).toBeTruthy();
  });

  it.each([
    ["an http address", "http://www.example.org"],
    ["an address with a path", "https://www.example.org/events"],
    ["an address with a query", "https://www.example.org?x=1"],
    ["an address with a fragment", "https://www.example.org#top"],
    ["an address with a sign-in part", "https://user@www.example.org"],
    ["a word that is not an address", "example"],
    ["nothing", "  "],
  ])("%s is refused with an inline error and nothing is sent", async (_name, value) => {
    const { api } = await open();
    add(value);
    expect(
      await screen.findByText(
        "Enter an https address with no path, for example https://www.example.org.",
      ),
    ).toBeTruthy();
    expect(api.count(ORIGINS_SAVE)).toBe(0);
    expect(input().getAttribute("aria-invalid")).toBe("true");
  });

  it("an address that is already listed is refused without a request", async () => {
    const { api } = await open();
    add("https://WWW.example.org");
    expect(await screen.findByText("That address is already listed.")).toBeTruthy();
    expect(api.count(ORIGINS_SAVE)).toBe(0);
  });

  it("removing an address sends the list without it", async () => {
    const { api } = await open(["https://www.example.org", "https://events.example.com"]);
    fireEvent.click(screen.getByRole("button", { name: "Remove https://www.example.org" }));
    expect(await screen.findByText("Website address removed.")).toBeTruthy();
    expect(api.bodies(ORIGINS_SAVE).at(-1)).toMatchObject({
      origins: ["https://events.example.com"],
    });
    expect(screen.queryByText("https://www.example.org")).toBeNull();
  });

  it("a refused save keeps what was typed and says so", async () => {
    await open(["https://www.example.org"], {
      [ORIGINS_SAVE]: () => json(422, { error: "invalid" }),
    });
    add("https://events.example.com");
    expect(
      await screen.findByText("The website addresses could not be saved. Try again."),
    ).toBeTruthy();
    expect(input().value).toBe("https://events.example.com");
  });

  it("a failed read says so", async () => {
    await open([], { [ORIGINS_GET]: () => json(500) });
    expect(await screen.findByText("The website addresses could not be loaded.")).toBeTruthy();
  });

  it("an answer that arrives after the screen has gone is dropped", async () => {
    const slow = deferred<Response>();
    const { unmount } = await open(["https://www.example.org"], {
      [ORIGINS_SAVE]: () => slow.promise,
    });
    add("https://events.example.com");
    unmount();
    await act(async () => {
      slow.resolve(json(200, { origins: ["https://events.example.com"] }));
    });
    expect(screen.queryByText("https://events.example.com")).toBeNull();
  });

  it("pin 86: without forms.manage there is no control and nothing is asked", async () => {
    for (const who of [noAccess, accessFor({ view: true, export: true })]) {
      const { api, container } = await openDenied(who);
      expect(container.textContent).toBe("");
      expect(api.calls).toHaveLength(0);
      cleanup();
    }
  });

  it("pin 86: axe finds nothing in light and dark, empty, listed, with an error and failed", async () => {
    const listed = await open(["https://www.example.org"]);
    add("http://bad.example.org");
    await screen.findByText(/Enter an https address/);
    for (const theme of ["light", "dark"]) {
      document.documentElement.dataset.theme = theme;
      expect((await axe.run(listed.container, pageRules)).violations).toEqual([]);
    }
    cleanup();
    const empty = await open([]);
    expect(screen.getByText(/No website addresses yet/)).toBeTruthy();
    expect((await axe.run(empty.container, pageRules)).violations).toEqual([]);
    cleanup();
    const failed = await open([], { [ORIGINS_GET]: () => json(500) });
    await screen.findByText("The website addresses could not be loaded.");
    expect((await axe.run(failed.container, pageRules)).violations).toEqual([]);
  });
});

async function openDenied(who: typeof manager) {
  const api = installApi({});
  const view = renderOrigins(who);
  await communitiesLoaded();
  await act(async () => {});
  return { api, ...view };
}
