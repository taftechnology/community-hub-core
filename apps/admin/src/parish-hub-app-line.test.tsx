import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import axe from "axe-core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { APP_LINE_TEXT, ParishHubAppLine } from "./parish-hub-app-line";

vi.mock("./api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./api")>()),
  post: vi.fn(),
  authCall: vi.fn(),
}));
const api = await import("./api");
const post = vi.mocked(api.post);
const authCall = vi.mocked(api.authCall);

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
// undefined stands for an older service whose answer has no `passkey` field.
let passkey: boolean | undefined;
let resetAnswer: () => Response | "unavailable";

beforeEach(() => {
  sent = [];
  state = "signed_in";
  writeStatus = 200;
  passkey = undefined;
  resetAnswer = () => {
    passkey = false;
    return answer(204);
  };
  authCall.mockReset();
  authCall.mockImplementation((method) =>
    Promise.resolve(method === "GET" ? answer(200, { totp: {}, passkeys: [] }) : answer(204)),
  );
  post.mockReset();
  post.mockImplementation((path, body) => {
    sent.push({ path, body: body as Record<string, unknown> });
    if (path === "/v1/access/members/app-status") {
      const app =
        state === null
          ? null
          : { userId: USER, state, ...(passkey === undefined ? {} : { passkey }) };
      return Promise.resolve(answer(200, { app }));
    }
    if (path === "/v1/access/members/app-passkey/reset") {
      return Promise.resolve(resetAnswer());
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

  it("keeps only Block while billing is read-only, and shows the state", async () => {
    line({ canWrite: false });
    expect(await screen.findByText(APP_LINE_TEXT.signedIn)).toBeTruthy();
    expect(screen.getAllByRole("button")).toEqual([
      screen.getByRole("button", { name: APP_LINE_TEXT.block }),
    ]);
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

const RESET_PATH = "/v1/access/members/app-passkey/reset";
const resets = () => sent.filter((call) => call.path === RESET_PATH);

// Passes "Confirm it's you" with an authenticator code.
async function confirmItsYou(): Promise<void> {
  fireEvent.change(await screen.findByLabelText("Authenticator code"), {
    target: { value: "123456" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Confirm" }));
}

async function openResetDialog(): Promise<HTMLElement> {
  fireEvent.click(await screen.findByRole("button", { name: APP_LINE_TEXT.reset }));
  await confirmItsYou();
  return screen.findByRole("dialog");
}

function inDialog(dialog: HTMLElement, name: string): HTMLButtonElement {
  return Array.from(dialog.querySelectorAll("button")).find(
    (button) => button.textContent === name,
  )!;
}

describe("Parish Hub app line: the app passkey", () => {
  beforeEach(() => {
    passkey = true;
  });

  it("says whether one is set up, with the reset button only when it is", async () => {
    line();
    expect(await screen.findByText("App passkey: set up")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Reset app passkey" })).toBeTruthy();
    cleanup();

    passkey = false;
    line();
    expect(await screen.findByText("App passkey: not set up")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Reset app passkey" })).toBeNull();
    expect(screen.getByRole("button", { name: APP_LINE_TEXT.block })).toBeTruthy();
  });

  it("shows the line as before for an answer without the passkey field", async () => {
    passkey = undefined;
    line();
    expect(await screen.findByText(APP_LINE_TEXT.signedIn)).toBeTruthy();
    expect(screen.getByRole("button", { name: APP_LINE_TEXT.block })).toBeTruthy();
    expect(screen.queryByText(/App passkey/u)).toBeNull();
    expect(screen.queryByRole("button", { name: APP_LINE_TEXT.reset })).toBeNull();
  });

  it("offers no passkey reset while billing is read-only", async () => {
    line({ canWrite: false });
    expect(await screen.findByText(APP_LINE_TEXT.passkeySetUp)).toBeTruthy();
    expect(screen.queryByRole("button", { name: APP_LINE_TEXT.reset })).toBeNull();
    expect(screen.getByRole("button", { name: APP_LINE_TEXT.block })).toBeTruthy();
  });

  it("asks to confirm it's you, then asks with the spec's words, and resets", async () => {
    line();
    fireEvent.click(await screen.findByRole("button", { name: APP_LINE_TEXT.reset }));
    expect(await screen.findByRole("heading", { name: "Confirm it's you" })).toBeTruthy();
    expect(screen.queryByRole("dialog")).toBeNull();
    await confirmItsYou();

    const dialog = await screen.findByRole("dialog");
    expect(dialog.textContent).toContain("Reset this person's app passkey?");
    expect(dialog.textContent).toContain(
      "They will be signed out of the Parish Hub app. They sign in again with an email code and set up a new passkey. Only do this after you have made sure who is asking.",
    );
    expect(resets()).toHaveLength(0);
    fireEvent.click(inDialog(dialog, APP_LINE_TEXT.reset));

    expect(await screen.findByText(APP_LINE_TEXT.passkeyNotSetUp)).toBeTruthy();
    expect(resets().map((call) => call.body)).toEqual([{ communitySlug: "parish", userId: USER }]);
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.queryByRole("button", { name: APP_LINE_TEXT.reset })).toBeNull();
    expect(screen.getByRole("status").textContent).toBe(APP_LINE_TEXT.reset_done);
    await waitFor(() => {
      expect(document.activeElement?.textContent).toBe(APP_LINE_TEXT.passkeyNotSetUp);
    });
  });

  it("sends nothing when the check or the dialog is cancelled, and returns to the button", async () => {
    line();
    const reset = (): HTMLElement => screen.getByRole("button", { name: APP_LINE_TEXT.reset });
    fireEvent.click(await screen.findByRole("button", { name: APP_LINE_TEXT.reset }));
    // Cancel the loaded check, not the "checking" one it replaces.
    await screen.findByLabelText("Authenticator code");
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    await waitFor(() => {
      expect(document.activeElement).toBe(reset());
    });

    const dialog = await openResetDialog();
    fireEvent.keyDown(dialog, { key: "Escape" });
    await waitFor(() => {
      expect(screen.queryByRole("dialog")).toBeNull();
      expect(document.activeElement).toBe(reset());
    });
    expect(resets()).toHaveLength(0);
  });

  it("asks to confirm again when the service says the check is no longer fresh", async () => {
    resetAnswer = () => answer(403, { error: "fresh_required" });
    line();
    fireEvent.click(inDialog(await openResetDialog(), APP_LINE_TEXT.reset));
    expect(await screen.findByRole("heading", { name: "Confirm it's you" })).toBeTruthy();
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it.each([
    ["a recovery session", () => answer(403, { error: "recovery_session" }), "recovery"],
    ["a refusal", () => answer(403), "cannot"],
    ["a person who is no app member any more", () => answer(200, { app: null }), "cannot"],
  ] as const)("says so after %s", async (_name, respond, text) => {
    resetAnswer = respond;
    line();
    fireEvent.click(inDialog(await openResetDialog(), APP_LINE_TEXT.reset));
    expect(await screen.findByText(APP_LINE_TEXT[text])).toBeTruthy();
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("says so after billing that turned read-only", async () => {
    resetAnswer = () => answer(402);
    line();
    fireEvent.click(inDialog(await openResetDialog(), APP_LINE_TEXT.reset));
    expect(
      await screen.findByText("Your subscription is read-only, so nothing was changed."),
    ).toBeTruthy();
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it.each<[string, () => Response | "unavailable", "network" | "server"]>([
    ["the network fails", () => "unavailable", "network"],
    ["the service fails", () => answer(500), "server"],
  ])("keeps the dialog and says so when %s", async (_name, respond, text) => {
    resetAnswer = respond;
    line();
    const dialog = await openResetDialog();
    fireEvent.click(inDialog(dialog, APP_LINE_TEXT.reset));
    await waitFor(() => {
      expect(screen.getByRole("dialog").textContent).toContain(APP_LINE_TEXT[text]);
    });
  });

  it("has no axe violations with the check open and with the dialog open", async () => {
    const { container } = line();
    fireEvent.click(await screen.findByRole("button", { name: APP_LINE_TEXT.reset }));
    await screen.findByLabelText("Authenticator code");
    const check = await axe.run(container);
    expect(check.violations.map((v) => v.id)).toEqual([]);
    await confirmItsYou();
    const open = await axe.run(await screen.findByRole("dialog"));
    expect(open.violations.map((v) => v.id)).toEqual([]);
  }, 20_000);
});
