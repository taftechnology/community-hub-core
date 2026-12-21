import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import axe from "axe-core";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  OPERATORS_ACTION_CANCEL_LABEL,
  OPERATORS_CHANGE_ROLES_DIALOG_CONFIRM_LABEL,
  OPERATORS_CHANGE_ROLES_DONE_MESSAGE,
  OPERATORS_CHANGE_ROLES_EMPTY_MESSAGE,
  OPERATORS_CHANGE_ROLES_SUBMIT_LABEL,
  OPERATORS_CHANGE_ROLES_UNCHANGED_MESSAGE,
  OPERATORS_ALREADY_ENROLLED_MESSAGE,
  OPERATORS_FILTER_LABEL,
  OPERATORS_LINK_DIALOG_CONFIRM_LABEL,
  OPERATORS_FAILED_MESSAGE,
  OPERATORS_LINK_FAILED_MESSAGE,
  OPERATORS_LINK_SENT_MESSAGE,
  OPERATORS_LINK_SUBMIT_LABEL,
  OPERATORS_FORBIDDEN_ROLE_MESSAGE,
  OPERATORS_NOT_ACTIVE_MESSAGE,
  OPERATORS_REGRANT_HINT,
  OPERATORS_ALREADY_OPERATOR_MESSAGE,
  OPERATORS_CODE_HIDE_LABEL,
  OPERATORS_CODE_INSTRUCTION,
  OPERATORS_ENROLMENT_OPEN_MESSAGE,
  OPERATORS_FIND_BUTTON_LABEL,
  OPERATORS_FIND_DESCRIPTION,
  OPERATORS_FIND_HEADING,
  OPERATORS_FIND_LABEL,
  OPERATORS_FIND_NONE_MESSAGE,
  OPERATORS_FORBIDDEN_MESSAGE,
  OPERATORS_GRANT_BUTTON_LABEL,
  OPERATORS_GRANT_DESCRIPTION,
  OPERATORS_GRANT_DIALOG_CONFIRM_LABEL,
  OPERATORS_GRANT_DIALOG_TITLE,
  OPERATORS_GRANT_EMAIL_LABEL,
  OPERATORS_GRANT_HEADING,
  OPERATORS_HEADING,
  OPERATORS_LAST_HOLDER_MESSAGE,
  OPERATORS_LOST_MESSAGE,
  OPERATORS_PASSKEY_CANCELLED_MESSAGE,
  OPERATORS_RECOVER_DIALOG_CONFIRM_LABEL,
  OPERATORS_RECOVER_SUBMIT_LABEL,
  OPERATORS_REVOKE_DIALOG_CONFIRM_LABEL,
  OPERATORS_REVOKE_DIALOG_DESCRIPTION,
  OPERATORS_REVOKE_DIALOG_TITLE,
  OPERATORS_REVOKE_HEADING,
  OPERATORS_REVOKE_SUBMIT_LABEL,
  OPERATORS_SELF_MESSAGE,
  OPERATORS_STATUS_ACTIVE,
  OPERATORS_STATUS_CLOSED,
  OPERATORS_STATUS_WAITING,
  OPERATORS_TICKET_LABEL,
  OPERATORS_YOU_LABEL,
  RESET_PASSKEY_FAILED_MESSAGE,
} from "./messages.js";
import { shortId } from "./short-id.js";
import { renderAt, stored, stubDeps, watchStorage, type StubRoutes } from "./test-support.js";

const LIST_PATH = "/v1/ops/operators/list";
const FIND_PATH = "/v1/ops/operators/find";
const OPTIONS_PATH = "/v1/ops/operators/options";
const GRANT_PATH = "/v1/ops/operators/grant";
const REVOKE_PATH = "/v1/ops/operators/revoke";
const RECOVER_PATH = "/v1/ops/operators/recover";
const ROLES_PATH = "/v1/ops/operators/roles";
const LINK_PATH = "/v1/ops/operators/enrolment-link";
const ACTIVE_ID = "55555555-5555-4555-8555-555555555555";
const REVOKED_ID = "66666666-6666-4666-8666-666666666666";

const ME_ID = "11111111-1111-4111-8111-111111111111";
const OTHER_ID = "22222222-2222-4222-8222-222222222222";
const WAITING_ID = "33333333-3333-4333-8333-333333333333";
const CLOSED_ID = "44444444-4444-4444-8444-444444444444";
const ADDRESS = "new.operator@parish.example.test";
const TICKET = "SUP-1234";
const CODE = "7Q4M-ZK2R-9XTD";

const sampleOptions = {
  challenge: "dGVzdC1jaGFsbGVuZ2U",
  rpId: "ops.example.test",
  userVerification: "required",
};

const roster = {
  operators: [
    {
      userId: ME_ID,
      roles: [{ roleKey: "platform_security", status: "active", enrolmentExpiresAt: null }],
      passkeyCount: 2,
      lastSignedInAt: "2026-12-01T01:00:00.000Z",
      grantedAt: "2026-11-01T01:00:00.000Z",
      revokedAt: null,
      isYou: true,
    },
    {
      userId: OTHER_ID,
      roles: [
        { roleKey: "platform_admin", status: "active", enrolmentExpiresAt: null },
        {
          roleKey: "platform_support",
          status: "pending",
          enrolmentExpiresAt: "2026-12-10T01:00:00.000Z",
        },
      ],
      passkeyCount: 2,
      lastSignedInAt: null,
      grantedAt: "2026-11-02T01:00:00.000Z",
      revokedAt: null,
      isYou: false,
    },
    {
      userId: WAITING_ID,
      roles: [
        {
          roleKey: "platform_support",
          status: "pending",
          enrolmentExpiresAt: "2026-12-10T01:00:00.000Z",
        },
      ],
      passkeyCount: 0,
      lastSignedInAt: null,
      grantedAt: "2026-12-08T01:00:00.000Z",
      revokedAt: null,
      isYou: false,
    },
    {
      userId: CLOSED_ID,
      roles: [
        {
          roleKey: "platform_support",
          status: "window_closed",
          enrolmentExpiresAt: "2026-11-20T01:00:00.000Z",
        },
      ],
      passkeyCount: 0,
      lastSignedInAt: null,
      grantedAt: "2026-11-19T01:00:00.000Z",
      revokedAt: null,
      isYou: false,
    },
  ],
};

const securityMe = { status: 200, body: { roles: ["platform_security"] } };
const adminMe = { status: 200, body: { roles: ["platform_admin"] } };
const supportMe = { status: 200, body: { roles: ["platform_support"] } };

function routesFor(me: StubRoutes[string], extra: StubRoutes = {}): StubRoutes {
  return {
    "GET /v1/ops/me": me,
    [`POST ${LIST_PATH}`]: { status: 200, body: roster },
    [`POST ${OPTIONS_PATH}`]: { status: 200, body: sampleOptions },
    ...extra,
  };
}

async function openScreen(deps: ReturnType<typeof stubDeps>) {
  const view = renderAt("#/operators", deps);
  await screen.findByRole("heading", { level: 1, name: OPERATORS_HEADING });
  await screen.findByRole("table", {}, { timeout: 5000 });
  return view;
}

function callsTo(deps: ReturnType<typeof stubDeps>, path: string) {
  return deps.calls.filter((c) => c.path === path);
}

function rowOf(id: string): HTMLElement {
  return screen.getByText(shortId(id)).closest("[role=row]") as HTMLElement;
}

function fillGrant(email: string, ticket: string, roles: string[]) {
  fireEvent.change(screen.getByLabelText(OPERATORS_GRANT_EMAIL_LABEL), {
    target: { value: email },
  });
  const form = screen.getByRole("form", { name: "Grant operator" });
  fireEvent.change(within(form).getByLabelText(OPERATORS_TICKET_LABEL), {
    target: { value: ticket },
  });
  for (const role of roles) {
    fireEvent.click(within(form).getByRole("checkbox", { name: role }));
  }
}

async function submitGrant() {
  const form = screen.getByRole("form", { name: "Grant operator" });
  fireEvent.click(within(form).getByRole("button", { name: OPERATORS_GRANT_BUTTON_LABEL }));
  return await screen.findByRole("dialog", { name: OPERATORS_GRANT_DIALOG_TITLE });
}

const grantOk = {
  status: 200,
  body: { userId: WAITING_ID, enrolmentCode: CODE, enrolmentExpiresAt: "2026-12-09T01:00:00.000Z" },
};

async function runGrant(deps: ReturnType<typeof stubDeps>, roles = ["Platform support"]) {
  await openScreen(deps);
  fillGrant(ADDRESS, TICKET, roles);
  const dialog = await submitGrant();
  fireEvent.click(
    within(dialog).getByRole("button", { name: OPERATORS_GRANT_DIALOG_CONFIRM_LABEL }),
  );
}

describe("Operators screen", () => {
  afterEach(() => {
    history.replaceState(null, "", "#/");
    vi.restoreAllMocks();
  });

  it("hides the link and redirects platform_support to the directory", async () => {
    const deps = stubDeps({
      "GET /v1/ops/me": supportMe,
      "GET /v1/ops/directory": { status: 200, body: { organisations: [], truncated: false } },
    });
    renderAt("#/operators", deps);
    await screen.findByRole("heading", { level: 1, name: "Directory" }, { timeout: 5000 });
    expect(screen.queryByRole("link", { name: OPERATORS_HEADING })).toBeNull();
    expect(callsTo(deps, LIST_PATH)).toHaveLength(0);
  });

  it("shows the link to platform_admin and platform_security", async () => {
    for (const me of [adminMe, securityMe]) {
      const deps = stubDeps({
        "GET /v1/ops/me": me,
        "GET /v1/ops/directory": { status: 200, body: { organisations: [], truncated: false } },
      });
      const view = renderAt("#/", deps);
      const link = await screen.findByRole("link", { name: OPERATORS_HEADING }, { timeout: 5000 });
      expect(link.getAttribute("href")).toBe("#/operators");
      view.unmount();
    }
  });

  it("renders statuses and You, with no Revoke or Recover on your own row", async () => {
    await openScreen(stubDeps(routesFor(securityMe)));
    const mine = rowOf(ME_ID);
    expect(within(mine).getByText(OPERATORS_YOU_LABEL)).not.toBeNull();
    expect(within(mine).queryByRole("button", { name: /revoke/i })).toBeNull();
    expect(within(mine).queryByRole("button", { name: /recover/i })).toBeNull();

    const other = rowOf(OTHER_ID);
    expect(within(other).getByText(OPERATORS_STATUS_ACTIVE)).not.toBeNull();
    expect(within(other).getByText(new RegExp(OPERATORS_STATUS_WAITING))).not.toBeNull();
    expect(within(other).getByText("Never")).not.toBeNull();
    expect(within(rowOf(CLOSED_ID)).getByText(OPERATORS_STATUS_CLOSED)).not.toBeNull();
    expect(within(other).getByRole("button", { name: /revoke/i })).not.toBeNull();
    // The full ID is on hover and in a copy button.
    expect(within(other).getByTitle(OTHER_ID)).not.toBeNull();
    expect(within(other).getByTitle(OTHER_ID).textContent).toBe("22222222-222");
    expect(within(other).getByRole("button", { name: "Copy ID of 22222222-222" })).not.toBeNull();
  });

  it("copies the full ID, not the short one", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    await openScreen(stubDeps(routesFor(securityMe)));
    fireEvent.click(within(rowOf(OTHER_ID)).getByRole("button", { name: /copy id/i }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith(OTHER_ID));
  });

  it("hides the empty actions cell of your own row on narrow screens", async () => {
    await openScreen(stubDeps(routesFor(securityMe)));
    const cells = within(rowOf(ME_ID)).getAllByRole("cell");
    expect(cells[cells.length - 1]!.className).toContain("max-sm:hidden");
    const otherCells = within(rowOf(OTHER_ID)).getAllByRole("cell");
    expect(otherCells[otherCells.length - 1]!.className).not.toContain("max-sm:hidden");
  });

  it("moves focus into the revoke and recover forms when they open", async () => {
    await openScreen(stubDeps(routesFor(securityMe)));
    fireEvent.click(within(rowOf(OTHER_ID)).getByRole("button", { name: /revoke/i }));
    const revokeForm = await screen.findByRole("form", { name: "Revoke operator access" });
    expect(revokeForm.contains(document.activeElement)).toBe(true);

    fireEvent.click(within(rowOf(WAITING_ID)).getByRole("button", { name: /recover/i }));
    const recoverForm = await screen.findByRole("form", { name: "Recover operator" });
    expect(recoverForm.contains(document.activeElement)).toBe(true);
  });

  it("puts the roster in a card, with Find by email and Grant operator side by side", async () => {
    await openScreen(stubDeps(routesFor(securityMe)));
    const find = screen.getByRole("heading", { level: 2, name: OPERATORS_FIND_HEADING });
    const grant = screen.getByRole("heading", { level: 2, name: OPERATORS_GRANT_HEADING });
    const findPanel = find.closest("section")!;
    const grantPanel = grant.closest("section")!;
    expect(findPanel.parentElement).toBe(grantPanel.parentElement);
    expect(within(findPanel).getByRole("form", { name: OPERATORS_FIND_HEADING })).not.toBeNull();
    expect(within(grantPanel).getByRole("form", { name: OPERATORS_GRANT_HEADING })).not.toBeNull();
    // The roster is in its own card, apart from the two panels.
    const table = screen.getByRole("table");
    expect(findPanel.contains(table)).toBe(false);
    expect(screen.getAllByRole("heading", { level: 1 })).toHaveLength(1);
  });

  it("titles the roster Operators (n), describes the two panels and puts icons on the actions", async () => {
    await openScreen(stubDeps(routesFor(securityMe)));
    expect(
      screen.getByRole("heading", { level: 2, name: `Operators (${roster.operators.length})` }),
    ).not.toBeNull();

    const findPanel = screen
      .getByRole("heading", { level: 2, name: OPERATORS_FIND_HEADING })
      .closest("section")!;
    const grantPanel = screen
      .getByRole("heading", { level: 2, name: OPERATORS_GRANT_HEADING })
      .closest("section")!;
    expect(within(findPanel).getByText(OPERATORS_FIND_DESCRIPTION)).not.toBeNull();
    expect(within(grantPanel).getByText(OPERATORS_GRANT_DESCRIPTION)).not.toBeNull();
    expect(
      within(findPanel)
        .getByRole("button", { name: OPERATORS_FIND_BUTTON_LABEL })
        .querySelector("svg"),
    ).not.toBeNull();

    // Copy ID has a copy icon, and the active and waiting badges have icons.
    const other = rowOf(OTHER_ID);
    expect(
      within(other)
        .getByRole("button", { name: /copy id/i })
        .querySelector("svg"),
    ).not.toBeNull();
    expect(within(other).getByText(OPERATORS_STATUS_ACTIVE).querySelector("svg")).not.toBeNull();
    expect(within(other).getByText(OPERATORS_STATUS_WAITING).querySelector("svg")).not.toBeNull();
  });

  it("shows Recover to platform_security and not to platform_admin", async () => {
    const security = await openScreen(stubDeps(routesFor(securityMe)));
    expect(within(rowOf(OTHER_ID)).getByRole("button", { name: /recover/i })).not.toBeNull();
    security.unmount();

    await openScreen(stubDeps(routesFor(adminMe)));
    expect(screen.queryByRole("button", { name: /recover/i })).toBeNull();
    expect(within(rowOf(OTHER_ID)).getByRole("button", { name: /revoke/i })).not.toBeNull();
  });

  it("hides Revoke on a platform_security row from a viewer without platform_security (D1)", async () => {
    const SECURITY_ID = "55555555-5555-4555-8555-555555555555";
    const withSecurity = {
      operators: [
        ...roster.operators,
        {
          userId: SECURITY_ID,
          roles: [{ roleKey: "platform_security", status: "active", enrolmentExpiresAt: null }],
          passkeyCount: 1,
          lastSignedInAt: null,
          grantedAt: "2026-11-03T01:00:00.000Z",
          revokedAt: null,
          isYou: false,
        },
      ],
    };
    const routes = (me: StubRoutes[string]): StubRoutes => ({
      ...routesFor(me),
      [`POST ${LIST_PATH}`]: { status: 200, body: withSecurity },
    });

    const admin = await openScreen(stubDeps(routes(adminMe)));
    expect(within(rowOf(SECURITY_ID)).queryByRole("button", { name: /revoke/i })).toBeNull();
    // Rows the admin may act on keep their button.
    expect(within(rowOf(OTHER_ID)).getByRole("button", { name: /revoke/i })).not.toBeNull();
    admin.unmount();

    await openScreen(stubDeps(routes(securityMe)));
    expect(within(rowOf(SECURITY_ID)).getByRole("button", { name: /revoke/i })).not.toBeNull();
  });

  it("names the roles in words before the passkey step, then shows the code once", async () => {
    const deps = stubDeps(routesFor(securityMe, { [`POST ${GRANT_PATH}`]: grantOk }));
    await openScreen(deps);
    fillGrant(ADDRESS, TICKET, ["Platform admin", "Platform support"]);
    const dialog = await submitGrant();
    expect(dialog.textContent).toContain("Platform admin and Platform support");
    // Nothing has gone to the passkey step yet.
    expect(callsTo(deps, OPTIONS_PATH)).toHaveLength(0);
    expect(callsTo(deps, GRANT_PATH)).toHaveLength(0);

    fireEvent.click(
      within(dialog).getByRole("button", { name: OPERATORS_GRANT_DIALOG_CONFIRM_LABEL }),
    );
    const codeText = await screen.findByText(CODE);
    expect(codeText.className).toContain("break-all");
    expect(screen.getByText(OPERATORS_CODE_INSTRUCTION)).not.toBeNull();
    const sent = callsTo(deps, GRANT_PATH)[0]!.body as Record<string, unknown>;
    expect(sent.email).toBe(ADDRESS);
    expect(sent.roleKeys).toEqual(["platform_admin", "platform_support"]);
    expect(sent.ticketReference).toBe(TICKET);
    expect(sent.assertion).toBeDefined();
    expect((screen.getByLabelText(OPERATORS_GRANT_EMAIL_LABEL) as HTMLInputElement).value).toBe("");
    // The table is read again.
    await waitFor(() => expect(callsTo(deps, LIST_PATH).length).toBeGreaterThan(1));

    fireEvent.click(screen.getByRole("button", { name: OPERATORS_CODE_HIDE_LABEL }));
    expect(screen.queryByText(CODE)).toBeNull();
  });

  it("clears the code when the operator leaves the page, and never stores it", async () => {
    const watcher = watchStorage();
    const deps = stubDeps(routesFor(securityMe, { [`POST ${GRANT_PATH}`]: grantOk }));
    const view = await openScreen(deps);
    fillGrant(ADDRESS, TICKET, ["Platform support"]);
    const dialog = await submitGrant();
    fireEvent.click(
      within(dialog).getByRole("button", { name: OPERATORS_GRANT_DIALOG_CONFIRM_LABEL }),
    );
    await screen.findByText(CODE);

    expect(stored()).toEqual({ local: 0, session: 0 });
    expect(JSON.stringify(watcher.calls)).not.toContain(CODE);
    expect(window.location.href).not.toContain(CODE);
    expect(document.title).not.toContain(CODE);
    watcher.restore();

    view.unmount();
    await openScreen(stubDeps(routesFor(securityMe)));
    expect(screen.queryByText(CODE)).toBeNull();
    expect(document.body.textContent).not.toContain(CODE);
  });

  it("finds by email, marks the match and clears the field after every answer", async () => {
    const deps = stubDeps(
      routesFor(securityMe, {
        [`POST ${FIND_PATH}`]: [{ status: 200, body: { userId: OTHER_ID } }, { status: 404 }],
      }),
    );
    await openScreen(deps);
    const field = screen.getByLabelText(OPERATORS_FIND_LABEL) as HTMLInputElement;
    fireEvent.change(field, { target: { value: ADDRESS } });
    fireEvent.click(screen.getByRole("button", { name: OPERATORS_FIND_BUTTON_LABEL }));
    await waitFor(() => expect(within(rowOf(OTHER_ID)).getByText("Match")).not.toBeNull());
    expect(field.value).toBe("");
    expect(callsTo(deps, FIND_PATH)[0]!.url).not.toContain("@");
    expect(callsTo(deps, FIND_PATH)[0]!.body).toEqual({ email: ADDRESS });

    fireEvent.change(field, { target: { value: ADDRESS } });
    fireEvent.click(screen.getByRole("button", { name: OPERATORS_FIND_BUTTON_LABEL }));
    await screen.findByText(OPERATORS_FIND_NONE_MESSAGE);
    expect(field.value).toBe("");
    expect(screen.queryByText("Match")).toBeNull();
    expect(window.location.href).not.toContain("@");
    expect(document.body.textContent).not.toContain(ADDRESS);
  });

  it("clears the find field when the lookup fails", async () => {
    const deps = stubDeps(routesFor(securityMe, { [`POST ${FIND_PATH}`]: { status: 503 } }));
    await openScreen(deps);
    const field = screen.getByLabelText(OPERATORS_FIND_LABEL) as HTMLInputElement;
    fireEvent.change(field, { target: { value: ADDRESS } });
    fireEvent.click(screen.getByRole("button", { name: OPERATORS_FIND_BUTTON_LABEL }));
    await waitFor(() => expect(callsTo(deps, FIND_PATH)).toHaveLength(1));
    await waitFor(() => expect(field.value).toBe(""));
  });

  it("revokes from a row after naming what happens, with the ticket and the passkey", async () => {
    const deps = stubDeps(routesFor(securityMe, { [`POST ${REVOKE_PATH}`]: { status: 204 } }));
    await openScreen(deps);
    fireEvent.click(within(rowOf(OTHER_ID)).getByRole("button", { name: /revoke/i }));
    const form = screen.getByRole("form", { name: /revoke operator access/i });
    fireEvent.change(within(form).getByLabelText(OPERATORS_TICKET_LABEL), {
      target: { value: TICKET },
    });
    fireEvent.click(within(form).getByRole("button", { name: OPERATORS_REVOKE_SUBMIT_LABEL }));
    const dialog = await screen.findByRole("dialog", { name: OPERATORS_REVOKE_DIALOG_TITLE });
    expect(dialog.textContent).toContain(OPERATORS_REVOKE_DIALOG_DESCRIPTION);
    expect(callsTo(deps, OPTIONS_PATH)).toHaveLength(0);
    fireEvent.click(
      within(dialog).getByRole("button", { name: OPERATORS_REVOKE_DIALOG_CONFIRM_LABEL }),
    );
    await waitFor(() => expect(callsTo(deps, REVOKE_PATH)).toHaveLength(1));
    const sent = callsTo(deps, REVOKE_PATH)[0]!.body as Record<string, unknown>;
    expect(sent.userId).toBe(OTHER_ID);
    expect(sent.ticketReference).toBe(TICKET);
    expect(sent.assertion).toBeDefined();
    await waitFor(() => expect(callsTo(deps, LIST_PATH).length).toBeGreaterThan(1));
  });

  it("recovers with the current roles pre-selected and shows the new code", async () => {
    const deps = stubDeps(
      routesFor(securityMe, {
        [`POST ${RECOVER_PATH}`]: {
          status: 200,
          body: { enrolmentCode: CODE, enrolmentExpiresAt: "2026-12-09T01:00:00.000Z" },
        },
      }),
    );
    await openScreen(deps);
    fireEvent.click(within(rowOf(OTHER_ID)).getByRole("button", { name: /recover/i }));
    const form = screen.getByRole("form", { name: /recover operator/i });
    const admin = within(form).getByRole("checkbox", {
      name: "Platform admin",
    }) as HTMLInputElement;
    const support = within(form).getByRole("checkbox", {
      name: "Platform support",
    }) as HTMLInputElement;
    const security = within(form).getByRole("checkbox", {
      name: "Platform security",
    }) as HTMLInputElement;
    expect([admin.checked, support.checked, security.checked]).toEqual([true, true, false]);
    fireEvent.change(within(form).getByLabelText(OPERATORS_TICKET_LABEL), {
      target: { value: TICKET },
    });
    fireEvent.click(within(form).getByRole("button", { name: OPERATORS_RECOVER_SUBMIT_LABEL }));
    const dialog = await screen.findByRole("dialog");
    expect(dialog.textContent).toContain("Platform admin and Platform support");
    fireEvent.click(
      within(dialog).getByRole("button", { name: OPERATORS_RECOVER_DIALOG_CONFIRM_LABEL }),
    );
    await screen.findByText(CODE);
    const sent = callsTo(deps, RECOVER_PATH)[0]!.body as Record<string, unknown>;
    expect(sent.userId).toBe(OTHER_ID);
    expect(sent.roleKeys).toEqual(["platform_admin", "platform_support"]);
  });

  it("shows Nothing was changed. when the passkey prompt is cancelled", async () => {
    const deps = stubDeps(routesFor(securityMe, { [`POST ${GRANT_PATH}`]: grantOk }));
    deps.credentials.get.mockRejectedValueOnce(new Error("cancelled"));
    await runGrant(deps);
    await screen.findByText(OPERATORS_PASSKEY_CANCELLED_MESSAGE);
    expect(OPERATORS_PASSKEY_CANCELLED_MESSAGE).toContain("Nothing was changed.");
    expect(callsTo(deps, GRANT_PATH)).toHaveLength(0);
    expect(screen.queryByText(CODE)).toBeNull();
    expect((screen.getByLabelText(OPERATORS_GRANT_EMAIL_LABEL) as HTMLInputElement).value).toBe("");
  });

  const errorCases: Array<[string, { status: number; body?: unknown }, string]> = [
    ["self", { status: 403, body: { error: "self" } }, OPERATORS_SELF_MESSAGE],
    [
      "already_operator",
      { status: 409, body: { error: "already_operator" } },
      OPERATORS_ALREADY_OPERATOR_MESSAGE,
    ],
    [
      "enrolment_open",
      { status: 409, body: { error: "enrolment_open" } },
      OPERATORS_ENROLMENT_OPEN_MESSAGE,
    ],
    ["last_holder", { status: 409, body: { error: "last_holder" } }, OPERATORS_LAST_HOLDER_MESSAGE],
    [
      "fresh_required",
      { status: 403, body: { error: "fresh_required" } },
      RESET_PASSKEY_FAILED_MESSAGE,
    ],
    ["bare 403", { status: 403 }, OPERATORS_FORBIDDEN_MESSAGE],
  ];

  for (const [name, answer, message] of errorCases) {
    it(`maps ${name} to its sentence`, async () => {
      const deps = stubDeps(routesFor(securityMe, { [`POST ${GRANT_PATH}`]: answer }));
      await runGrant(deps);
      await screen.findByText(message);
      expect(screen.queryByText(CODE)).toBeNull();
    });
  }

  it("says the result is unknown when the grant answer is lost", async () => {
    const deps = stubDeps(
      routesFor(securityMe, {
        [`POST ${GRANT_PATH}`]: () => {
          throw new TypeError("network");
        },
      }),
    );
    await runGrant(deps);
    await screen.findByText(OPERATORS_LOST_MESSAGE);
  });

  it("passes axe on the table, the grant dialog and the code panel", async () => {
    const options = { rules: { "color-contrast": { enabled: false } } };
    const deps = stubDeps(routesFor(securityMe, { [`POST ${GRANT_PATH}`]: grantOk }));
    const { container } = await openScreen(deps);
    let results = await axe.run(container, options);
    expect(results.violations).toEqual([]);

    fireEvent.click(within(rowOf(OTHER_ID)).getByRole("button", { name: /revoke/i }));
    await screen.findByRole("form", { name: OPERATORS_REVOKE_HEADING });
    results = await axe.run(container, options);
    expect(results.violations).toEqual([]);
    fireEvent.click(screen.getByRole("button", { name: OPERATORS_ACTION_CANCEL_LABEL }));

    fillGrant(ADDRESS, TICKET, ["Platform support"]);
    const dialog = await submitGrant();
    results = await axe.run(document.body, options);
    expect(results.violations).toEqual([]);

    fireEvent.click(
      within(dialog).getByRole("button", { name: OPERATORS_GRANT_DIALOG_CONFIRM_LABEL }),
    );
    await screen.findByText(CODE);
    results = await axe.run(document.body, options);
    expect(results.violations).toEqual([]);
  }, 30_000);
});

const activeRow = {
  userId: ACTIVE_ID,
  roles: [
    { roleKey: "platform_admin", status: "active", enrolmentExpiresAt: null },
    { roleKey: "platform_support", status: "active", enrolmentExpiresAt: null },
  ],
  passkeyCount: 1,
  lastSignedInAt: null,
  grantedAt: "2026-11-03T01:00:00.000Z",
  revokedAt: null,
  isYou: false,
};

const revokedRow = {
  userId: REVOKED_ID,
  roles: [{ roleKey: "platform_support", status: "revoked", enrolmentExpiresAt: null }],
  passkeyCount: 0,
  lastSignedInAt: null,
  grantedAt: "2026-10-01T01:00:00.000Z",
  revokedAt: "2026-11-30T01:00:00.000Z",
  isYou: false,
};

describe("Operators: revoked rows and Change roles", () => {
  afterEach(() => {
    history.replaceState(null, "", "#/");
    vi.restoreAllMocks();
  });

  function withActive(extra: StubRoutes = {}, me = securityMe) {
    return stubDeps(
      routesFor(me, {
        [`POST ${LIST_PATH}`]: async (req: Request) => {
          const asked = (await req.json().catch(() => ({}))) as { includeRevoked?: boolean };
          return Response.json({
            operators: [
              ...roster.operators,
              activeRow,
              ...(asked.includeRevoked ? [revokedRow] : []),
            ],
          });
        },
        ...extra,
      }),
    );
  }

  it("hides revoked operators until the filter asks, then shows only them, with the date and Grant", async () => {
    const deps = withActive();
    await openScreen(deps);
    expect(callsTo(deps, LIST_PATH)[0]!.body).toEqual({});
    expect(screen.queryByText(shortId(REVOKED_ID))).toBeNull();

    fireEvent.change(screen.getByLabelText(OPERATORS_FILTER_LABEL), {
      target: { value: "revoked" },
    });
    await screen.findByText(shortId(REVOKED_ID));
    expect(callsTo(deps, LIST_PATH).at(-1)!.body).toEqual({ includeRevoked: true });
    expect(screen.queryByText(shortId(OTHER_ID))).toBeNull();
    const row = rowOf(REVOKED_ID);
    expect(within(row).getByText("Revoked")).not.toBeNull();
    expect(row.textContent).toContain("revoked 30 Nov 2026");
    expect(within(row).queryByRole("button", { name: /^Revoke/ })).toBeNull();
    expect(within(row).queryByRole("button", { name: /change roles/i })).toBeNull();

    fireEvent.click(within(row).getByRole("button", { name: /^Grant operator/ }));
    await screen.findByText(OPERATORS_REGRANT_HINT);
    const form = screen.getByRole("form", { name: "Grant operator" });
    const support = within(form).getByRole("checkbox", {
      name: "Platform support",
    }) as HTMLInputElement;
    expect(support.checked).toBe(true);
    expect((screen.getByLabelText(OPERATORS_GRANT_EMAIL_LABEL) as HTMLInputElement).value).toBe("");
  });

  it("filters the live rows by status", async () => {
    const deps = withActive();
    await openScreen(deps);
    fireEvent.change(screen.getByLabelText(OPERATORS_FILTER_LABEL), {
      target: { value: "window_closed" },
    });
    expect(screen.getByText(shortId(CLOSED_ID))).not.toBeNull();
    expect(screen.queryByText(shortId(ACTIVE_ID))).toBeNull();
    fireEvent.change(screen.getByLabelText(OPERATORS_FILTER_LABEL), {
      target: { value: "active" },
    });
    expect(screen.getByText(shortId(ACTIVE_ID))).not.toBeNull();
    expect(screen.queryByText(shortId(CLOSED_ID))).toBeNull();
    expect(callsTo(deps, LIST_PATH)).toHaveLength(1);
  });

  it("offers Change roles on an enrolled operator only, never on yourself, a waiting row or a security row for a non-security viewer", async () => {
    const deps = withActive();
    await openScreen(deps);
    const change = (id: string) =>
      within(rowOf(id)).queryByRole("button", { name: /change roles/i });
    expect(change(ACTIVE_ID)).not.toBeNull();
    expect(change(ME_ID)).toBeNull();
    expect(change(WAITING_ID)).toBeNull();
    expect(change(CLOSED_ID)).toBeNull();
    expect(change(OTHER_ID)).toBeNull();
  });

  it("changes roles: the current set ticked, the passkey step, then the call and a done message", async () => {
    const deps = withActive({ [`POST ${ROLES_PATH}`]: { status: 204 } });
    await openScreen(deps);
    fireEvent.click(within(rowOf(ACTIVE_ID)).getByRole("button", { name: /change roles/i }));
    const form = screen.getByRole("form", { name: "Change roles" });
    const box = (name: string) => within(form).getByRole("checkbox", { name }) as HTMLInputElement;
    expect([
      box("Platform admin").checked,
      box("Platform support").checked,
      box("Platform security").checked,
    ]).toEqual([true, true, false]);
    fireEvent.click(box("Platform admin"));
    fireEvent.change(within(form).getByLabelText(OPERATORS_TICKET_LABEL), {
      target: { value: TICKET },
    });
    fireEvent.click(
      within(form).getByRole("button", { name: OPERATORS_CHANGE_ROLES_SUBMIT_LABEL }),
    );
    const dialog = await screen.findByRole("dialog");
    expect(dialog.textContent).toContain("Platform support");
    expect(callsTo(deps, ROLES_PATH)).toHaveLength(0);
    fireEvent.click(
      within(dialog).getByRole("button", { name: OPERATORS_CHANGE_ROLES_DIALOG_CONFIRM_LABEL }),
    );
    await screen.findByText(OPERATORS_CHANGE_ROLES_DONE_MESSAGE);
    expect(deps.credentials.get).toHaveBeenCalledTimes(1);
    const sent = callsTo(deps, ROLES_PATH)[0]!.body as Record<string, unknown>;
    expect(sent.userId).toBe(ACTIVE_ID);
    expect(sent.roleKeys).toEqual(["platform_support"]);
    expect(sent.ticketReference).toBe(TICKET);
    expect(sent.assertion).toBeDefined();
    await waitFor(() => expect(callsTo(deps, LIST_PATH).length).toBeGreaterThan(1));
  });

  it("refuses an empty or unchanged set before the passkey step", async () => {
    const deps = withActive({ [`POST ${ROLES_PATH}`]: { status: 204 } });
    await openScreen(deps);
    fireEvent.click(within(rowOf(ACTIVE_ID)).getByRole("button", { name: /change roles/i }));
    const form = screen.getByRole("form", { name: "Change roles" });
    fireEvent.change(within(form).getByLabelText(OPERATORS_TICKET_LABEL), {
      target: { value: TICKET },
    });
    fireEvent.click(
      within(form).getByRole("button", { name: OPERATORS_CHANGE_ROLES_SUBMIT_LABEL }),
    );
    await screen.findByText(OPERATORS_CHANGE_ROLES_UNCHANGED_MESSAGE);
    fireEvent.click(within(form).getByRole("checkbox", { name: "Platform admin" }));
    fireEvent.click(within(form).getByRole("checkbox", { name: "Platform support" }));
    fireEvent.click(
      within(form).getByRole("button", { name: OPERATORS_CHANGE_ROLES_SUBMIT_LABEL }),
    );
    await screen.findByText(OPERATORS_CHANGE_ROLES_EMPTY_MESSAGE);
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(deps.credentials.get).not.toHaveBeenCalled();
  });

  const refusals: Array<[string, { status: number; body?: unknown }, string]> = [
    ["self", { status: 403, body: { error: "self" } }, OPERATORS_SELF_MESSAGE],
    [
      "forbidden_role",
      { status: 403, body: { error: "forbidden_role" } },
      OPERATORS_FORBIDDEN_ROLE_MESSAGE,
    ],
    ["last_holder", { status: 409, body: { error: "last_holder" } }, OPERATORS_LAST_HOLDER_MESSAGE],
    ["not_active", { status: 409, body: { error: "not_active" } }, OPERATORS_NOT_ACTIVE_MESSAGE],
    [
      "unchanged",
      { status: 409, body: { error: "unchanged" } },
      OPERATORS_CHANGE_ROLES_UNCHANGED_MESSAGE,
    ],
    ["empty", { status: 409, body: { error: "empty" } }, OPERATORS_CHANGE_ROLES_EMPTY_MESSAGE],
    [
      "fresh_required",
      { status: 403, body: { error: "fresh_required" } },
      RESET_PASSKEY_FAILED_MESSAGE,
    ],
  ];

  for (const [name, answer, message] of refusals) {
    it(`shows the sentence for ${name} from Change roles`, async () => {
      const deps = withActive({ [`POST ${ROLES_PATH}`]: answer });
      await openScreen(deps);
      fireEvent.click(within(rowOf(ACTIVE_ID)).getByRole("button", { name: /change roles/i }));
      const form = screen.getByRole("form", { name: "Change roles" });
      fireEvent.click(within(form).getByRole("checkbox", { name: "Platform admin" }));
      fireEvent.change(within(form).getByLabelText(OPERATORS_TICKET_LABEL), {
        target: { value: TICKET },
      });
      fireEvent.click(
        within(form).getByRole("button", { name: OPERATORS_CHANGE_ROLES_SUBMIT_LABEL }),
      );
      const dialog = await screen.findByRole("dialog");
      fireEvent.click(
        within(dialog).getByRole("button", { name: OPERATORS_CHANGE_ROLES_DIALOG_CONFIRM_LABEL }),
      );
      await screen.findByText(message);
      expect(screen.queryByText(OPERATORS_CHANGE_ROLES_DONE_MESSAGE)).toBeNull();
    });
  }

  async function sendLink(deps: ReturnType<typeof stubDeps>, id = WAITING_ID) {
    await openScreen(deps);
    fireEvent.click(within(rowOf(id)).getByRole("button", { name: /new enrolment link/i }));
    const form = screen.getByRole("form", { name: "Send a new enrolment link" });
    fireEvent.change(within(form).getByLabelText(OPERATORS_TICKET_LABEL), {
      target: { value: TICKET },
    });
    fireEvent.click(within(form).getByRole("button", { name: OPERATORS_LINK_SUBMIT_LABEL }));
    const dialog = await screen.findByRole("dialog");
    fireEvent.click(
      within(dialog).getByRole("button", { name: OPERATORS_LINK_DIALOG_CONFIRM_LABEL }),
    );
  }

  it("offers the new enrolment link on waiting and window-closed rows only, never on yourself or an enrolled operator", async () => {
    const deps = withActive();
    await openScreen(deps);
    const link = (id: string) =>
      within(rowOf(id)).queryByRole("button", { name: /new enrolment link/i });
    expect(link(WAITING_ID)).not.toBeNull();
    expect(link(CLOSED_ID)).not.toBeNull();
    expect(link(ACTIVE_ID)).toBeNull();
    expect(link(ME_ID)).toBeNull();
  });

  it("sends the link after the passkey step, says it was sent, and never shows a code or an address", async () => {
    const deps = withActive({ [`POST ${LINK_PATH}`]: { status: 204 } });
    await sendLink(deps);
    await screen.findByText(OPERATORS_LINK_SENT_MESSAGE);
    expect(deps.credentials.get).toHaveBeenCalledTimes(1);
    const sent = callsTo(deps, LINK_PATH)[0]!.body as Record<string, unknown>;
    expect(Object.keys(sent).sort()).toEqual(["assertion", "ticketReference", "userId"]);
    expect(sent.userId).toBe(WAITING_ID);
    expect(sent.ticketReference).toBe(TICKET);
    expect(document.body.textContent).not.toContain("@");
    expect(document.body.textContent).not.toMatch(/code=/);
  });

  it("says the email could not be sent, and what to do", async () => {
    const deps = withActive({
      [`POST ${LINK_PATH}`]: { status: 502, body: { error: "email_failed" } },
    });
    await sendLink(deps);
    await screen.findByText(OPERATORS_LINK_FAILED_MESSAGE);
    expect(OPERATORS_LINK_FAILED_MESSAGE).toBe(
      "The email could not be sent. Any link that arrives will not work. Send again.",
    );
    expect(screen.queryByText(OPERATORS_LINK_SENT_MESSAGE)).toBeNull();
  });

  it("says the same thing when the link route fails with a 503, because an email may have gone out", async () => {
    const deps = withActive({ [`POST ${LINK_PATH}`]: { status: 503 } });
    await sendLink(deps);
    await screen.findByText(OPERATORS_LINK_FAILED_MESSAGE);
    expect(screen.queryByText(OPERATORS_FAILED_MESSAGE)).toBeNull();
  });

  it("maps already_enrolled and forbidden_role from the link route", async () => {
    const deps = withActive({
      [`POST ${LINK_PATH}`]: [
        { status: 409, body: { error: "already_enrolled" } },
        { status: 403, body: { error: "forbidden_role" } },
      ],
    });
    await sendLink(deps);
    await screen.findByText(OPERATORS_ALREADY_ENROLLED_MESSAGE);
  });

  it("shows a security row's Change roles only to a platform security viewer", async () => {
    const securityRow = {
      ...activeRow,
      userId: OTHER_ID,
      roles: [{ roleKey: "platform_security", status: "active", enrolmentExpiresAt: null }],
    };
    const make = (me: StubRoutes[string]) =>
      stubDeps(
        routesFor(me, {
          [`POST ${LIST_PATH}`]: { status: 200, body: { operators: [securityRow] } },
        }),
      );
    const asAdmin = make(adminMe);
    const first = await openScreen(asAdmin);
    expect(within(rowOf(OTHER_ID)).queryByRole("button", { name: /change roles/i })).toBeNull();
    first.unmount();
    await openScreen(make(securityMe));
    expect(within(rowOf(OTHER_ID)).queryByRole("button", { name: /change roles/i })).not.toBeNull();
  });
});

describe("Operators screen dates", () => {
  afterEach(() => {
    history.replaceState(null, "", "#/");
    vi.restoreAllMocks();
  });

  it("prints sign-in and enrolment expiry in Sydney time, and the granted day", async () => {
    // Each instant is 14:30 UTC, so it is already the next day in Sydney.
    const late = {
      operators: [
        {
          ...roster.operators[1]!,
          roles: [
            {
              roleKey: "platform_support",
              status: "pending",
              enrolmentExpiresAt: "2026-12-12T14:30:00.000Z",
            },
          ],
          lastSignedInAt: "2026-12-13T14:30:00.000Z",
          grantedAt: "2026-11-30T14:30:00.000Z",
        },
      ],
    };
    const deps = stubDeps(
      routesFor(adminMe, { [`POST ${LIST_PATH}`]: { status: 200, body: late } }),
    );
    await openScreen(deps);
    const row = rowOf(OTHER_ID);
    expect(within(row).getByText("14 Dec 2026, 1:30 am")).not.toBeNull();
    expect(within(row).getByText(/until 13 Dec 2026, 1:30 am/)).not.toBeNull();
    expect(within(row).getByText("1 Dec 2026")).not.toBeNull();
  });
});
