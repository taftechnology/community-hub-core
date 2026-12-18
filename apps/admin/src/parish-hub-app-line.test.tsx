import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import axe from "axe-core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { APP_LINE_TEXT, ParishHubAppLine } from "./parish-hub-app-line";

vi.mock("./api", () => ({ post: vi.fn() }));
const api = await import("./api");
const post = vi.mocked(api.post);

const USER = "00000000-0000-4000-8000-000000000001";
const PERSON = "00000000-0000-4000-8000-000000000101";

function answer(status: number, body?: unknown): Response {
  return new Response(body === undefined ? null : JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

type Sent = { path: string; body: Record<string, unknown> };
let sent: Sent[];
let state: "signed_in" | "blocked" | null;
let writeStatus: number;

beforeEach(() => {
  sent = [];
  state = "signed_in";
  writeStatus = 200;
  post.mockReset();
  post.mockImplementation((path, body) => {
    sent.push({ path, body: body as Record<string, unknown> });
    if (path === "/v1/access/members/app-status") {
      return Promise.resolve(answer(200, { app: state === null ? null : { userId: USER, state } }));
    }
    if (writeStatus === 200) {
      state = path.endsWith("deactivate") ? "blocked" : "signed_in";
    }
    return Promise.resolve(answer(writeStatus));
  });
});

afterEach(cleanup);

function line(overrides: Partial<Parameters<typeof ParishHubAppLine>[0]> = {}) {
  return render(
    <ParishHubAppLine
      slug="parish"
      personId={PERSON}
      allowed
      canWrite
      communityCount={1}
      {...overrides}
    />,
  );
}

describe("Parish Hub app line", () => {
  it("shows Signed in to the app with a Block button, and blocks after a confirmation that carries fromApp", async () => {
    line();
    expect(await screen.findByText(APP_LINE_TEXT.signedIn)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: APP_LINE_TEXT.block }));
    const dialog = await screen.findByRole("dialog");
    expect(dialog.textContent).toContain(APP_LINE_TEXT.blockTitle);
    expect(dialog.textContent).not.toContain(APP_LINE_TEXT.blockBodyOrg.trim());
    // Nothing was sent until the confirmation.
    expect(sent.filter((call) => call.path.includes("deactivate"))).toHaveLength(0);
    const confirm = Array.from(dialog.querySelectorAll("button")).find(
      (button) => button.textContent === APP_LINE_TEXT.block,
    )!;
    fireEvent.click(confirm);
    await screen.findByText(APP_LINE_TEXT.blocked);
    const write = sent.find((call) => call.path === "/v1/access/members/deactivate");
    expect(write?.body).toEqual({ communitySlug: "parish", userId: USER, fromApp: true });
    expect(screen.getByRole("button", { name: APP_LINE_TEXT.unblock })).toBeTruthy();
  });

  it("names the organisation-wide reach when the organisation has more than one community", async () => {
    line({ communityCount: 3 });
    fireEvent.click(await screen.findByRole("button", { name: APP_LINE_TEXT.block }));
    const dialog = await screen.findByRole("dialog");
    expect(dialog.textContent).toContain("every community in this organisation");
  });

  it("shows Blocked from the app with Unblock, and unblocks after a confirmation", async () => {
    state = "blocked";
    line();
    expect(await screen.findByText(APP_LINE_TEXT.blocked)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: APP_LINE_TEXT.unblock }));
    const dialog = await screen.findByRole("dialog");
    expect(dialog.textContent).toContain(APP_LINE_TEXT.unblockTitle);
    const confirm = Array.from(dialog.querySelectorAll("button")).find(
      (button) => button.textContent === APP_LINE_TEXT.unblock,
    )!;
    fireEvent.click(confirm);
    await screen.findByText(APP_LINE_TEXT.signedIn);
    expect(sent.some((call) => call.path === "/v1/access/members/reactivate")).toBe(true);
  });

  it("is absent when the service answers no app for this contact (no account, or a staff account)", async () => {
    state = null;
    const { container } = line();
    await waitFor(() => {
      expect(post).toHaveBeenCalled();
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(container.textContent).toBe("");
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("sends nothing and shows nothing to a caller who is not an owner or admin", () => {
    const { container } = line({ allowed: false });
    expect(post).not.toHaveBeenCalled();
    expect(container.textContent).toBe("");
  });

  it("is absent when the answer fails or is malformed", async () => {
    post.mockImplementation(() => Promise.resolve(answer(500)));
    const { container } = line();
    await waitFor(() => {
      expect(post).toHaveBeenCalled();
    });
    expect(container.textContent).toBe("");
  });

  it("hides the buttons while billing is read-only but still shows the state", async () => {
    line({ canWrite: false });
    expect(await screen.findByText(APP_LINE_TEXT.signedIn)).toBeTruthy();
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("says so when the service refuses, and reloads the line", async () => {
    writeStatus = 403;
    line();
    fireEvent.click(await screen.findByRole("button", { name: APP_LINE_TEXT.block }));
    const dialog = await screen.findByRole("dialog");
    fireEvent.click(
      Array.from(dialog.querySelectorAll("button")).find(
        (button) => button.textContent === APP_LINE_TEXT.block,
      )!,
    );
    expect(await screen.findByText(APP_LINE_TEXT.cannot)).toBeTruthy();
  });

  it("has no axe violations, with the dialog closed and open", async () => {
    const { container } = line();
    await screen.findByText(APP_LINE_TEXT.signedIn);
    const closed = await axe.run(container);
    expect(closed.violations.map((v) => v.id)).toEqual([]);
    fireEvent.click(screen.getByRole("button", { name: APP_LINE_TEXT.block }));
    const dialog = await screen.findByRole("dialog");
    const open = await axe.run(dialog);
    expect(open.violations.map((v) => v.id)).toEqual([]);
  }, 20_000);
});
