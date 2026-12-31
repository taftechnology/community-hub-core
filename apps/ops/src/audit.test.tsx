import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { OPERATOR_ACTION_LABELS } from "@community-hub/contracts/ops";
import axe from "axe-core";
import { afterEach, describe, expect, it, vi } from "vitest";

import { GRANT_ACTIONS } from "./audit.js";
import { shortId } from "./short-id.js";
import {
  AUDIT_ACTION_FILTER_LABEL,
  AUDIT_APPLY_LABEL,
  AUDIT_ORGANISATION_CHIP_REMOVE_LABEL,
  AUDIT_EMPTY_MESSAGE,
  AUDIT_FILTER_ID_INVALID_MESSAGE,
  AUDIT_FILTER_ID_LABEL,
  AUDIT_HEADING,
  AUDIT_FILTER_FORM_LABEL,
  AUDIT_LOAD_MORE_LABEL,
  AUDIT_NOT_FROM_CONSOLE,
  AUDIT_ROUTINE_LABEL,
} from "./messages.js";
import { renderAt, stored, stubDeps, watchStorage, type StubRoutes } from "./test-support.js";

const AUDIT_PATH = "/v1/ops/audit/events";

const ME_ID = "11111111-1111-4111-8111-111111111111";
const OTHER_ID = "22222222-2222-4222-8222-222222222222";
const SUBJECT_ID = "33333333-3333-4333-8333-333333333333";
const CLOSED_ID = "44444444-4444-4444-8444-444444444444";
const OLD_ID = "55555555-5555-4555-8555-555555555555";

function event(over: Record<string, unknown>) {
  return {
    id: "1",
    userId: SUBJECT_ID,
    actorUserId: null,
    targetUserId: null,
    targetOrganisationId: null,
    targetCommunityId: null,
    action: "signed_in",
    roleKey: null,
    ticketReference: null,
    requestId: null,
    occurredAt: "2026-12-05T01:00:00.000Z",
    ...over,
  };
}

const consoleRevoke = event({
  id: "10",
  userId: SUBJECT_ID,
  actorUserId: ME_ID,
  action: "revoked",
  roleKey: "platform_support",
  ticketReference: "SUP-1234",
  requestId: "req-console",
});
const oldShapeRevoke = event({
  id: "11",
  userId: OLD_ID,
  actorUserId: null,
  action: "revoked",
  roleKey: "platform_admin",
});
const cleanUp = event({
  id: "12",
  userId: CLOSED_ID,
  actorUserId: null,
  action: "revoked",
  roleKey: "platform_support",
});
const reset = event({
  id: "13",
  userId: OTHER_ID,
  actorUserId: null,
  targetUserId: SUBJECT_ID,
  action: "second_factor_reset",
  ticketReference: "SUP-9",
});
const unknown = event({ id: "14", userId: OTHER_ID, action: "future_thing_v2" });

// Every action whose row holds the person who did it in `userId`. The others hold the person it was
// done to there (GRANT_ACTIONS). A new action must be put in one of the two, after checking how the
// server writes it.
const ACTOR_IS_USER_ACTIONS = [
  "enrolment_started",
  "passkey_registered",
  "activated",
  "signed_in",
  "sign_in_refused",
  "signed_out",
  "second_factor_reset",
  "setup_code_issue",
  "community_create",
  "organisation_update",
  "community_update",
  "community_type_create",
  "community_suspend",
  "community_unsuspend",
  "billing_reconcile",
  "price_tag",
  "price_create",
  "price_change",
  "price_sync",
  "tax_settings_change",
  "tax_rate_apply",
  "setup_fee_mark_paid",
  "billing_to_card",
  "billing_to_invoice",
  "special_price_set",
  "special_price_cancel",
  "special_price_end",
  "setup_fee_override",
  "price_move",
  "price_move_cancel",
  "price_move_run",
  "support_request_open",
  "support_request_answer",
  "support_request_close",
  "support_text_remove",
  "giving_receipt_default_update",
  "giving_stripe_emails_off",
  "entitlements_plan_set",
  "admin_session_started",
  "admin_session_ended",
  "entitlements_add_on_add",
  "entitlements_add_on_remove",
  "entitlements_exception_grant",
  "entitlements_exception_revoke",
  "entitlements_allocation_add",
  "entitlements_allocation_remove",
  "entitlements_allocate_all",
  "app_create",
  "app_update",
  "app_listing_set",
  "website_template_upload",
  "website_template_update",
  "website_template_delete",
];

const supportMe = { status: 200, body: { roles: ["platform_support"] } };
const adminMe = { status: 200, body: { roles: ["platform_admin"] } };
const securityMe = { status: 200, body: { roles: ["platform_security"] } };
const noRoleMe = { status: 200, body: { roles: [] } };

function routesFor(extra: StubRoutes = {}, me: StubRoutes[string] = supportMe): StubRoutes {
  return {
    "GET /v1/ops/me": me,
    "GET /v1/ops/directory": { status: 200, body: { organisations: [], truncated: false } },
    ...extra,
  };
}

function page(events: unknown[], nextCursor: string | null = null) {
  return { status: 200, body: { events, nextCursor } };
}

async function openAudit(deps: ReturnType<typeof stubDeps>) {
  const view = renderAt("#/audit", deps);
  await screen.findByRole("heading", { level: 1, name: AUDIT_HEADING });
  return view;
}

function callsTo(deps: ReturnType<typeof stubDeps>) {
  return deps.calls.filter((c) => c.path === AUDIT_PATH);
}

function rowOf(text: string): HTMLElement {
  return within(screen.getByRole("table")).getByText(text).closest("[role=row]") as HTMLElement;
}

describe("Audit page", () => {
  afterEach(() => {
    history.replaceState(null, "", "#/");
    vi.restoreAllMocks();
  });

  it("shows the link and the page to all three platform roles, and not to others", async () => {
    for (const me of [supportMe, adminMe, securityMe]) {
      const deps = stubDeps(routesFor({ [`POST ${AUDIT_PATH}`]: page([]) }, me));
      const view = renderAt("#/", deps);
      const link = await screen.findByRole("link", { name: AUDIT_HEADING });
      expect(link.getAttribute("href")).toBe("#/audit");
      view.unmount();
    }
    const deps = stubDeps(routesFor({ [`POST ${AUDIT_PATH}`]: page([]) }, noRoleMe));
    renderAt("#/audit", deps);
    await screen.findByRole("heading", { level: 1, name: "Directory" });
    expect(screen.queryByRole("link", { name: AUDIT_HEADING })).toBeNull();
    expect(callsTo(deps)).toHaveLength(0);
  });

  it("starts on the default view: no filter and routine events off", async () => {
    const deps = stubDeps(routesFor({ [`POST ${AUDIT_PATH}`]: page([consoleRevoke]) }));
    await openAudit(deps);
    await screen.findByRole("table");
    expect(callsTo(deps)).toHaveLength(1);
    // The API applies the last 30 days; the page asks for no routine events and no filter.
    expect(callsTo(deps)[0]!.body).toEqual({});
    const routine = screen.getByRole("checkbox", { name: AUDIT_ROUTINE_LABEL });
    expect((routine as HTMLInputElement).checked).toBe(false);
    expect((screen.getByLabelText(AUDIT_FILTER_ID_LABEL) as HTMLInputElement).value).toBe("");
  });

  it("sends the ID filter and the routine toggle in the body, never in the URL", async () => {
    const deps = stubDeps(
      routesFor({ [`POST ${AUDIT_PATH}`]: [page([consoleRevoke]), page([reset]), page([reset])] }),
    );
    await openAudit(deps);
    await screen.findByRole("table");

    fireEvent.change(screen.getByLabelText(AUDIT_FILTER_ID_LABEL), {
      target: { value: SUBJECT_ID },
    });
    fireEvent.click(screen.getByRole("button", { name: AUDIT_APPLY_LABEL }));
    await waitFor(() => expect(callsTo(deps)).toHaveLength(2));
    expect(callsTo(deps)[1]!.body).toEqual({ subjectId: SUBJECT_ID });

    fireEvent.click(screen.getByRole("checkbox", { name: AUDIT_ROUTINE_LABEL }));
    fireEvent.click(screen.getByRole("button", { name: AUDIT_APPLY_LABEL }));
    await waitFor(() => expect(callsTo(deps)).toHaveLength(3));
    expect(callsTo(deps)[2]!.body).toEqual({ subjectId: SUBJECT_ID, includeRoutine: true });
    for (const call of callsTo(deps)) {
      expect(call.url).not.toContain(SUBJECT_ID);
      expect(call.url).not.toContain("?");
    }
    expect(window.location.href).not.toContain(SUBJECT_ID);
  });

  it("refuses an ID that is not an ID without a request", async () => {
    const deps = stubDeps(routesFor({ [`POST ${AUDIT_PATH}`]: page([consoleRevoke]) }));
    await openAudit(deps);
    await screen.findByRole("table");
    fireEvent.change(screen.getByLabelText(AUDIT_FILTER_ID_LABEL), {
      target: { value: "someone@parish.example.test" },
    });
    fireEvent.click(screen.getByRole("button", { name: AUDIT_APPLY_LABEL }));
    await screen.findByText(AUDIT_FILTER_ID_INVALID_MESSAGE);
    expect(callsTo(deps)).toHaveLength(1);
    expect(document.body.textContent).toContain(AUDIT_FILTER_ID_INVALID_MESSAGE);
  });

  it("Load more sends the cursor and appends the next page", async () => {
    const deps = stubDeps(
      routesFor({
        [`POST ${AUDIT_PATH}`]: [page([consoleRevoke], "cursor-1"), page([unknown], null)],
      }),
    );
    await openAudit(deps);
    await screen.findByRole("table");
    expect(screen.queryByText("future_thing_v2")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: AUDIT_LOAD_MORE_LABEL }));
    await screen.findByText("future_thing_v2");
    expect(callsTo(deps)[1]!.body).toEqual({ cursor: "cursor-1" });
    // The first page stays, and with no cursor left there is no more button.
    expect(within(screen.getByRole("table")).getByText("Operator access revoked")).not.toBeNull();
    expect(screen.queryByRole("button", { name: AUDIT_LOAD_MORE_LABEL })).toBeNull();
  });

  it("holds the filters, the table and Load more in one card, in that order", async () => {
    const deps = stubDeps(routesFor({ [`POST ${AUDIT_PATH}`]: page([consoleRevoke], "cursor-1") }));
    await openAudit(deps);
    const table = await screen.findByRole("table");
    const form = screen.getByRole("form", { name: AUDIT_FILTER_FORM_LABEL });
    const more = screen.getByRole("button", { name: AUDIT_LOAD_MORE_LABEL });
    const card = form.parentElement!;
    expect(card.contains(table)).toBe(true);
    expect(card.contains(more)).toBe(true);
    expect(form.compareDocumentPosition(table) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(table.compareDocumentPosition(more) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(screen.getAllByRole("heading", { level: 1 })).toHaveLength(1);
  });

  it("titles the card Events (n), puts the ID filter and routine toggle on one row, and centres Load more with a chevron", async () => {
    const deps = stubDeps(
      routesFor({ [`POST ${AUDIT_PATH}`]: page([consoleRevoke, reset], "cursor-1") }),
    );
    await openAudit(deps);
    await screen.findByRole("table");
    expect(screen.getByRole("heading", { level: 2, name: "Events (2)" })).not.toBeNull();

    const form = screen.getByRole("form", { name: AUDIT_FILTER_FORM_LABEL });
    const id = within(form).getByLabelText(AUDIT_FILTER_ID_LABEL);
    expect(id.parentElement?.querySelector("svg")).not.toBeNull();
    const routine = within(form).getByRole("checkbox", { name: AUDIT_ROUTINE_LABEL });
    expect(form.className).toContain("flex-wrap");
    expect(form.contains(routine)).toBe(true);

    const more = screen.getByRole("button", { name: AUDIT_LOAD_MORE_LABEL });
    expect(more.querySelector("svg")).not.toBeNull();
    expect(more.parentElement?.className).toContain("justify-center");
  });

  it("keeps the filters on Load more", async () => {
    const deps = stubDeps(
      routesFor({
        [`POST ${AUDIT_PATH}`]: [page([consoleRevoke]), page([reset], "cursor-2"), page([])],
      }),
    );
    await openAudit(deps);
    await screen.findByRole("table");
    fireEvent.change(screen.getByLabelText(AUDIT_FILTER_ID_LABEL), {
      target: { value: SUBJECT_ID },
    });
    fireEvent.click(screen.getByRole("checkbox", { name: AUDIT_ROUTINE_LABEL }));
    fireEvent.click(screen.getByRole("button", { name: AUDIT_APPLY_LABEL }));
    await waitFor(() => expect(callsTo(deps)).toHaveLength(2));
    fireEvent.click(await screen.findByRole("button", { name: AUDIT_LOAD_MORE_LABEL }));
    await waitFor(() => expect(callsTo(deps)).toHaveLength(3));
    expect(callsTo(deps)[2]!.body).toEqual({
      subjectId: SUBJECT_ID,
      includeRoutine: true,
      cursor: "cursor-2",
    });
  });

  it("applies the actor rule: console rows show the operator, empty actors say so", async () => {
    const deps = stubDeps(
      routesFor({
        [`POST ${AUDIT_PATH}`]: page([consoleRevoke, oldShapeRevoke, cleanUp, reset]),
      }),
    );
    await openAudit(deps);
    await screen.findByRole("table");

    // A console revoke: the actor is the operator who did it; the subject is the grant's person.
    const consoleRow = rowOf("req-console");
    expect(within(consoleRow).getByTitle(ME_ID)).not.toBeNull();
    expect(within(consoleRow).getByTitle(ME_ID).textContent).toBe("11111111-111");
    expect(within(consoleRow).getByTitle(SUBJECT_ID)).not.toBeNull();
    expect(within(consoleRow).queryByText(AUDIT_NOT_FROM_CONSOLE)).toBeNull();
    expect(within(consoleRow).getByText("SUP-1234").className).toContain("whitespace-nowrap");

    // An old-shape row and a closed-window clean-up row: no actor.
    for (const id of [OLD_ID, CLOSED_ID]) {
      const row = screen.getByTitle(id).closest("[role=row]") as HTMLElement;
      expect(within(row).getByText(AUDIT_NOT_FROM_CONSOLE)).not.toBeNull();
    }
    expect(screen.getAllByText(AUDIT_NOT_FROM_CONSOLE)).toHaveLength(2);

    // A reset: the operator in user_id is the actor, the target is the subject.
    const resetRow = rowOf("Second factor reset");
    expect(within(resetRow).getByTitle(OTHER_ID)).not.toBeNull();
    expect(within(resetRow).getByTitle(SUBJECT_ID)).not.toBeNull();
    expect(within(resetRow).queryByText(AUDIT_NOT_FROM_CONSOLE)).toBeNull();
  });

  it("places every action on one side of the actor rule", () => {
    const placed = [...GRANT_ACTIONS, ...ACTOR_IS_USER_ACTIONS];
    expect(placed.sort()).toEqual(Object.keys(OPERATOR_ACTION_LABELS).sort());
  });

  it("names the operator who sent an enrolment link, with the invited operator as the subject", async () => {
    const sent = event({
      id: "15",
      userId: SUBJECT_ID,
      actorUserId: ME_ID,
      action: "enrolment_link_sent",
      ticketReference: "SUP-77",
    });
    const deps = stubDeps(routesFor({ [`POST ${AUDIT_PATH}`]: page([sent]) }));
    await openAudit(deps);
    await screen.findByRole("table");

    const cells = within(rowOf("SUP-77")).getAllByRole("cell");
    const ids = cells.map((cell) => cell.textContent);
    expect(ids.indexOf(shortId(ME_ID))).toBeGreaterThanOrEqual(0);
    expect(ids.indexOf(shortId(ME_ID))).toBeLessThan(ids.indexOf(shortId(SUBJECT_ID)));
  });

  it("shows an action the list does not know by its key", async () => {
    const deps = stubDeps(routesFor({ [`POST ${AUDIT_PATH}`]: page([unknown]) }));
    await openAudit(deps);
    await screen.findByText("future_thing_v2");
  });

  it("shows the empty state", async () => {
    const deps = stubDeps(routesFor({ [`POST ${AUDIT_PATH}`]: page([]) }));
    await openAudit(deps);
    await screen.findByText(AUDIT_EMPTY_MESSAGE);
    expect(screen.queryByRole("table")).toBeNull();
    expect(screen.queryByRole("button", { name: AUDIT_LOAD_MORE_LABEL })).toBeNull();
  });

  it("shows the error banner when the events cannot be read", async () => {
    const deps = stubDeps(routesFor({ [`POST ${AUDIT_PATH}`]: { status: 503 } }));
    await openAudit(deps);
    await screen.findByRole("alert");
    expect(screen.queryByRole("table")).toBeNull();
  });

  it("keeps nothing in storage and no ID in the address", async () => {
    const watcher = watchStorage();
    const deps = stubDeps(routesFor({ [`POST ${AUDIT_PATH}`]: page([consoleRevoke]) }));
    await openAudit(deps);
    await screen.findByRole("table");
    fireEvent.change(screen.getByLabelText(AUDIT_FILTER_ID_LABEL), {
      target: { value: SUBJECT_ID },
    });
    expect(stored()).toEqual({ local: 0, session: 0 });
    expect(JSON.stringify(watcher.calls)).not.toContain(SUBJECT_ID);
    expect(window.location.href).not.toContain(SUBJECT_ID);
    watcher.restore();
  });

  it("passes axe with rows and when empty", async () => {
    const options = { rules: { "color-contrast": { enabled: false } } };
    const deps = stubDeps(
      routesFor({
        [`POST ${AUDIT_PATH}`]: page([consoleRevoke, oldShapeRevoke, reset, unknown], "c"),
      }),
    );
    const { container, unmount } = await openAudit(deps);
    await screen.findByRole("table");
    let results = await axe.run(container, options);
    expect(results.violations).toEqual([]);
    unmount();

    const empty = stubDeps(routesFor({ [`POST ${AUDIT_PATH}`]: page([]) }));
    const view = await openAudit(empty);
    await screen.findByText(AUDIT_EMPTY_MESSAGE);
    results = await axe.run(view.container, options);
    expect(results.violations).toEqual([]);
  });
});

describe("Audit page dates", () => {
  afterEach(() => {
    history.replaceState(null, "", "#/");
    vi.restoreAllMocks();
  });

  it("prints the time in Sydney with seconds, and keeps the exact UTC time in the title", async () => {
    const late = event({
      id: "20",
      requestId: "req-late",
      occurredAt: "2026-12-13T14:30:07.000Z",
    });
    const deps = stubDeps(routesFor({ [`POST ${AUDIT_PATH}`]: page([late]) }));
    await openAudit(deps);
    await screen.findByRole("table");
    const row = rowOf("req-late");
    const timePart = within(row).getByText("1:30:07 am");
    expect(timePart.className).toContain("whitespace-nowrap");
    const when = timePart.closest("time")!;
    expect(when.textContent).toBe("14 Dec 2026, 1:30:07 am");
    expect(when.closest("[title]")!.getAttribute("title")).toBe("2026-12-13T14:30:07.000Z (UTC)");
  });
  it("filters by action: the Action select sends the action in the body and nothing in the URL", async () => {
    const deps = stubDeps(routesFor({ [`POST ${AUDIT_PATH}`]: page([consoleRevoke]) }));
    await openAudit(deps);
    await screen.findByRole("table");
    fireEvent.change(screen.getByRole("combobox", { name: AUDIT_ACTION_FILTER_LABEL }), {
      target: { value: "signed_in" },
    });
    fireEvent.click(screen.getByRole("button", { name: AUDIT_APPLY_LABEL }));
    await waitFor(() => expect(callsTo(deps)).toHaveLength(2));
    expect(callsTo(deps)[1]!.body).toEqual({ action: "signed_in" });
    expect(callsTo(deps)[1]!.url).toBe(AUDIT_PATH);
  });

  it("arrives filtered to one organisation, shows a removable chip, and keeps the id out of the request path", async () => {
    const ORG = "66666666-6666-4666-8666-666666666666";
    const deps = stubDeps(routesFor({ [`POST ${AUDIT_PATH}`]: page([consoleRevoke]) }));
    const view = renderAt(`#/audit?organisationId=${ORG}`, deps);
    await screen.findByRole("heading", { level: 1, name: AUDIT_HEADING });
    await screen.findByRole("table");
    expect(callsTo(deps)[0]!.body).toEqual({ organisationId: ORG });
    expect(callsTo(deps)[0]!.url).toBe(AUDIT_PATH);
    expect(screen.getByText(ORG.slice(0, 8), { exact: false })).not.toBeNull();

    fireEvent.click(screen.getByRole("button", { name: AUDIT_ORGANISATION_CHIP_REMOVE_LABEL }));
    await waitFor(() => expect(callsTo(deps)).toHaveLength(2));
    expect(callsTo(deps)[1]!.body).toEqual({});
    expect(screen.queryByRole("button", { name: AUDIT_ORGANISATION_CHIP_REMOVE_LABEL })).toBeNull();
    view.unmount();
  });

  it("ignores an organisation in the URL that is not an id", async () => {
    const deps = stubDeps(routesFor({ [`POST ${AUDIT_PATH}`]: page([consoleRevoke]) }));
    renderAt("#/audit?organisationId=not-an-id", deps);
    await screen.findByRole("table");
    expect(callsTo(deps)[0]!.body).toEqual({});
    expect(screen.queryByRole("button", { name: AUDIT_ORGANISATION_CHIP_REMOVE_LABEL })).toBeNull();
  });
});
