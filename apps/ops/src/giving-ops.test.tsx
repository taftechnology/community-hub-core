import { configure, fireEvent, screen, waitFor, within } from "@testing-library/react";
import axe from "axe-core";
import { afterEach, describe, expect, it, vi } from "vitest";

import { BILLING_DIALOG_PASSKEY_LABEL, TICKET_LABEL } from "./messages.js";
import { noBillingRecord } from "./billing-test-support.js";
import {
  GIVING_EMAILS_CONFIRM_LABEL,
  GIVING_EMAILS_DIALOG_TITLE,
  GIVING_EMAILS_DONE_MESSAGE,
  GIVING_NO_ACCOUNT_MESSAGE,
  GIVING_RECEIPT_CHANGE_LABEL,
  GIVING_RECEIPT_CHANGED_MESSAGE,
  GIVING_RECEIPT_DIALOG_TITLE,
  GIVING_RECEIPT_FIELD_LABEL,
  GIVING_RECEIPT_HEADING,
  GIVING_RECEIPT_INVALID_MESSAGE,
  GIVING_RECEIPT_LOAD_ERROR_MESSAGE,
  GIVING_RECEIPT_NONE_MESSAGE,
  GIVING_RECEIPT_NAV_LABEL,
  GIVING_WORDING_INVALID_MESSAGE,
  TICKET_INVALID_MESSAGE,
  TRY_AGAIN_BUTTON_LABEL,
} from "./messages.js";
import { renderAt, stubDeps, type StubRoutes } from "./test-support.js";

configure({ asyncUtilTimeout: 10_000 });
vi.setConfig({ testTimeout: 30_000 });

const TICKET = "SUP-1234";
const ORG_ID = "00000000-0000-4000-8000-0000000000a1";
const COMMUNITY_ID = "00000000-0000-4000-8000-0000000000b1";
const GET = "/v1/ops/giving/receipt-default/get";
const SET = "/v1/ops/giving/receipt-default/set";
const RECEIPT_OPTIONS = "/v1/ops/giving/receipt-default/options";
const EMAILS_OPTIONS = "/v1/ops/giving/stripe-emails-off/options";
const EMAILS_CONFIRM = "/v1/ops/giving/stripe-emails-off/confirm";
const options = { challenge: "dGVzdC1jaGFsbGVuZ2U", rpId: "ops.example.test" };

const adminMe = { status: 200, body: { roles: ["platform_admin"] } };
const supportMe = { status: 200, body: { roles: ["platform_support"] } };
const securityMe = { status: 200, body: { roles: ["platform_security"] } };

const WORDING = "Thank you for your gift. This receipt is for your records.";

function receiptRoutes(me: StubRoutes[string], get: StubRoutes[string], extra: StubRoutes = {}) {
  return {
    "GET /v1/ops/me": me,
    "GET /v1/ops/directory": { status: 200, body: { organisations: [], truncated: false } },
    [`POST ${GET}`]: get,
    [`POST ${RECEIPT_OPTIONS}`]: { status: 200, body: options },
    ...extra,
  } satisfies StubRoutes;
}

const current = { status: 200, body: { wording: WORDING, updatedAt: "2026-12-10T01:00:00.000Z" } };

function callsTo(deps: ReturnType<typeof stubDeps>, path: string) {
  return deps.calls.filter((c) => c.path === path);
}

async function openReceipt(deps: ReturnType<typeof stubDeps>) {
  const view = renderAt("#/giving/receipt-wording", deps);
  await screen.findByRole("heading", { level: 1, name: GIVING_RECEIPT_HEADING });
  return view;
}

describe("Giving receipt wording", () => {
  afterEach(() => {
    history.replaceState(null, "", "#/");
    vi.restoreAllMocks();
  });

  it("shows the loading state, then the wording, reading it with an empty body", async () => {
    let release!: (res: Response) => void;
    const held = new Promise<Response>((resolve) => {
      release = resolve;
    });
    const deps = stubDeps(receiptRoutes(adminMe, () => held));
    await openReceipt(deps);
    expect(await screen.findByRole("status")).not.toBeNull();
    release(new Response(JSON.stringify(current.body), { status: 200 }));
    await screen.findByText(WORDING);
    expect(callsTo(deps, GET)[0]!.body).toEqual({});
  });

  it("shows the empty state, and the error with Try again", async () => {
    let deps = stubDeps(
      receiptRoutes(adminMe, { status: 200, body: { wording: null, updatedAt: null } }),
    );
    const view = await openReceipt(deps);
    await screen.findByText(GIVING_RECEIPT_NONE_MESSAGE);
    view.unmount();

    deps = stubDeps(receiptRoutes(adminMe, [{ status: 500 }, current]));
    await openReceipt(deps);
    await screen.findByText(GIVING_RECEIPT_LOAD_ERROR_MESSAGE);
    fireEvent.click(screen.getByRole("button", { name: TRY_AGAIN_BUTTON_LABEL }));
    await screen.findByText(WORDING);
  });

  it("gives platform_support the wording and no Change button", async () => {
    await openReceipt(stubDeps(receiptRoutes(supportMe, current)));
    await screen.findByText(WORDING);
    expect(screen.queryByRole("button", { name: GIVING_RECEIPT_CHANGE_LABEL })).toBeNull();
  });

  it("sends an operator without the permission to the directory", async () => {
    renderAt("#/giving/receipt-wording", stubDeps(receiptRoutes(securityMe, current)));
    await screen.findByRole("heading", { level: 1, name: "Directory" });
    expect(screen.queryByText(WORDING)).toBeNull();
    expect(screen.queryByRole("link", { name: GIVING_RECEIPT_NAV_LABEL })).toBeNull();
  });

  it("offers the page in the navigation to an operator who may read it", async () => {
    renderAt("#/", stubDeps(receiptRoutes(supportMe, current)));
    expect(await screen.findByRole("link", { name: GIVING_RECEIPT_NAV_LABEL })).not.toBeNull();
  });

  it("checks the wording and the ticket before the passkey step", async () => {
    const deps = stubDeps(receiptRoutes(adminMe, current));
    await openReceipt(deps);
    await screen.findByText(WORDING);
    fireEvent.click(screen.getByRole("button", { name: GIVING_RECEIPT_CHANGE_LABEL }));
    const dialog = await screen.findByRole("dialog", { name: GIVING_RECEIPT_DIALOG_TITLE });
    fireEvent.change(within(dialog).getByLabelText(GIVING_RECEIPT_FIELD_LABEL), {
      target: { value: "   " },
    });
    fireEvent.click(within(dialog).getByRole("button", { name: BILLING_DIALOG_PASSKEY_LABEL }));
    await within(dialog).findByText(GIVING_RECEIPT_INVALID_MESSAGE);
    await within(dialog).findByText(TICKET_INVALID_MESSAGE);
    expect(callsTo(deps, RECEIPT_OPTIONS)).toHaveLength(0);
    expect(callsTo(deps, SET)).toHaveLength(0);
  });

  it("sends the new wording and the ticket after the passkey step, then reads it again", async () => {
    const deps = stubDeps(
      receiptRoutes(
        adminMe,
        [
          current,
          { status: 200, body: { wording: "New wording.", updatedAt: "2026-12-14T01:00:00.000Z" } },
        ],
        { [`POST ${SET}`]: { status: 200, body: { saved: true } } },
      ),
    );
    await openReceipt(deps);
    await screen.findByText(WORDING);
    fireEvent.click(screen.getByRole("button", { name: GIVING_RECEIPT_CHANGE_LABEL }));
    const dialog = await screen.findByRole("dialog", { name: GIVING_RECEIPT_DIALOG_TITLE });
    fireEvent.change(within(dialog).getByLabelText(GIVING_RECEIPT_FIELD_LABEL), {
      target: { value: " New wording. " },
    });
    fireEvent.change(within(dialog).getByLabelText(TICKET_LABEL), { target: { value: TICKET } });
    fireEvent.click(within(dialog).getByRole("button", { name: BILLING_DIALOG_PASSKEY_LABEL }));
    await screen.findByText(GIVING_RECEIPT_CHANGED_MESSAGE);

    const sent = callsTo(deps, SET);
    expect(sent).toHaveLength(1);
    const body = sent[0]!.body as Record<string, unknown>;
    expect(Object.keys(body).sort()).toEqual(["assertion", "ticketReference", "wording"]);
    expect(body.wording).toBe("New wording.");
    expect(body.ticketReference).toBe(TICKET);
    expect(deps.credentials.get).toHaveBeenCalledTimes(1);
    expect(callsTo(deps, RECEIPT_OPTIONS)).toHaveLength(1);
    await screen.findByText("New wording.");
  });

  it("says why when the service refuses the wording", async () => {
    const deps = stubDeps(
      receiptRoutes(adminMe, current, {
        [`POST ${SET}`]: { status: 400, body: { error: "wording_invalid" } },
      }),
    );
    await openReceipt(deps);
    await screen.findByText(WORDING);
    fireEvent.click(screen.getByRole("button", { name: GIVING_RECEIPT_CHANGE_LABEL }));
    const dialog = await screen.findByRole("dialog", { name: GIVING_RECEIPT_DIALOG_TITLE });
    fireEvent.change(within(dialog).getByLabelText(TICKET_LABEL), { target: { value: TICKET } });
    fireEvent.click(within(dialog).getByRole("button", { name: BILLING_DIALOG_PASSKEY_LABEL }));
    await screen.findByText(GIVING_WORDING_INVALID_MESSAGE);
  });

  it("passes axe, with the dialog open", async () => {
    const options = { rules: { "color-contrast": { enabled: false } } };
    const deps = stubDeps(receiptRoutes(adminMe, current));
    const { container } = await openReceipt(deps);
    await screen.findByText(WORDING);
    expect((await axe.run(container, options)).violations).toEqual([]);
    fireEvent.click(screen.getByRole("button", { name: GIVING_RECEIPT_CHANGE_LABEL }));
    await screen.findByRole("dialog", { name: GIVING_RECEIPT_DIALOG_TITLE });
    expect((await axe.run(document.body, options)).violations).toEqual([]);
  });
});

const community = {
  id: COMMUNITY_ID,
  slug: "st-mary",
  name: "St Mary",
  typeKey: "church",
  typeLabel: "Parish / church",
  verticalPack: "faith-church",
  suspendedAt: null,
  suspendedReason: null,
};

function orgRoutes(me: StubRoutes[string], extra: StubRoutes = {}): StubRoutes {
  return {
    "GET /v1/ops/me": me,
    "POST /v1/ops/organisations/get": {
      status: 200,
      body: {
        id: ORG_ID,
        slug: "diocese-one",
        name: "Diocese One",
        kind: "explicit",
        region: "au",
        communities: [community],
        billingCollection: null,
      },
    },
    "POST /v1/ops/community-types/list": { status: 200, body: [] },
    "POST /v1/ops/billing/organisations/get": noBillingRecord,
    [`POST ${EMAILS_OPTIONS}`]: { status: 200, body: options },
    ...extra,
  };
}

async function openOrganisation(deps: ReturnType<typeof stubDeps>) {
  const view = renderAt(`#/organisations/${ORG_ID}`, deps);
  await screen.findByRole("heading", { level: 3, name: "St Mary" });
  return view;
}

describe("Stripe emails step on a community", () => {
  afterEach(() => {
    history.replaceState(null, "", "#/");
    vi.restoreAllMocks();
  });

  it("shows the step only to platform_admin", async () => {
    let deps = stubDeps(orgRoutes(adminMe));
    const view = await openOrganisation(deps);
    await screen.findByRole("button", { name: GIVING_EMAILS_CONFIRM_LABEL });
    view.unmount();

    deps = stubDeps(orgRoutes(supportMe));
    await openOrganisation(deps);
    expect(screen.queryByRole("button", { name: GIVING_EMAILS_CONFIRM_LABEL })).toBeNull();
  });

  it("sends the community id and the ticket after the passkey step", async () => {
    const deps = stubDeps(
      orgRoutes(adminMe, {
        [`POST ${EMAILS_CONFIRM}`]: { status: 200, body: { confirmed: true } },
      }),
    );
    await openOrganisation(deps);
    fireEvent.click(await screen.findByRole("button", { name: GIVING_EMAILS_CONFIRM_LABEL }));
    const dialog = await screen.findByRole("dialog", { name: GIVING_EMAILS_DIALOG_TITLE });
    fireEvent.click(within(dialog).getByRole("button", { name: BILLING_DIALOG_PASSKEY_LABEL }));
    await within(dialog).findByText(TICKET_INVALID_MESSAGE);
    expect(callsTo(deps, EMAILS_CONFIRM)).toHaveLength(0);

    fireEvent.change(within(dialog).getByLabelText(TICKET_LABEL), { target: { value: TICKET } });
    fireEvent.click(within(dialog).getByRole("button", { name: BILLING_DIALOG_PASSKEY_LABEL }));
    await screen.findByText(GIVING_EMAILS_DONE_MESSAGE);
    const sent = callsTo(deps, EMAILS_CONFIRM);
    expect(sent).toHaveLength(1);
    const body = sent[0]!.body as Record<string, unknown>;
    expect(Object.keys(body).sort()).toEqual(["assertion", "communityId", "ticketReference"]);
    expect(body.communityId).toBe(COMMUNITY_ID);
    expect(body.ticketReference).toBe(TICKET);
    expect(callsTo(deps, EMAILS_OPTIONS)).toHaveLength(1);
  });

  it("says so when the community has no payments account", async () => {
    const deps = stubDeps(
      orgRoutes(adminMe, {
        [`POST ${EMAILS_CONFIRM}`]: { status: 404, body: { error: "no_account" } },
      }),
    );
    await openOrganisation(deps);
    fireEvent.click(await screen.findByRole("button", { name: GIVING_EMAILS_CONFIRM_LABEL }));
    const dialog = await screen.findByRole("dialog", { name: GIVING_EMAILS_DIALOG_TITLE });
    fireEvent.change(within(dialog).getByLabelText(TICKET_LABEL), { target: { value: TICKET } });
    fireEvent.click(within(dialog).getByRole("button", { name: BILLING_DIALOG_PASSKEY_LABEL }));
    await screen.findByText(GIVING_NO_ACCOUNT_MESSAGE);
  });

  it("passes axe, with the dialog open", async () => {
    const options = { rules: { "color-contrast": { enabled: false } } };
    const deps = stubDeps(orgRoutes(adminMe));
    const { container } = await openOrganisation(deps);
    fireEvent.click(await screen.findByRole("button", { name: GIVING_EMAILS_CONFIRM_LABEL }));
    await screen.findByRole("dialog", { name: GIVING_EMAILS_DIALOG_TITLE });
    await waitFor(async () => {
      expect((await axe.run(document.body, options)).violations).toEqual([]);
    });
    expect((await axe.run(container, options)).violations).toEqual([]);
  });
});
