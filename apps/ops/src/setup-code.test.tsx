import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import axe from "axe-core";
import { afterEach, describe, expect, it, vi } from "vitest";

import { decode } from "./base64url.js";
import {
  BEFORE_YOU_START_HEADING,
  BEFORE_YOU_START_STEPS,
  SETUP_BEFORE_EXTRA_STEP,
  SETUP_PANEL_TITLE,
  GENERIC_ERROR_MESSAGE,
  RESET_EMAIL_INVALID_MESSAGE,
  RESET_HEADING,
  RESET_LOST_MESSAGE,
  RESET_NOT_FOUND_MESSAGE,
  RESET_OPERATOR_TARGET_MESSAGE,
  RESET_PASSKEY_FAILED_MESSAGE,
  RESET_TICKET_INVALID_MESSAGE,
  SESSION_ENDED_MESSAGE,
  SETUP_BAD_REQUEST_MESSAGE,
  SETUP_BUTTON_LABEL,
  SETUP_CODE_HIDE_LABEL,
  SETUP_CODE_INSTRUCTION,
  SETUP_DIALOG_CANCEL_LABEL,
  SETUP_DIALOG_CONFIRM_LABEL,
  SETUP_DIALOG_TITLE,
  SETUP_EMAIL_LABEL,
  SETUP_FORBIDDEN_MESSAGE,
  SETUP_HEADING,
  SETUP_NOT_REQUIRED_MESSAGE,
  SETUP_SELF_MESSAGE,
  SETUP_TICKET_HINT,
  SETUP_TICKET_LABEL,
} from "./messages.js";
import { renderAt, stored, stubDeps, watchStorage, type StubRoutes } from "./test-support.js";

const ADDRESS = "member@parish.example.test";
const TICKET = "SUP-1234";
const OPTIONS_PATH = "/v1/ops/second-factor/setup-code/options";
const ISSUE_PATH = "/v1/ops/second-factor/setup-code";
const SCREEN_HASH = "#/second-factor-setup-code";

// Built at runtime, so no secret scanner sees a literal code.
const CODE = ["ABCD", "EFGH", "JKLM", "NPQR"].join("-");

const sampleOptions = {
  challenge: "dGVzdC1jaGFsbGVuZ2U",
  rpId: "ops.example.test",
  userVerification: "required",
};

const meOk = {
  status: 200,
  body: { roleKeys: ["ops.directory.view", "ops.second_factor.setup_code"] },
};

const directory = {
  "GET /v1/ops/directory": { status: 200, body: { organisations: [], truncated: false } },
};

function routesFor(issue: StubRoutes[string]): StubRoutes {
  return {
    "GET /v1/ops/me": meOk,
    [`POST ${OPTIONS_PATH}`]: { status: 200, body: sampleOptions },
    [`POST ${ISSUE_PATH}`]: issue,
    ...directory,
  };
}

const issued = { status: 200, body: { code: CODE }, headers: { "cache-control": "no-store" } };

async function openScreen(deps: ReturnType<typeof stubDeps>) {
  const view = renderAt(SCREEN_HASH, deps);
  await screen.findByRole("heading", { level: 1, name: SETUP_HEADING });
  return view;
}

function emailField(): HTMLInputElement {
  return screen.getByLabelText(SETUP_EMAIL_LABEL) as HTMLInputElement;
}

function ticketField(): HTMLInputElement {
  return screen.getByLabelText(SETUP_TICKET_LABEL) as HTMLInputElement;
}

function fill(email: string, ticket: string) {
  fireEvent.change(emailField(), { target: { value: email } });
  fireEvent.change(ticketField(), { target: { value: ticket } });
}

async function openDialog() {
  const trigger = screen.getByRole("button", { name: SETUP_BUTTON_LABEL });
  trigger.focus(); // a user's click or key press lands on the button first
  fireEvent.click(trigger);
  return await screen.findByRole("dialog", { name: SETUP_DIALOG_TITLE });
}

async function confirm() {
  const dialog = await openDialog();
  fireEvent.click(within(dialog).getByRole("button", { name: SETUP_DIALOG_CONFIRM_LABEL }));
}

async function runIssue(deps: ReturnType<typeof stubDeps>, email = ADDRESS, ticket = TICKET) {
  await openScreen(deps);
  fill(email, ticket);
  await confirm();
}

function callsTo(deps: ReturnType<typeof stubDeps>, path: string) {
  return deps.calls.filter((c) => c.path === path);
}

describe("Issue set-up code screen", () => {
  afterEach(() => {
    history.replaceState(null, "", "#/");
    vi.restoreAllMocks();
  });

  it("is reachable from the navigation for an operator who may issue set-up codes", async () => {
    const deps = stubDeps({ "GET /v1/ops/me": meOk, ...directory });
    renderAt("#/", deps);
    const link = await screen.findByRole("link", { name: SETUP_HEADING });
    expect(link.getAttribute("href")).toBe(SCREEN_HASH);
    fireEvent.click(link);
    await screen.findByRole("heading", { level: 1, name: SETUP_HEADING });
  });

  it("sends a signed-out visitor to sign in", async () => {
    const deps = stubDeps({
      "GET /v1/ops/me": { status: 401 },
      "POST /v1/ops/session/refresh": { status: 401 },
    });
    renderAt(SCREEN_HASH, deps);
    await screen.findByRole("heading", { level: 1, name: "Sign in" });
  });

  it("labels both fields, hints the ticket format and focuses the heading", async () => {
    await openScreen(stubDeps(routesFor(issued)));
    expect(emailField().type).toBe("email");
    expect(emailField().autocomplete).toBe("off");
    expect(ticketField().getAttribute("aria-describedby")).not.toBeNull();
    expect(screen.getByText(SETUP_TICKET_HINT)).not.toBeNull();
    await waitFor(() =>
      expect(document.activeElement).toBe(screen.getByRole("heading", { level: 1 })),
    );
  });

  it("puts the form in a panel with a Before you start checklist: four steps and the read-out step", async () => {
    await openScreen(stubDeps(routesFor(issued)));
    expect(screen.getAllByRole("heading", { level: 1 })).toHaveLength(1);
    expect(screen.getByRole("heading", { level: 2, name: SETUP_PANEL_TITLE })).not.toBeNull();
    const heading = screen.getByRole("heading", { level: 2, name: BEFORE_YOU_START_HEADING });
    const panel = heading.closest("section") as HTMLElement;
    const items = within(panel)
      .getAllByRole("listitem")
      .map((li) => li.textContent);
    expect(items).toEqual([...BEFORE_YOU_START_STEPS, SETUP_BEFORE_EXTRA_STEP]);
    expect(within(panel).queryByText(/pending Community Admin invitation/i)).toBeNull();
  });

  it("keeps the code above the form panel", async () => {
    await runIssue(stubDeps(routesFor(issued)));
    const live = await screen.findByRole("status");
    const formPanel = screen
      .getByRole("heading", { level: 2, name: SETUP_PANEL_TITLE })
      .closest("section") as HTMLElement;
    expect(live.compareDocumentPosition(formPanel) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it("asks to confirm first, restating the effect, and sends nothing until then", async () => {
    const deps = stubDeps(routesFor(issued));
    await openScreen(deps);
    fill(ADDRESS, TICKET);
    const dialog = await openDialog();
    const text = dialog.textContent ?? "";
    expect(text).toContain("set-up code");
    expect(text).toContain("shown once");
    expect(text).toContain("earlier code");
    expect(text).toContain("your own passkey");
    expect(text).not.toContain(ADDRESS);
    expect(callsTo(deps, OPTIONS_PATH)).toHaveLength(0);
    expect(callsTo(deps, ISSUE_PATH)).toHaveLength(0);
    expect(deps.credentials.get).not.toHaveBeenCalled();
  });

  it("Cancel and Escape send nothing, keep the form and return focus to the button", async () => {
    const deps = stubDeps(routesFor(issued));
    await openScreen(deps);
    fill(ADDRESS, TICKET);

    const first = await openDialog();
    fireEvent.click(within(first).getByRole("button", { name: SETUP_DIALOG_CANCEL_LABEL }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

    const second = await openDialog();
    fireEvent.keyDown(second, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await waitFor(() =>
      expect(document.activeElement).toBe(screen.getByRole("button", { name: SETUP_BUTTON_LABEL })),
    );

    expect(emailField().value).toBe(ADDRESS);
    expect(callsTo(deps, OPTIONS_PATH)).toHaveLength(0);
    expect(callsTo(deps, ISSUE_PATH)).toHaveLength(0);
  });

  it("hides the page behind the open dialog from assistive technology", async () => {
    await openScreen(stubDeps(routesFor(issued)));
    fill(ADDRESS, TICKET);
    expect(screen.getByRole("button", { name: SETUP_BUTTON_LABEL })).not.toBeNull();
    const dialog = await openDialog();
    await waitFor(() => expect(dialog.contains(document.activeElement)).toBe(true));
    expect(screen.queryByRole("button", { name: SETUP_BUTTON_LABEL })).toBeNull();
  });

  it("wraps focus inside the open dialog on Tab and Shift+Tab", async () => {
    await openScreen(stubDeps(routesFor(issued)));
    fill(ADDRESS, TICKET);
    const dialog = await openDialog();
    await waitFor(() => expect(dialog.contains(document.activeElement)).toBe(true));

    // jsdom does not move focus on a key press. Tab from the last control lands on the guard just
    // after the dialog; Shift+Tab from the first control lands on the guard just before it. The
    // trap must send focus back in.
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
    const deps = stubDeps(routesFor(issued));
    await runIssue(deps);
    await screen.findByText(CODE);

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

    const sent = callsTo(deps, ISSUE_PATH);
    expect(sent).toHaveLength(1);
    expect(sent[0]!.method).toBe("POST");
    const body = sent[0]!.body as Record<string, unknown>;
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

  it("shows the code once, announced, with the instruction, and empties both fields", async () => {
    const deps = stubDeps(routesFor(issued));
    await runIssue(deps);
    const live = await screen.findByRole("status");
    expect(live.textContent).toContain(SETUP_CODE_INSTRUCTION);
    expect(live.textContent).toContain(CODE);
    expect(SETUP_CODE_INSTRUCTION).toBe(
      "Read this code to the person on the phone number on record. It works once and expires in 7 days. It will not be shown again.",
    );
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(emailField().value).toBe("");
    expect(ticketField().value).toBe("");
    expect(document.body.textContent).not.toContain(ADDRESS);
    await waitFor(() => expect(document.activeElement).toBe(live));
  });

  it("gives the code panel a primary border, and icons to Done and Issue set-up code", async () => {
    const deps = stubDeps(routesFor(issued));
    await runIssue(deps);
    const live = await screen.findByRole("status");
    expect(live.className).toContain("border-primary");
    expect(
      screen.getByRole("button", { name: SETUP_CODE_HIDE_LABEL }).querySelector("svg"),
    ).not.toBeNull();
    expect(
      screen.getByRole("button", { name: SETUP_BUTTON_LABEL }).querySelector("svg"),
    ).not.toBeNull();
  });

  it("hides the code when the operator says they are done, and keeps the form empty", async () => {
    const deps = stubDeps(routesFor(issued));
    await runIssue(deps);
    await screen.findByText(CODE);
    fireEvent.click(screen.getByRole("button", { name: SETUP_CODE_HIDE_LABEL }));
    expect(document.body.textContent).not.toContain(CODE);
    expect(screen.queryByRole("status")).toBeNull();
    await waitFor(() =>
      expect(document.activeElement).toBe(screen.getByRole("heading", { level: 1 })),
    );
    expect(emailField().value).toBe("");
    expect(ticketField().value).toBe("");
  });

  it("pin 46: the code is gone from the document after leaving the screen, and after coming back", async () => {
    const deps = stubDeps(routesFor(issued));
    await runIssue(deps);
    await screen.findByText(CODE);

    // Leave through the navigation: the code is nowhere in the document.
    fireEvent.click(screen.getByRole("link", { name: "Directory" }));
    await screen.findByRole("heading", { level: 1, name: "Directory" });
    expect(document.body.textContent).not.toContain(CODE);
    expect(document.body.textContent).not.toContain(SETUP_CODE_INSTRUCTION);

    // Come back: the screen starts empty, with no code and no address.
    fireEvent.click(screen.getByRole("link", { name: SETUP_HEADING }));
    await screen.findByRole("heading", { level: 1, name: SETUP_HEADING });
    expect(document.body.textContent).not.toContain(CODE);
    expect(screen.queryByRole("status")).toBeNull();
    expect(emailField().value).toBe("");
    expect(ticketField().value).toBe("");
  });

  it("a new attempt removes the code of the last one", async () => {
    const deps = stubDeps({
      ...routesFor([issued, { status: 404 }]),
    });
    await runIssue(deps);
    await screen.findByText(CODE);
    fill(ADDRESS, TICKET);
    await confirm();
    await screen.findByText(RESET_NOT_FOUND_MESSAGE);
    expect(document.body.textContent).not.toContain(CODE);
  });

  const answerCases: Array<{
    name: string;
    issue: StubRoutes[string];
    message: string;
  }> = [
    { name: "400", issue: { status: 400 }, message: SETUP_BAD_REQUEST_MESSAGE },
    { name: "403 plain", issue: { status: 403 }, message: SETUP_FORBIDDEN_MESSAGE },
    {
      name: "403 fresh_required",
      issue: { status: 403, body: { error: "fresh_required" } },
      message: RESET_PASSKEY_FAILED_MESSAGE,
    },
    { name: "404", issue: { status: 404 }, message: RESET_NOT_FOUND_MESSAGE },
    {
      name: "409 setup_code_not_required",
      issue: { status: 409, body: { error: "setup_code_not_required" } },
      message: SETUP_NOT_REQUIRED_MESSAGE,
    },
    {
      name: "422 operator_target",
      issue: { status: 422, body: { error: "operator_target" } },
      message: RESET_OPERATOR_TARGET_MESSAGE,
    },
    {
      name: "422 self_issue",
      issue: { status: 422, body: { error: "self_issue" } },
      message: SETUP_SELF_MESSAGE,
    },
    { name: "422 other", issue: { status: 422 }, message: RESET_LOST_MESSAGE },
    { name: "500", issue: { status: 500 }, message: RESET_LOST_MESSAGE },
    { name: "502", issue: { status: 502 }, message: RESET_LOST_MESSAGE },
    { name: "200 without a code", issue: { status: 200, body: {} }, message: RESET_LOST_MESSAGE },
    {
      name: "network failure after the request was sent",
      issue: () => {
        throw new Error("network down");
      },
      message: RESET_LOST_MESSAGE,
    },
  ];

  it.each(answerCases)(
    "shows the $name answer's message, announced, and clears the address",
    async (c) => {
      const deps = stubDeps(routesFor(c.issue));
      const { unmount } = await openScreen(deps);
      fill(ADDRESS, TICKET);
      await confirm();
      const live = await screen.findByRole("alert");
      expect(live.textContent, c.name).toBe(c.message);
      expect(emailField().value, c.name).toBe("");
      expect(screen.queryByRole("dialog"), c.name).toBeNull();
      expect(document.body.textContent, c.name).not.toContain(ADDRESS);
      expect(document.body.textContent, c.name).not.toContain(CODE);
      unmount();
    },
  );

  it("says what to do after a lost answer", () => {
    expect(RESET_LOST_MESSAGE).toBe(
      "We couldn't confirm the result. Check the runbook before trying again.",
    );
  });

  it("refuses a malformed ticket before the dialog, with the ticket message on the field", async () => {
    const deps = stubDeps(routesFor(issued));
    await openScreen(deps);
    fill(ADDRESS, "ab");
    fireEvent.click(screen.getByRole("button", { name: SETUP_BUTTON_LABEL }));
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
    const deps = stubDeps(routesFor(issued));
    await openScreen(deps);
    for (const bad of ["", "no-at-sign", "a b@parish.example.test", "x@"]) {
      fill(bad, TICKET);
      fireEvent.click(screen.getByRole("button", { name: SETUP_BUTTON_LABEL }));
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
      const deps = stubDeps(routesFor(issued));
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
      expect(callsTo(deps, ISSUE_PATH)).toHaveLength(0);
      expect(emailField().value).toBe("");
      expect(document.body.textContent).not.toContain(ADDRESS);
      unmount();
    }
  });

  it("answers a failed options request with the generic message and sends no request", async () => {
    for (const options of [{ status: 500 }, { status: 200, body: { challenge: "dGVzdA" } }]) {
      const deps = stubDeps({
        ...routesFor(issued),
        [`POST ${OPTIONS_PATH}`]: options,
      });
      const { unmount } = await openScreen(deps);
      fill(ADDRESS, TICKET);
      await confirm();
      expect((await screen.findByRole("alert")).textContent).toBe(GENERIC_ERROR_MESSAGE);
      expect(callsTo(deps, ISSUE_PATH)).toHaveLength(0);
      expect(emailField().value).toBe("");
      unmount();
    }
  });

  it("answers the options route's plain 403 with the not-allowed message", async () => {
    const deps = stubDeps({
      ...routesFor(issued),
      [`POST ${OPTIONS_PATH}`]: { status: 403 },
    });
    await runIssue(deps);
    expect((await screen.findByRole("alert")).textContent).toBe(SETUP_FORBIDDEN_MESSAGE);
    expect(deps.credentials.get).not.toHaveBeenCalled();
    expect(emailField().value).toBe("");
  });

  it("a session that has ended goes back to sign-in with the ended message", async () => {
    const deps = stubDeps({
      ...routesFor(issued),
      [`POST ${OPTIONS_PATH}`]: { status: 401 },
      "POST /v1/ops/session/refresh": { status: 401 },
    });
    await runIssue(deps);
    await screen.findByRole("heading", { level: 1, name: "Sign in" });
    expect((await screen.findByRole("alert")).textContent).toBe(SESSION_ENDED_MESSAGE);
    expect(document.body.textContent).not.toContain(ADDRESS);
  });

  it("refreshes once on a 401 and carries on", async () => {
    const deps = stubDeps({
      ...routesFor(issued),
      [`POST ${OPTIONS_PATH}`]: [
        { status: 401 },
        { status: 401 },
        { status: 200, body: sampleOptions },
      ],
      "POST /v1/ops/session/refresh": { status: 200 },
    });
    await runIssue(deps);
    await screen.findByText(CODE);
    expect(callsTo(deps, "/v1/ops/session/refresh")).toHaveLength(1);
  });

  it("an issue POST that answers 401 is refreshed and repeated: one passkey prompt, then the code", async () => {
    const deps = stubDeps({
      ...routesFor([{ status: 401 }, { status: 401 }, issued]),
      "POST /v1/ops/session/refresh": { status: 200 },
    });
    await runIssue(deps);
    await screen.findByText(CODE);

    expect(deps.credentials.get).toHaveBeenCalledTimes(1);
    expect(callsTo(deps, OPTIONS_PATH)).toHaveLength(1);
    expect(callsTo(deps, "/v1/ops/session/refresh")).toHaveLength(1);
    // The same body, with the same assertion, is repeated: the screen never asks for a second one.
    const sent = callsTo(deps, ISSUE_PATH);
    expect(sent).toHaveLength(3);
    expect(sent[1]!.rawBody).toBe(sent[0]!.rawBody);
    expect(sent[2]!.rawBody).toBe(sent[0]!.rawBody);
    expect(emailField().value).toBe("");
  });

  it("an issue POST whose refresh answers 401 ends the session and shows no code", async () => {
    const deps = stubDeps({
      ...routesFor([{ status: 401 }, { status: 401 }]),
      "POST /v1/ops/session/refresh": { status: 401 },
    });
    await runIssue(deps);
    await screen.findByRole("heading", { level: 1, name: "Sign in" });
    expect((await screen.findByRole("alert")).textContent).toBe(SESSION_ENDED_MESSAGE);

    expect(deps.credentials.get).toHaveBeenCalledTimes(1);
    expect(callsTo(deps, "/v1/ops/session/refresh")).toHaveLength(1);
    expect(callsTo(deps, ISSUE_PATH)).toHaveLength(2);
    expect(document.body.textContent).not.toContain(ADDRESS);
    expect(document.body.textContent).not.toContain(CODE);
  });

  it("ignores a second confirm while the passkey step is running", async () => {
    let release!: (credential: unknown) => void;
    const deps = stubDeps(routesFor(issued));
    deps.credentials.get.mockReturnValue(
      new Promise((resolve) => {
        release = resolve;
      }),
    );
    await openScreen(deps);
    fill(ADDRESS, TICKET);
    const dialog = await openDialog();
    const confirmButton = within(dialog).getByRole("button", { name: SETUP_DIALOG_CONFIRM_LABEL });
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
    await screen.findByText(CODE);
    expect(callsTo(deps, ISSUE_PATH)).toHaveLength(1);
  });

  it("moves focus to the message after an error", async () => {
    const deps = stubDeps(routesFor({ status: 404 }));
    await runIssue(deps);
    const alert = await screen.findByRole("alert");
    await waitFor(() => expect(document.activeElement).toBe(alert));
  });

  it("keeps the address, ticket and code out of the URL, storage, title, console and cookies", async () => {
    const watcher = watchStorage();
    const consoleSpies = (["log", "info", "warn", "error", "debug"] as const).map((m) =>
      vi.spyOn(console, m).mockImplementation(() => {}),
    );
    const titleBefore = document.title;
    try {
      const deps = stubDeps(routesFor(issued));
      await runIssue(deps);
      await screen.findByText(CODE);

      expect(watcher.calls).toHaveLength(0);
      expect(stored()).toEqual({ local: 0, session: 0 });
      for (const secret of ["member", TICKET, CODE]) {
        expect(location.href).not.toContain(secret);
        expect(document.title).not.toContain(secret);
        expect(document.cookie).not.toContain(secret);
      }
      expect(document.title).toBe(titleBefore);
      for (const spy of consoleSpies) {
        expect(spy).not.toHaveBeenCalled();
      }
    } finally {
      watcher.restore();
    }
  });

  it("passes axe on the screen, on the open dialog, with the code and with an error", async () => {
    const deps = stubDeps(routesFor([issued, { status: 404 }]));
    const { container } = await openScreen(deps);
    const options = { rules: { "color-contrast": { enabled: false } } };

    let results = await axe.run(container, options);
    expect(results.violations).toEqual([]);

    fill(ADDRESS, TICKET);
    await openDialog();
    results = await axe.run(document.body, options);
    expect(results.violations).toEqual([]);

    fireEvent.click(screen.getByRole("button", { name: SETUP_DIALOG_CONFIRM_LABEL }));
    await screen.findByText(CODE);
    results = await axe.run(container, options);
    expect(results.violations).toEqual([]);

    fill(ADDRESS, "ab");
    fireEvent.click(screen.getByRole("button", { name: SETUP_BUTTON_LABEL }));
    await screen.findByText(RESET_TICKET_INVALID_MESSAGE);
    results = await axe.run(container, options);
    expect(results.violations).toEqual([]);
  }, 30_000);
});

describe("Issue set-up code navigation (needs the set-up code permission)", () => {
  afterEach(() => {
    history.replaceState(null, "", "#/");
  });

  it("shows the link and the screen when me grants ops.second_factor.setup_code, and no reset link", async () => {
    const deps = stubDeps({ "GET /v1/ops/me": meOk, ...directory });
    renderAt("#/", deps);
    expect(await screen.findByRole("link", { name: SETUP_HEADING })).not.toBeNull();
    expect(screen.queryByRole("link", { name: RESET_HEADING })).toBeNull();
  });

  it("shows both links when me lists the platform_security role, as the real answer does", async () => {
    const deps = stubDeps({
      "GET /v1/ops/me": { status: 200, body: { roles: ["platform_security"] } },
      ...directory,
    });
    renderAt("#/", deps);
    expect(await screen.findByRole("link", { name: SETUP_HEADING })).not.toBeNull();
    expect(screen.getByRole("link", { name: RESET_HEADING })).not.toBeNull();
  });

  it("shows neither the link nor the screen to an operator without the permission", async () => {
    for (const body of [
      { roleKeys: ["ops.directory.view", "ops.second_factor.reset"] },
      { roles: ["platform_support"] },
      { roles: ["platform_admin"] },
      {},
    ]) {
      const deps = stubDeps({ "GET /v1/ops/me": { status: 200, body }, ...directory });
      const { unmount } = renderAt(SCREEN_HASH, deps);
      // They land on the directory instead, and the navigation has no set-up code link.
      await screen.findByRole("heading", { level: 1, name: "Directory" });
      expect(screen.queryByRole("link", { name: SETUP_HEADING })).toBeNull();
      expect(screen.queryByRole("heading", { name: SETUP_HEADING })).toBeNull();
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
    expect(await screen.findByRole("link", { name: SETUP_HEADING })).not.toBeNull();
  });
});
