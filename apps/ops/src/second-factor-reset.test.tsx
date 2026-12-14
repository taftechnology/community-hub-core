import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import axe from "axe-core";
import { afterEach, describe, expect, it, vi } from "vitest";

import { decode } from "./base64url.js";
import {
  BEFORE_YOU_START_HEADING,
  BEFORE_YOU_START_STEPS,
  GENERIC_ERROR_MESSAGE,
  RESET_BAD_REQUEST_MESSAGE,
  RESET_BEFORE_EXTRA_STEP,
  RESET_PANEL_TITLE,
  RESET_BUTTON_LABEL,
  RESET_DIALOG_CANCEL_LABEL,
  RESET_DIALOG_CONFIRM_LABEL,
  RESET_DIALOG_TITLE,
  RESET_DONE_MESSAGE,
  RESET_EMAIL_INVALID_MESSAGE,
  RESET_EMAIL_LABEL,
  RESET_FORBIDDEN_MESSAGE,
  RESET_HEADING,
  RESET_DIALOG_MARK_NOTE,
  RESET_LOST_MESSAGE,
  RESET_MARK_HELP,
  RESET_MARK_LABEL,
  RESET_NOT_FOUND_MESSAGE,
  RESET_OPERATOR_TARGET_MESSAGE,
  RESET_PASSKEY_FAILED_MESSAGE,
  RESET_SELF_MESSAGE,
  RESET_SERVER_ERROR_MESSAGE,
  RESET_TICKET_HINT,
  RESET_TICKET_INVALID_MESSAGE,
  RESET_TICKET_LABEL,
  SESSION_ENDED_MESSAGE,
} from "./messages.js";
import { renderAt, stored, stubDeps, watchStorage, type StubRoutes } from "./test-support.js";

const ADDRESS = "member@parish.example.test";
const TICKET = "SUP-1234";
const OPTIONS_PATH = "/v1/ops/second-factor/reset/options";
const RESET_PATH = "/v1/ops/second-factor/reset";

const sampleOptions = {
  challenge: "dGVzdC1jaGFsbGVuZ2U",
  rpId: "ops.example.test",
  userVerification: "required",
};

const meOk = {
  status: 200,
  body: { roleKeys: ["ops.directory.view", "ops.second_factor.reset"] },
};

function routesFor(reset: StubRoutes[string]): StubRoutes {
  return {
    "GET /v1/ops/me": meOk,
    [`POST ${OPTIONS_PATH}`]: { status: 200, body: sampleOptions },
    [`POST ${RESET_PATH}`]: reset,
  };
}

async function openScreen(deps: ReturnType<typeof stubDeps>) {
  const view = renderAt("#/second-factor-reset", deps);
  await screen.findByRole("heading", { level: 1, name: RESET_HEADING });
  return view;
}

function emailField(): HTMLInputElement {
  return screen.getByLabelText(RESET_EMAIL_LABEL) as HTMLInputElement;
}

function ticketField(): HTMLInputElement {
  return screen.getByLabelText(RESET_TICKET_LABEL) as HTMLInputElement;
}

function fill(email: string, ticket: string) {
  fireEvent.change(emailField(), { target: { value: email } });
  fireEvent.change(ticketField(), { target: { value: ticket } });
}

async function openDialog() {
  const trigger = screen.getByRole("button", { name: RESET_BUTTON_LABEL });
  trigger.focus(); // a user's click or key press lands on the button first
  fireEvent.click(trigger);
  return await screen.findByRole("dialog", { name: RESET_DIALOG_TITLE });
}

async function confirm() {
  const dialog = await openDialog();
  fireEvent.click(within(dialog).getByRole("button", { name: RESET_DIALOG_CONFIRM_LABEL }));
}

async function runReset(deps: ReturnType<typeof stubDeps>, email = ADDRESS, ticket = TICKET) {
  await openScreen(deps);
  fill(email, ticket);
  await confirm();
}

function callsTo(deps: ReturnType<typeof stubDeps>, path: string) {
  return deps.calls.filter((c) => c.path === path);
}

describe("Second-factor reset screen", () => {
  afterEach(() => {
    history.replaceState(null, "", "#/");
    vi.restoreAllMocks();
  });

  it("is reachable from the navigation for a signed-in operator", async () => {
    const deps = stubDeps({ "GET /v1/ops/me": meOk });
    renderAt("#/", deps);
    const link = await screen.findByRole("link", { name: RESET_HEADING });
    expect(link.getAttribute("href")).toBe("#/second-factor-reset");
    fireEvent.click(link);
    await screen.findByRole("heading", { level: 1, name: RESET_HEADING });
  });

  it("sends a signed-out visitor to sign in", async () => {
    const deps = stubDeps({
      "GET /v1/ops/me": { status: 401 },
      "POST /v1/ops/session/refresh": { status: 401 },
    });
    renderAt("#/second-factor-reset", deps);
    await screen.findByRole("heading", { level: 1, name: "Sign in" });
  });

  it("labels both fields, hints the ticket format and focuses the heading", async () => {
    await openScreen(stubDeps(routesFor({ status: 204 })));
    expect(emailField().type).toBe("email");
    expect(emailField().autocomplete).toBe("off");
    expect(ticketField().getAttribute("aria-describedby")).not.toBeNull();
    expect(screen.getByText(RESET_TICKET_HINT)).not.toBeNull();
    await waitFor(() =>
      expect(document.activeElement).toBe(screen.getByRole("heading", { level: 1 })),
    );
  });

  it("puts the form in a panel with a Before you start checklist: four steps and the invitation step", async () => {
    await openScreen(stubDeps(routesFor({ status: 204 })));
    expect(screen.getAllByRole("heading", { level: 1 })).toHaveLength(1);
    expect(screen.getByRole("heading", { level: 2, name: RESET_PANEL_TITLE })).not.toBeNull();
    const heading = screen.getByRole("heading", { level: 2, name: BEFORE_YOU_START_HEADING });
    const panel = heading.closest("section") as HTMLElement;
    const items = within(panel)
      .getAllByRole("listitem")
      .map((li) => li.textContent);
    expect(items).toEqual([...BEFORE_YOU_START_STEPS, RESET_BEFORE_EXTRA_STEP]);
    expect(panel.textContent).toContain("every organisation the person belongs to");
    expect(panel.textContent).toContain("not to send a new one");
    expect(within(panel).queryByText(/read the code out/i)).toBeNull();
  });

  it("shows Reset two-factor in the destructive style with the key icon", async () => {
    await openScreen(stubDeps(routesFor({ status: 204 })));
    const button = screen.getByRole("button", { name: RESET_BUTTON_LABEL });
    expect(button.querySelector("svg")).not.toBeNull();
    expect(button.className).toContain("destructive");
  });

  it("pin 48: the email field is empty after a 204 and after a 404", async () => {
    const deps204 = stubDeps(routesFor({ status: 204 }));
    const first = await openScreen(deps204);
    fill(ADDRESS, TICKET);
    await confirm();
    await screen.findByText(RESET_DONE_MESSAGE);
    expect(emailField().value).toBe("");
    first.unmount();

    const deps404 = stubDeps(routesFor({ status: 404 }));
    await openScreen(deps404);
    fill(ADDRESS, TICKET);
    await confirm();
    await screen.findByText(RESET_NOT_FOUND_MESSAGE);
    expect(emailField().value).toBe("");
  });

  it("asks to confirm first, restating the effect, and sends nothing until then", async () => {
    const deps = stubDeps(routesFor({ status: 204 }));
    await openScreen(deps);
    fill(ADDRESS, TICKET);
    const dialog = await openDialog();
    const text = dialog.textContent ?? "";
    expect(text).toContain("authenticator app");
    expect(text).toContain("admin passkeys");
    expect(text).toContain("backup codes");
    expect(text).toContain("signed out of the admin");
    expect(text).toContain("set up again at their next sign-in");
    expect(text).toContain("community_admin");
    expect(text).not.toContain(ADDRESS);
    expect(callsTo(deps, OPTIONS_PATH)).toHaveLength(0);
    expect(callsTo(deps, RESET_PATH)).toHaveLength(0);
    expect(deps.credentials.get).not.toHaveBeenCalled();
  });

  it("Cancel and Escape send nothing, keep the form and return focus to the button", async () => {
    const deps = stubDeps(routesFor({ status: 204 }));
    await openScreen(deps);
    fill(ADDRESS, TICKET);

    const first = await openDialog();
    fireEvent.click(within(first).getByRole("button", { name: RESET_DIALOG_CANCEL_LABEL }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

    const second = await openDialog();
    fireEvent.keyDown(second, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await waitFor(() =>
      expect(document.activeElement).toBe(screen.getByRole("button", { name: RESET_BUTTON_LABEL })),
    );

    expect(emailField().value).toBe(ADDRESS);
    expect(callsTo(deps, OPTIONS_PATH)).toHaveLength(0);
    expect(callsTo(deps, RESET_PATH)).toHaveLength(0);
  });

  it("hides the page behind the open dialog from assistive technology", async () => {
    await openScreen(stubDeps(routesFor({ status: 204 })));
    fill(ADDRESS, TICKET);
    expect(screen.getByRole("button", { name: RESET_BUTTON_LABEL })).not.toBeNull();
    const dialog = await openDialog();
    await waitFor(() => expect(dialog.contains(document.activeElement)).toBe(true));
    expect(screen.queryByRole("button", { name: RESET_BUTTON_LABEL })).toBeNull();
  });

  it("wraps focus inside the open dialog on Tab and Shift+Tab", async () => {
    await openScreen(stubDeps(routesFor({ status: 204 })));
    fill(ADDRESS, TICKET);
    const dialog = await openDialog();
    await waitFor(() => expect(dialog.contains(document.activeElement)).toBe(true));

    // jsdom does not move focus on a key press. Tab from the last control lands on the next
    // stop in the tab order, which is the guard just after the dialog; Shift+Tab from the first
    // control lands on the guard just before it. The trap must send focus back in.
    const buttons = within(dialog).getAllByRole("button");
    const after = dialog.nextElementSibling as HTMLElement | null;
    const before = dialog.previousElementSibling as HTMLElement | null;
    expect(after?.getAttribute("tabindex")).toBe("0");
    expect(before?.getAttribute("tabindex")).toBe("0");

    buttons[buttons.length - 1]!.focus();
    after!.focus();
    await waitFor(() => expect(dialog.contains(document.activeElement)).toBe(true));
    expect(document.activeElement).not.toBe(after);

    buttons[0]!.focus();
    before!.focus();
    await waitFor(() => expect(dialog.contains(document.activeElement)).toBe(true));
    expect(document.activeElement).not.toBe(before);
  });

  it("runs the passkey step and posts the assertion, with POST only and the right bodies", async () => {
    const deps = stubDeps(routesFor({ status: 204 }));
    await runReset(deps);
    await screen.findByText(RESET_DONE_MESSAGE);

    const getArg = deps.credentials.get.mock.calls[0]![0] as {
      publicKey?: PublicKeyCredentialRequestOptions;
    };
    expect(getArg.publicKey?.challenge).toEqual(decode(sampleOptions.challenge));
    expect(getArg.publicKey?.rpId).toBe("ops.example.test");
    expect(getArg.publicKey?.userVerification).toBe("required");

    const options = callsTo(deps, OPTIONS_PATH);
    expect(options).toHaveLength(1);
    expect(options[0]!.method).toBe("POST");
    expect(options[0]!.body).toEqual({});

    const reset = callsTo(deps, RESET_PATH);
    expect(reset).toHaveLength(1);
    expect(reset[0]!.method).toBe("POST");
    const body = reset[0]!.body as Record<string, unknown>;
    expect(Object.keys(body).sort()).toEqual(["assertion", "email", "ticketReference"]);
    expect(body.email).toBe(ADDRESS);
    expect(body.ticketReference).toBe(TICKET);
    expect(Object.keys(body.assertion as object).sort()).toEqual([
      "authenticatorData",
      "clientDataJSON",
      "credentialId",
      "signature",
    ]);

    for (const call of deps.calls.filter((c) => c.path.includes("second-factor"))) {
      expect(call.method).toBe("POST");
      expect(call.url).toBe(call.path);
      expect(call.url).not.toContain("?");
      expect(call.url).not.toContain("member");
    }
  });

  const answerCases: Array<{
    name: string;
    reset: StubRoutes[string];
    message: string;
    role: "status" | "alert";
  }> = [
    { name: "204", reset: { status: 204 }, message: RESET_DONE_MESSAGE, role: "status" },
    { name: "404", reset: { status: 404 }, message: RESET_NOT_FOUND_MESSAGE, role: "alert" },
    {
      name: "422 operator_target",
      reset: { status: 422, body: { error: "operator_target" } },
      message: RESET_OPERATOR_TARGET_MESSAGE,
      role: "alert",
    },
    {
      name: "422 self_reset",
      reset: { status: 422, body: { error: "self_reset" } },
      message: RESET_SELF_MESSAGE,
      role: "alert",
    },
    {
      name: "400",
      reset: { status: 400 },
      message: RESET_BAD_REQUEST_MESSAGE,
      role: "alert",
    },
    {
      name: "403 fresh_required",
      reset: { status: 403, body: { error: "fresh_required" } },
      message: RESET_PASSKEY_FAILED_MESSAGE,
      role: "alert",
    },
    {
      name: "403 plain",
      reset: { status: 403 },
      message: RESET_FORBIDDEN_MESSAGE,
      role: "alert",
    },
    { name: "500", reset: { status: 500 }, message: RESET_SERVER_ERROR_MESSAGE, role: "alert" },
    {
      name: "502",
      reset: { status: 502 },
      message: RESET_SERVER_ERROR_MESSAGE,
      role: "alert",
    },
    {
      name: "network failure after the reset was sent",
      reset: () => {
        throw new Error("network down");
      },
      message: RESET_LOST_MESSAGE,
      role: "alert",
    },
  ];

  it.each(answerCases)(
    "shows the $name answer's message, announced, and clears the address",
    async (c) => {
      const deps = stubDeps(routesFor(c.reset));
      const { unmount } = await openScreen(deps);
      fill(ADDRESS, TICKET);
      await confirm();
      const live = await screen.findByRole(c.role);
      expect(live.textContent, c.name).toBe(c.message);
      expect(emailField().value, c.name).toBe("");
      expect(screen.queryByRole("dialog"), c.name).toBeNull();
      expect(document.body.textContent, c.name).not.toContain(ADDRESS);
      unmount();
    },
  );

  it("refuses a malformed ticket before the dialog, with the ticket message on the field", async () => {
    const deps = stubDeps(routesFor({ status: 400 }));
    await openScreen(deps);
    // "ab" is too short; the screen refuses it before any passkey prompt.
    fill(ADDRESS, "ab");
    fireEvent.click(screen.getByRole("button", { name: RESET_BUTTON_LABEL }));
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toBe(RESET_TICKET_INVALID_MESSAGE);
    expect(ticketField().getAttribute("aria-invalid")).toBe("true");
    expect(ticketField().getAttribute("aria-describedby")).toContain(alert.id);
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(emailField().value).toBe(ADDRESS);
    expect(callsTo(deps, OPTIONS_PATH)).toHaveLength(0);
    expect(deps.credentials.get).not.toHaveBeenCalled();
  });

  it("refuses an empty or malformed address before the dialog", async () => {
    const deps = stubDeps(routesFor({ status: 204 }));
    await openScreen(deps);
    for (const bad of ["", "no-at-sign", "a b@parish.example.test", "x@"]) {
      fill(bad, TICKET);
      fireEvent.click(screen.getByRole("button", { name: RESET_BUTTON_LABEL }));
      const alert = await screen.findByRole("alert");
      expect(alert.textContent).toBe(RESET_EMAIL_INVALID_MESSAGE);
      expect(emailField().getAttribute("aria-invalid")).toBe("true");
      expect(screen.queryByRole("dialog")).toBeNull();
    }
    expect(callsTo(deps, OPTIONS_PATH)).toHaveLength(0);
  });

  it("shows the passkey message and clears the address when the prompt is cancelled, fails or returns nothing", async () => {
    const rejections: unknown[] = [
      new DOMException("cancelled", "NotAllowedError"),
      new DOMException("secret detail", "UnknownError"),
      null,
    ];
    for (const outcome of rejections) {
      const deps = stubDeps(routesFor({ status: 204 }));
      if (outcome === null) {
        deps.credentials.get.mockResolvedValue(null);
      } else {
        deps.credentials.get.mockRejectedValue(outcome);
      }
      const { unmount } = await openScreen(deps);
      fill(ADDRESS, TICKET);
      await confirm();
      const alert = await screen.findByRole("alert");
      expect(alert.textContent).toBe(RESET_PASSKEY_FAILED_MESSAGE);
      expect(document.body.textContent).not.toContain("secret detail");
      // The reset was never sent, so nothing about the person was asked.
      expect(callsTo(deps, RESET_PATH)).toHaveLength(0);
      // The address is gone from the field after a passkey failure too.
      expect(emailField().value).toBe("");
      expect(document.body.textContent).not.toContain(ADDRESS);
      unmount();
    }
  });

  it("answers a failed options request with the generic message and sends no reset", async () => {
    for (const options of [{ status: 500 }, { status: 200, body: { challenge: "dGVzdA" } }]) {
      const deps = stubDeps({
        ...routesFor({ status: 204 }),
        [`POST ${OPTIONS_PATH}`]: options,
      });
      const { unmount } = await openScreen(deps);
      fill(ADDRESS, TICKET);
      await confirm();
      expect((await screen.findByRole("alert")).textContent).toBe(GENERIC_ERROR_MESSAGE);
      expect(callsTo(deps, RESET_PATH)).toHaveLength(0);
      expect(emailField().value).toBe("");
      unmount();
    }
  });

  it("answers the options route's plain 403 with the not-allowed message", async () => {
    const deps = stubDeps({
      ...routesFor({ status: 204 }),
      [`POST ${OPTIONS_PATH}`]: { status: 403 },
    });
    await runReset(deps);
    expect((await screen.findByRole("alert")).textContent).toBe(RESET_FORBIDDEN_MESSAGE);
    expect(deps.credentials.get).not.toHaveBeenCalled();
    expect(emailField().value).toBe("");
  });

  it("a session that has ended goes back to sign-in with the ended message", async () => {
    const deps = stubDeps({
      ...routesFor({ status: 204 }),
      [`POST ${OPTIONS_PATH}`]: { status: 401 },
      "POST /v1/ops/session/refresh": { status: 401 },
    });
    await runReset(deps);
    await screen.findByRole("heading", { level: 1, name: "Sign in" });
    expect((await screen.findByRole("alert")).textContent).toBe(SESSION_ENDED_MESSAGE);
    expect(document.body.textContent).not.toContain(ADDRESS);
  });

  it("refreshes once on a 401 and carries on", async () => {
    const deps = stubDeps({
      ...routesFor({ status: 204 }),
      [`POST ${OPTIONS_PATH}`]: [
        { status: 401 },
        { status: 401 },
        { status: 200, body: sampleOptions },
      ],
      "POST /v1/ops/session/refresh": { status: 200 },
    });
    await runReset(deps);
    await screen.findByText(RESET_DONE_MESSAGE);
    expect(callsTo(deps, "/v1/ops/session/refresh")).toHaveLength(1);
  });

  it("a reset POST that answers 401 is refreshed and repeated: one passkey prompt, then the done message", async () => {
    const deps = stubDeps({
      ...routesFor([{ status: 401 }, { status: 401 }, { status: 204 }]),
      "POST /v1/ops/session/refresh": { status: 200 },
    });
    await runReset(deps);
    await screen.findByText(RESET_DONE_MESSAGE);

    expect(deps.credentials.get).toHaveBeenCalledTimes(1);
    expect(callsTo(deps, OPTIONS_PATH)).toHaveLength(1);
    expect(callsTo(deps, "/v1/ops/session/refresh")).toHaveLength(1);
    // The same body, with the same assertion, is repeated: the screen never asks for a second one.
    const resets = callsTo(deps, RESET_PATH);
    expect(resets).toHaveLength(3);
    expect(resets[1]!.rawBody).toBe(resets[0]!.rawBody);
    expect(resets[2]!.rawBody).toBe(resets[0]!.rawBody);
    expect(emailField().value).toBe("");
  });

  it("a reset POST whose refresh answers 401 ends the session and sends nothing more", async () => {
    const deps = stubDeps({
      ...routesFor([{ status: 401 }, { status: 401 }]),
      "POST /v1/ops/session/refresh": { status: 401 },
    });
    await runReset(deps);
    await screen.findByRole("heading", { level: 1, name: "Sign in" });
    expect((await screen.findByRole("alert")).textContent).toBe(SESSION_ENDED_MESSAGE);

    expect(deps.credentials.get).toHaveBeenCalledTimes(1);
    expect(callsTo(deps, "/v1/ops/session/refresh")).toHaveLength(1);
    // The first send and the repeat under the refresh lock; none after the refresh was refused.
    expect(callsTo(deps, RESET_PATH)).toHaveLength(2);
    expect(document.body.textContent).not.toContain(ADDRESS);
    expect(screen.queryByText(RESET_DONE_MESSAGE)).toBeNull();
  });

  it("ignores a second confirm while the passkey step is running", async () => {
    let release!: (credential: unknown) => void;
    const deps = stubDeps(routesFor({ status: 204 }));
    deps.credentials.get.mockReturnValue(
      new Promise((resolve) => {
        release = resolve;
      }),
    );
    await openScreen(deps);
    fill(ADDRESS, TICKET);
    const dialog = await openDialog();
    const confirmButton = within(dialog).getByRole("button", { name: RESET_DIALOG_CONFIRM_LABEL });
    fireEvent.click(confirmButton);
    fireEvent.click(confirmButton);
    await waitFor(() => expect(deps.credentials.get).toHaveBeenCalledTimes(1));
    expect(callsTo(deps, OPTIONS_PATH)).toHaveLength(1);
    release({
      id: "cred-1",
      rawId: new Uint8Array([1]).buffer,
      response: {
        clientDataJSON: new Uint8Array([2]).buffer,
        authenticatorData: new Uint8Array([3]).buffer,
        signature: new Uint8Array([4]).buffer,
      },
    });
    await screen.findByText(RESET_DONE_MESSAGE);
    expect(callsTo(deps, RESET_PATH)).toHaveLength(1);
  });

  it("moves focus to the message after an answer", async () => {
    const deps = stubDeps(routesFor({ status: 404 }));
    await runReset(deps);
    const alert = await screen.findByRole("alert");
    await waitFor(() => expect(document.activeElement).toBe(alert));
  });

  it("keeps the address out of the URL, storage, title, console and the page after an answer", async () => {
    const watcher = watchStorage();
    const consoleSpies = (["log", "info", "warn", "error", "debug"] as const).map((m) =>
      vi.spyOn(console, m).mockImplementation(() => {}),
    );
    const titleBefore = document.title;
    try {
      const deps = stubDeps(routesFor({ status: 404 }));
      await runReset(deps);
      await screen.findByText(RESET_NOT_FOUND_MESSAGE);

      expect(watcher.calls).toHaveLength(0);
      expect(stored()).toEqual({ local: 0, session: 0 });
      expect(location.href).not.toContain("member");
      expect(location.href).not.toContain(TICKET);
      expect(document.title).toBe(titleBefore);
      expect(document.title).not.toContain("member");
      expect(document.cookie).not.toContain("member");
      for (const spy of consoleSpies) {
        expect(spy).not.toHaveBeenCalled();
      }
    } finally {
      watcher.restore();
    }
  });

  it("offers a Mark for set-up code checkbox, off by default, with its help line", async () => {
    await openScreen(stubDeps(routesFor({ status: 204 })));
    const box = screen.getByLabelText(RESET_MARK_LABEL) as HTMLInputElement;
    expect(box.type).toBe("checkbox");
    expect(box.checked).toBe(false);
    expect(RESET_MARK_HELP).toBe("Use after clearing an account the importer reported as in use");
    expect(screen.getByText(RESET_MARK_HELP)).not.toBeNull();
    expect(box.getAttribute("aria-describedby")).toBe(screen.getByText(RESET_MARK_HELP).id);
  });

  it("pin 46b: the request has no markForSetupCode when the box is off, and true when it is ticked", async () => {
    const off = stubDeps(routesFor({ status: 204 }));
    const first = await openScreen(off);
    fill(ADDRESS, TICKET);
    await confirm();
    await screen.findByText(RESET_DONE_MESSAGE);
    const offBody = callsTo(off, RESET_PATH)[0]!.body as Record<string, unknown>;
    expect("markForSetupCode" in offBody).toBe(false);
    expect(callsTo(off, RESET_PATH)[0]!.rawBody).not.toContain("markForSetupCode");
    first.unmount();

    const on = stubDeps(routesFor({ status: 204 }));
    await openScreen(on);
    fill(ADDRESS, TICKET);
    fireEvent.click(screen.getByLabelText(RESET_MARK_LABEL));
    await confirm();
    await screen.findByText(RESET_DONE_MESSAGE);
    const onBody = callsTo(on, RESET_PATH)[0]!.body as Record<string, unknown>;
    expect(onBody.markForSetupCode).toBe(true);
    expect(Object.keys(onBody).sort()).toEqual([
      "assertion",
      "email",
      "markForSetupCode",
      "ticketReference",
    ]);
  });

  it("restates the mark in the dialog only when the box is ticked", async () => {
    await openScreen(stubDeps(routesFor({ status: 204 })));
    fill(ADDRESS, TICKET);
    const plain = await openDialog();
    expect(plain.textContent).not.toContain(RESET_DIALOG_MARK_NOTE);
    fireEvent.click(within(plain).getByRole("button", { name: RESET_DIALOG_CANCEL_LABEL }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

    fireEvent.click(screen.getByLabelText(RESET_MARK_LABEL));
    const marked = await openDialog();
    expect(marked.textContent).toContain(RESET_DIALOG_MARK_NOTE);
  });

  it("unticks the box after every outcome, so the next person is not marked by mistake", async () => {
    for (const reset of [{ status: 204 }, { status: 404 }, { status: 500 }]) {
      const deps = stubDeps(routesFor(reset));
      const { unmount } = await openScreen(deps);
      fill(ADDRESS, TICKET);
      fireEvent.click(screen.getByLabelText(RESET_MARK_LABEL));
      await confirm();
      await screen.findByRole(reset.status === 204 ? "status" : "alert");
      expect((screen.getByLabelText(RESET_MARK_LABEL) as HTMLInputElement).checked).toBe(false);
      unmount();
    }
  });

  it("passes axe with the checkbox off and ticked", async () => {
    const { container } = await openScreen(stubDeps(routesFor({ status: 204 })));
    const options = { rules: { "color-contrast": { enabled: false } } };
    let results = await axe.run(container, options);
    expect(results.violations).toEqual([]);
    fireEvent.click(screen.getByLabelText(RESET_MARK_LABEL));
    results = await axe.run(container, options);
    expect(results.violations).toEqual([]);
    fill(ADDRESS, TICKET);
    await openDialog();
    results = await axe.run(document.body, options);
    expect(results.violations).toEqual([]);
  });

  it("passes axe on the screen, on the open dialog and with each kind of message", async () => {
    const deps = stubDeps(routesFor({ status: 204 }));
    const { container } = await openScreen(deps);
    const options = { rules: { "color-contrast": { enabled: false } } };

    let results = await axe.run(container, options);
    expect(results.violations).toEqual([]);

    fill(ADDRESS, TICKET);
    await openDialog();
    results = await axe.run(document.body, options);
    expect(results.violations).toEqual([]);

    fireEvent.click(screen.getByRole("button", { name: RESET_DIALOG_CONFIRM_LABEL }));
    await screen.findByText(RESET_DONE_MESSAGE);
    results = await axe.run(container, options);
    expect(results.violations).toEqual([]);

    fill(ADDRESS, "ab");
    fireEvent.click(screen.getByRole("button", { name: RESET_BUTTON_LABEL }));
    await screen.findByText(RESET_TICKET_INVALID_MESSAGE);
    results = await axe.run(container, options);
    expect(results.violations).toEqual([]);
  }, 30_000);
});

describe("Second-factor reset navigation (needs the reset permission)", () => {
  afterEach(() => {
    history.replaceState(null, "", "#/");
  });

  const directory = {
    "GET /v1/ops/directory": { status: 200, body: { organisations: [], truncated: false } },
  };

  it("shows the link and the screen when me grants ops.second_factor.reset", async () => {
    const deps = stubDeps({ "GET /v1/ops/me": meOk, ...directory });
    renderAt("#/", deps);
    expect(await screen.findByRole("link", { name: RESET_HEADING })).not.toBeNull();
  });

  it("shows the link when me lists the platform_security role, as the real answer does", async () => {
    const deps = stubDeps({
      "GET /v1/ops/me": { status: 200, body: { roles: ["platform_security"] } },
      ...directory,
    });
    renderAt("#/", deps);
    expect(await screen.findByRole("link", { name: RESET_HEADING })).not.toBeNull();
  });

  it("shows neither the link nor the screen to an operator without the permission", async () => {
    for (const body of [
      { roleKeys: ["ops.directory.view"] },
      { roles: ["platform_support"] },
      { roles: ["platform_admin"] },
      {},
    ]) {
      const deps = stubDeps({ "GET /v1/ops/me": { status: 200, body }, ...directory });
      const { unmount } = renderAt("#/second-factor-reset", deps);
      // They land on the directory instead, and the navigation has no reset link.
      await screen.findByRole("heading", { level: 1, name: "Directory" });
      expect(screen.queryByRole("link", { name: RESET_HEADING })).toBeNull();
      expect(screen.queryByRole("heading", { name: RESET_HEADING })).toBeNull();
      expect(location.hash).toBe("#/");
      unmount();
      history.replaceState(null, "", "#/");
    }
  });

  it("shows the link after a fresh sign-in, from the roles me then reports", async () => {
    const deps = stubDeps({
      "GET /v1/ops/me": [
        { status: 401 },
        { status: 401 },
        { status: 200, body: { roles: ["platform_security"] } },
      ],
      "POST /v1/ops/session/refresh": { status: 401 },
      "POST /v1/ops/passkey/authenticate/options": { status: 200, body: sampleOptions },
      "POST /v1/ops/passkey/authenticate/verify": { status: 200, body: { expiresIn: 900 } },
      ...directory,
    });
    renderAt("#/sign-in", deps);
    fireEvent.click(await screen.findByRole("button", { name: "Sign in with a passkey" }));
    await screen.findByRole("heading", { level: 1, name: "Directory" });
    expect(await screen.findByRole("link", { name: RESET_HEADING })).not.toBeNull();
  });
});
