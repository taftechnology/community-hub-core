import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import axe from "axe-core";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  ALREADY_SUSPENDED_MESSAGE,
  AUDIT_FAILED_NOTE,
  BILLING_FAILED_NOTE,
  BILLING_MISMATCH_MESSAGE,
  BILLING_QUANTITY_MISMATCH_MESSAGE,
  COMMUNITY_NAME_LABEL,
  COMMUNITY_PACK_LABEL,
  COMMUNITY_SAVE_LABEL,
  COMMUNITY_TYPE_LABEL,
  COMMUNITY_TYPE_PACK_NOTE,
  KIND_SEVERAL_LABEL,
  NAME_INVALID_MESSAGE,
  NOTHING_TO_SAVE_MESSAGE,
  OPERATORS_COPIED_MESSAGE,
  OPERATORS_COPY_LABEL,
  ORGANISATION_COPY_SLUG_LABEL,
  ORGANISATION_DETAILS_HEADING,
  ORGANISATION_LOAD_ERROR_MESSAGE,
  ORGANISATION_SLUG_COPIED_MESSAGE,
  ORGANISATION_NAME_LABEL,
  ORGANISATION_HEADING,
  ORGANISATION_NOT_FOUND_MESSAGE,
  ORGANISATION_SAVE_LABEL,
  ORGANISATION_TERM_ID,
  PASSKEY_FAILED_MESSAGE,
  RECONCILE_ALSO_UPDATED_NOTE,
  RECONCILE_BUTTON_LABEL,
  RECONCILE_DIALOG_CONFIRM_LABEL,
  RECONCILE_PAUSED_MESSAGE,
  RECONCILE_RESUMED_MESSAGE,
  RECONCILE_UPDATED_MESSAGE,
  SAVED_MESSAGE,
  STRIPE_SUSPEND_SENTENCE,
  SUSPEND_DIALOG_CONFIRM_LABEL,
  SUSPEND_DIALOG_TITLE,
  SUSPEND_REASON_LABEL,
  SUSPENDED_DONE_MESSAGE,
  SUSPENDED_PAUSED_MESSAGE,
  TICKET_INVALID_MESSAGE,
  TICKET_LABEL,
  TRY_AGAIN_BUTTON_LABEL,
  UNSUSPEND_DIALOG_CONFIRM_LABEL,
  UNSUSPEND_DIALOG_TITLE,
  UNSUSPENDED_RESUMED_MESSAGE,
  suspendDialogDescription,
} from "./messages.js";
import { noBillingRecord } from "./billing-test-support.js";
import { renderAt, stubDeps, type StubRoutes } from "./test-support.js";

const ORG_ID = "00000000-0000-4000-8000-0000000000a1";
const MARY_ID = "00000000-0000-4000-8000-0000000000b1";
const JOHN_ID = "00000000-0000-4000-8000-0000000000b2";
const TICKET = "SUP-1234";
const HASH = `#/organisations/${ORG_ID}`;

const GET = "/v1/ops/organisations/get";
const LIFECYCLE_OPTIONS = "/v1/ops/communities/lifecycle/options";
const SUSPEND = "/v1/ops/communities/suspend";
const UNSUSPEND = "/v1/ops/communities/unsuspend";
const RECONCILE = "/v1/ops/organisations/billing/reconcile";
const COMMUNITY_UPDATE = "/v1/ops/communities/update";
const ORGANISATION_UPDATE = "/v1/ops/organisations/update";

type Community = {
  id: string;
  slug: string;
  name: string | null;
  typeKey: string;
  typeLabel: string;
  verticalPack: string;
  suspendedAt: string | null;
  suspendedReason: string | null;
};

const mary: Community = {
  id: MARY_ID,
  slug: "st-mary",
  name: "St Mary",
  typeKey: "church",
  typeLabel: "Parish / church",
  verticalPack: "faith-church",
  suspendedAt: null,
  suspendedReason: null,
};
const john: Community = {
  id: JOHN_ID,
  slug: "st-john",
  name: null,
  typeKey: "church",
  typeLabel: "Parish / church",
  verticalPack: "faith-church",
  suspendedAt: "2026-12-01T09:30:00.000Z",
  suspendedReason: "non_payment",
};

function detail(
  communities: Community[],
  billingCollection: {
    expected: string;
    actual: string;
    quantityMismatch?: { communities: number; billed: number };
  } | null = null,
) {
  return {
    id: ORG_ID,
    slug: "diocese-one",
    name: "Diocese One",
    kind: "explicit",
    region: "au",
    communities,
    billingCollection,
  };
}

const types = [
  {
    key: "church",
    label: "Parish / church",
    defaultVerticalPack: "faith-church",
    communityCount: 2,
  },
  { key: "school", label: "School", defaultVerticalPack: "faith-church", communityCount: 0 },
];
const options = { challenge: "dGVzdC1jaGFsbGVuZ2U", rpId: "ops.example.test" };

const adminMe = { status: 200, body: { roles: ["platform_admin"] } };
const supportMe = { status: 200, body: { roles: ["platform_support"] } };

function routes(
  org: StubRoutes[string],
  me: StubRoutes[string] = adminMe,
  extra: StubRoutes = {},
): StubRoutes {
  return {
    "GET /v1/ops/me": me,
    [`POST ${GET}`]: org,
    "POST /v1/ops/community-types/list": { status: 200, body: types },
    // The Recent operator actions panel: nothing yet, so it shows its plain line and no alert.
    "POST /v1/ops/audit/events": { status: 200, body: { events: [], nextCursor: null } },
    [`POST ${LIFECYCLE_OPTIONS}`]: { status: 200, body: options },
    // The billing panel (ops-plan-prices): an organisation with no billing record, so it shows a
    // plain line and no alert.
    "POST /v1/ops/billing/organisations/get": noBillingRecord,
    // The Modules panel: an organisation with nothing to allocate, so it shows plain lines and no alert.
    "POST /v1/ops/entitlements/organisations/get": {
      status: 200,
      body: {
        organisationId: "00000000-0000-4000-8000-000000000001",
        planKey: null,
        billingSetsPlan: false,
        plans: [],
        addOns: [],
        exceptions: [],
        entitledKeys: [],
        communities: [],
      },
    },
    // The Website part of each card: no community has one.
    "POST /v1/ops/websites/list": { status: 200, body: { setUp: true, websites: [] } },
    ...extra,
  };
}

function ok(body: unknown) {
  return { status: 200, body };
}

async function openPage(deps: ReturnType<typeof stubDeps>, heading = "Diocese One") {
  const view = renderAt(HASH, deps);
  await screen.findByRole("heading", { level: 2, name: heading });
  await screen.findByRole("heading", { level: 2, name: /^Communities \(\d+\)$/ });
  return view;
}

function card(name: string): HTMLElement {
  const heading = screen.getByRole("heading", { level: 3, name });
  return heading.closest("li") as HTMLElement;
}

function callsTo(deps: ReturnType<typeof stubDeps>, path: string) {
  return deps.calls.filter((c) => c.path === path);
}

describe("Organisation screen", () => {
  afterEach(() => {
    history.replaceState(null, "", "#/");
    vi.restoreAllMocks();
  });

  describe("states", () => {
    it("shows loading, then the organisation, reading it by its id in the body only", async () => {
      let release!: (res: Response) => void;
      const pending = new Promise<Response>((resolve) => {
        release = resolve;
      });
      const deps = stubDeps(routes(() => pending));
      renderAt(HASH, deps);
      await screen.findByRole("status");
      release(new Response(JSON.stringify(detail([mary, john])), { status: 200 }));
      await screen.findByRole("heading", { level: 2, name: "Diocese One" });

      const call = callsTo(deps, GET)[0]!;
      expect(call.body).toEqual({ organisationId: ORG_ID });
      expect(call.url).toBe(GET);
      expect(screen.getByText(KIND_SEVERAL_LABEL)).not.toBeNull();
      // The slug is in the name row and in Details.
      expect(screen.getAllByText("diocese-one")).toHaveLength(2);
    });

    it("shows the ten newest operator actions with a link to the filtered Audit, and an empty line", async () => {
      const events = Array.from({ length: 10 }, (_, i) => ({
        id: `e${i}`,
        userId: MARY_ID,
        actorUserId: null,
        targetUserId: null,
        targetOrganisationId: ORG_ID,
        targetCommunityId: null,
        action: "community_suspend",
        roleKey: null,
        ticketReference: `SUP-${1000 + i}`,
        requestId: null,
        occurredAt: "2026-12-05T01:00:00.000Z",
      }));
      const deps = stubDeps(
        routes(ok(detail([mary, john])), adminMe, {
          "POST /v1/ops/audit/events": ok({ events, nextCursor: "next" }),
        }),
      );
      await openPage(deps);
      const heading = await screen.findByRole("heading", {
        level: 2,
        name: "Recent operator actions",
      });
      const panel = within(heading.closest("section")!);
      expect(panel.getAllByRole("listitem")).toHaveLength(10);
      expect(panel.getAllByText("Community suspended")).toHaveLength(10);
      // The operator, as the first 12 characters of the ID, and no raw action key.
      expect(panel.getAllByText(MARY_ID.slice(0, 12))).toHaveLength(10);
      expect(panel.queryByText("community_suspend")).toBeNull();
      expect(panel.getByRole("link", { name: "View all in Audit" }).getAttribute("href")).toBe(
        `#/audit?organisationId=${ORG_ID}`,
      );
      expect(callsTo(deps, "/v1/ops/audit/events")[0]!.body).toEqual({
        organisationId: ORG_ID,
        limit: 10,
      });
    });

    it("says there are no operator actions yet, and offers Retry when they cannot be read", async () => {
      const first = await openPage(stubDeps(routes(ok(detail([mary, john])))));
      expect(
        await screen.findByText("No operator actions on this organisation yet."),
      ).not.toBeNull();
      first.unmount();

      const deps = stubDeps(
        routes(ok(detail([mary, john])), adminMe, {
          "POST /v1/ops/audit/events": [{ status: 500 }, ok({ events: [], nextCursor: null })],
        }),
      );
      await openPage(deps);
      const heading = await screen.findByRole("heading", {
        level: 2,
        name: "Recent operator actions",
      });
      const panel = within(heading.closest("section")!);
      await panel.findByRole("alert");
      fireEvent.click(panel.getByRole("button", { name: "Try again" }));
      expect(
        await panel.findByText("No operator actions on this organisation yet."),
      ).not.toBeNull();
    });

    it("shows when the organisation was created, or that it is not recorded", async () => {
      const first = renderAt(
        HASH,
        stubDeps(routes(ok({ ...detail([mary, john]), createdAt: "2026-12-03T01:00:00.000Z" }))),
      );
      await screen.findByRole("heading", { level: 2, name: "Diocese One" });
      expect(screen.getByText("Created")).not.toBeNull();
      expect(screen.getByText(/3 Dec(ember)? 2026/)).not.toBeNull();
      first.unmount();

      renderAt(HASH, stubDeps(routes(ok({ ...detail([mary, john]), createdAt: null }))));
      await screen.findByRole("heading", { level: 2, name: "Diocese One" });
      expect(screen.getByText("Not recorded")).not.toBeNull();
    });

    it("lays out the name row, Details and Communities as the canvas does", async () => {
      const writeText = vi.fn().mockResolvedValue(undefined);
      Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
      const deps = stubDeps(routes(ok(detail([mary, john]))));
      await openPage(deps);

      // The name row: the name, the slug in mono and Copy slug. The console has no organisation
      // status, so the row shows no status badge.
      const name = screen.getByRole("heading", { level: 2, name: "Diocese One" });
      const row = name.parentElement as HTMLElement;
      expect(row.querySelector("[data-slot=status-badge]")).toBeNull();
      expect(within(row).getByText("diocese-one").className).toContain("font-mono");
      const copy = within(row).getByRole("button", { name: ORGANISATION_COPY_SLUG_LABEL });
      expect(copy.querySelector("svg")).not.toBeNull();
      fireEvent.click(copy);
      await waitFor(() => expect(writeText).toHaveBeenCalledWith("diocese-one"));
      expect(await within(row).findByText(ORGANISATION_SLUG_COPIED_MESSAGE)).not.toBeNull();

      // Details is a titled panel, and the count is in the Communities title.
      expect(
        screen.getByRole("heading", { level: 2, name: ORGANISATION_DETAILS_HEADING }),
      ).not.toBeNull();
      expect(screen.getByRole("heading", { level: 2, name: "Communities (2)" })).not.toBeNull();
    });

    it("shows no organisation status badge, even when every community is suspended", async () => {
      const deps = stubDeps(
        routes(
          ok(
            detail([
              { ...mary, suspendedAt: "2026-11-01T00:00:00.000Z", suspendedReason: "non_payment" },
            ]),
          ),
        ),
      );
      await openPage(deps);
      const row = screen.getByRole("heading", { level: 2, name: "Diocese One" })
        .parentElement as HTMLElement;
      expect(row.querySelector("[data-slot=status-badge]")).toBeNull();
      expect(within(row).queryByText("Suspended")).toBeNull();
    });

    it("titles the screen Organisation as its only h1 and shows the name as an h2", async () => {
      const deps = stubDeps(routes(ok(detail([mary]))));
      await openPage(deps);

      const h1s = screen.getAllByRole("heading", { level: 1 });
      expect(h1s).toHaveLength(1);
      expect(h1s[0]?.textContent).toBe(ORGANISATION_HEADING);
      expect(screen.getByRole("heading", { level: 2, name: "Diocese One" })).not.toBeNull();
    });

    it("shows the organisation ID in the details, short on screen and in full on a copy button", async () => {
      const writeText = vi.fn().mockResolvedValue(undefined);
      Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
      const deps = stubDeps(routes(ok(detail([mary]))));
      await openPage(deps);

      const term = screen.getByText(ORGANISATION_TERM_ID);
      expect(term.tagName).toBe("DT");
      const shown = screen.getByTitle(ORG_ID);
      expect(shown.textContent).toBe(ORG_ID.slice(0, 12));
      expect(term.closest("section")?.contains(shown)).toBe(true);

      fireEvent.click(
        screen.getByRole("button", { name: `${OPERATORS_COPY_LABEL} of ${ORG_ID.slice(0, 12)}` }),
      );
      await waitFor(() => expect(writeText).toHaveBeenCalledWith(ORG_ID));
      expect(await screen.findByText(OPERATORS_COPIED_MESSAGE)).not.toBeNull();
    });

    it("shows not found for an unknown organisation", async () => {
      const deps = stubDeps(routes({ status: 404, body: { error: "not_found" } }));
      renderAt(HASH, deps);
      const alert = await screen.findByRole("alert");
      expect(alert.textContent).toBe(ORGANISATION_NOT_FOUND_MESSAGE);
    });

    it("shows an error with Try again that reads it again", async () => {
      const deps = stubDeps(routes([{ status: 503 }, ok(detail([mary]))]));
      renderAt(HASH, deps);
      const alert = await screen.findByRole("alert");
      expect(alert.textContent).toBe(ORGANISATION_LOAD_ERROR_MESSAGE);
      fireEvent.click(screen.getByRole("button", { name: TRY_AGAIN_BUTTON_LABEL }));
      await screen.findByRole("heading", { level: 2, name: "Diocese One" });
    });

    it("shows a community from before names existed by its slug, with No name yet", async () => {
      const deps = stubDeps(routes(ok(detail([john]))));
      await openPage(deps);
      const item = card("st-john");
      expect(within(item).getByText("No name yet")).not.toBeNull();
      expect(
        within(item).getByText("Suspended", { selector: "[data-slot=status-badge]" }),
      ).not.toBeNull();
      expect(within(item).getByText(/1 Dec 2026/)).not.toBeNull();
      expect(within(item).getByText(/Non-payment/)).not.toBeNull();
    });
  });

  describe("a platform_support operator", () => {
    it("sees the organisation but no edit, suspend, unsuspend or reconcile control", async () => {
      const deps = stubDeps(
        routes(ok(detail([mary, john], { expected: "active", actual: "paused" })), supportMe),
      );
      await openPage(deps);
      expect(screen.getByText(BILLING_MISMATCH_MESSAGE)).not.toBeNull();
      expect(screen.queryByRole("button", { name: RECONCILE_BUTTON_LABEL })).toBeNull();
      expect(screen.queryByRole("button", { name: /^(Suspend|Unsuspend)/ })).toBeNull();
      expect(screen.queryByRole("button", { name: ORGANISATION_SAVE_LABEL })).toBeNull();
      expect(screen.queryByRole("button", { name: COMMUNITY_SAVE_LABEL })).toBeNull();
      expect(screen.queryByLabelText(ORGANISATION_NAME_LABEL)).toBeNull();
      // They do not even ask for the type list that only the edit form needs.
      expect(callsTo(deps, "/v1/ops/community-types/list")).toHaveLength(0);
    });
  });

  describe("edit", () => {
    it("saves a changed organisation name and reads the organisation again", async () => {
      const deps = stubDeps(
        routes([ok(detail([mary])), ok({ ...detail([mary]), name: "Diocese Renamed" })], adminMe, {
          [`POST ${ORGANISATION_UPDATE}`]: { status: 204 },
        }),
      );
      await openPage(deps);
      fireEvent.change(screen.getByLabelText(ORGANISATION_NAME_LABEL), {
        target: { value: "Diocese Renamed" },
      });
      fireEvent.click(screen.getByRole("button", { name: ORGANISATION_SAVE_LABEL }));
      await screen.findByText(SAVED_MESSAGE);
      expect(callsTo(deps, ORGANISATION_UPDATE)[0]!.body).toEqual({
        organisationId: ORG_ID,
        name: "Diocese Renamed",
      });
      await screen.findByRole("heading", { level: 2, name: "Diocese Renamed" });
    });

    it("sends only what changed for a community, and says a type change keeps the pack", async () => {
      const deps = stubDeps(
        routes(ok(detail([mary])), adminMe, { [`POST ${COMMUNITY_UPDATE}`]: { status: 204 } }),
      );
      await openPage(deps);
      const item = card("St Mary");
      expect(within(item).getByText(COMMUNITY_TYPE_PACK_NOTE)).not.toBeNull();
      const typeField = within(item).getByLabelText(COMMUNITY_TYPE_LABEL);
      expect(typeField.getAttribute("aria-describedby")).not.toBeNull();
      await waitFor(() =>
        expect(within(item).getByRole("option", { name: "School" })).not.toBeNull(),
      );
      fireEvent.change(typeField, { target: { value: "school" } });
      fireEvent.click(within(item).getByRole("button", { name: COMMUNITY_SAVE_LABEL }));
      await screen.findByText(SAVED_MESSAGE);
      expect(callsTo(deps, COMMUNITY_UPDATE)[0]!.body).toEqual({
        communityId: MARY_ID,
        typeKey: "school",
      });
    });

    it("says when nothing changed and does not call the API", async () => {
      const deps = stubDeps(
        routes(ok(detail([mary])), adminMe, { [`POST ${COMMUNITY_UPDATE}`]: { status: 204 } }),
      );
      await openPage(deps);
      fireEvent.click(within(card("St Mary")).getByRole("button", { name: COMMUNITY_SAVE_LABEL }));
      await screen.findByText(NOTHING_TO_SAVE_MESSAGE);
      expect(callsTo(deps, COMMUNITY_UPDATE)).toHaveLength(0);
    });

    it("shows an invalid name beside its field", async () => {
      const deps = stubDeps(
        routes(ok(detail([mary])), adminMe, {
          [`POST ${COMMUNITY_UPDATE}`]: { status: 400, body: { error: "name_invalid" } },
        }),
      );
      await openPage(deps);
      const item = card("St Mary");
      const field = within(item).getByLabelText(COMMUNITY_NAME_LABEL);
      fireEvent.change(field, { target: { value: "x".repeat(121) } });
      fireEvent.click(within(item).getByRole("button", { name: COMMUNITY_SAVE_LABEL }));
      const error = await within(item).findByText(NAME_INVALID_MESSAGE);
      expect(field.getAttribute("aria-invalid")).toBe("true");
      expect(field.getAttribute("aria-describedby")).toContain(error.id);
      // The answer comes back after the click, so React shows the message first and moves focus in an
      // effect just after it.
      await waitFor(() => expect(document.activeElement).toBe(field));
    });

    it("offers the packs the types name", async () => {
      const deps = stubDeps(routes(ok(detail([mary]))));
      await openPage(deps);
      const pack = within(card("St Mary")).getByLabelText(COMMUNITY_PACK_LABEL);
      expect(within(pack).getByRole("option", { name: "faith-church" })).not.toBeNull();
    });
  });

  describe("suspend", () => {
    const suspendRoutes = (answer: StubRoutes[string], org = detail([mary, john])): StubRoutes =>
      routes(ok(org), adminMe, { [`POST ${SUSPEND}`]: answer });

    async function startSuspend(deps: ReturnType<typeof stubDeps>, name = "St Mary") {
      await openPage(deps);
      const item = card(name);
      fireEvent.click(within(item).getByRole("button", { name: `Suspend ${name}` }));
      return item;
    }

    it("refuses without a ticket: no dialog, no passkey", async () => {
      const deps = stubDeps(suspendRoutes({ status: 200, body: { billing: "unchanged" } }));
      const item = await startSuspend(deps);
      fireEvent.click(within(item).getByRole("button", { name: "Suspend…" }));
      const field = within(item).getByLabelText(TICKET_LABEL);
      const error = await within(item).findByText(TICKET_INVALID_MESSAGE);
      expect(field.getAttribute("aria-describedby")).toContain(error.id);
      expect(screen.queryByRole("dialog")).toBeNull();
      expect(deps.credentials.get).not.toHaveBeenCalled();
    });

    it("asks the reason from the fixed list and confirms in words, then posts with the passkey", async () => {
      const deps = stubDeps(suspendRoutes({ status: 200, body: { billing: "unchanged" } }));
      const item = await startSuspend(deps);
      const reason = within(item).getByLabelText(SUSPEND_REASON_LABEL);
      expect(
        within(reason)
          .getAllByRole("option")
          .map((o) => (o as HTMLOptionElement).value),
      ).toEqual(["non_payment", "client_request", "abuse", "other"]);
      fireEvent.change(reason, { target: { value: "abuse" } });
      fireEvent.change(within(item).getByLabelText(TICKET_LABEL), { target: { value: TICKET } });
      fireEvent.click(within(item).getByRole("button", { name: "Suspend…" }));

      const dialog = await screen.findByRole("dialog", { name: SUSPEND_DIALOG_TITLE });
      expect(within(dialog).getByText(suspendDialogDescription("St Mary", false))).not.toBeNull();
      expect(dialog.textContent).toContain(
        "Staff of St Mary will be able to sign in and look, but not change anything. Its public website and app content stay up.",
      );
      expect(callsTo(deps, SUSPEND)).toHaveLength(0);

      fireEvent.click(within(dialog).getByRole("button", { name: SUSPEND_DIALOG_CONFIRM_LABEL }));
      await screen.findByText(SUSPENDED_DONE_MESSAGE);
      expect(deps.credentials.get).toHaveBeenCalledTimes(1);
      const body = callsTo(deps, SUSPEND)[0]!.body as Record<string, unknown>;
      expect(body).toMatchObject({
        communityId: MARY_ID,
        reason: "abuse",
        ticketReference: TICKET,
      });
      expect(Object.keys(body.assertion as object).sort()).toEqual([
        "authenticatorData",
        "clientDataJSON",
        "credentialId",
        "signature",
      ]);
      // The organisation is read again, and the result has the focus.
      expect(callsTo(deps, GET).length).toBeGreaterThanOrEqual(2);
      await waitFor(() =>
        expect(document.activeElement).toBe(
          screen.getByText(SUSPENDED_DONE_MESSAGE).closest("[role]"),
        ),
      );
    });

    // The Stripe sentence appears only for the organisation's last active community, and only when
    // the organisation pays through Stripe (the detail has a billing collection).
    const stripeCases: {
      name: string;
      org: ReturnType<typeof detail>;
      stripe: boolean;
    }[] = [
      {
        name: "last active community, pays through Stripe",
        org: detail([mary, john], { expected: "active", actual: "active" }),
        stripe: true,
      },
      {
        name: "last active community, not paying through Stripe",
        org: detail([mary, john], null),
        stripe: false,
      },
      {
        name: "another active community remains, pays through Stripe",
        org: detail([mary, { ...john, suspendedAt: null, suspendedReason: null }], {
          expected: "active",
          actual: "active",
        }),
        stripe: false,
      },
    ];
    for (const testCase of stripeCases) {
      it(`Stripe sentence: ${testCase.name} -> ${testCase.stripe ? "shown" : "not shown"}`, async () => {
        const deps = stubDeps(
          suspendRoutes({ status: 200, body: { billing: "paused" } }, testCase.org),
        );
        const item = await startSuspend(deps);
        fireEvent.change(within(item).getByLabelText(TICKET_LABEL), { target: { value: TICKET } });
        fireEvent.click(within(item).getByRole("button", { name: "Suspend…" }));
        const dialog = await screen.findByRole("dialog", { name: SUSPEND_DIALOG_TITLE });
        expect(dialog.textContent?.includes(STRIPE_SUSPEND_SENTENCE)).toBe(testCase.stripe);
        expect(dialog.textContent).toContain("Staff of St Mary will be able to sign in");
        expect(dialog.textContent).toBe(
          `${SUSPEND_DIALOG_TITLE}${suspendDialogDescription("St Mary", testCase.stripe)}CancelSuspend and check my passkey`,
        );
      });
    }

    it("says Stripe collection is paused when the answer says paused", async () => {
      const deps = stubDeps(
        suspendRoutes(
          { status: 200, body: { billing: "paused" } },
          detail([mary, john], { expected: "active", actual: "active" }),
        ),
      );
      const item = await startSuspend(deps);
      fireEvent.change(within(item).getByLabelText(TICKET_LABEL), { target: { value: TICKET } });
      fireEvent.click(within(item).getByRole("button", { name: "Suspend…" }));
      const dialog = await screen.findByRole("dialog", { name: SUSPEND_DIALOG_TITLE });
      fireEvent.click(within(dialog).getByRole("button", { name: SUSPEND_DIALOG_CONFIRM_LABEL }));
      await screen.findByText(SUSPENDED_PAUSED_MESSAGE);
    });

    it("tells the operator when billing or the audit row failed, with the suspension standing", async () => {
      const deps = stubDeps(
        suspendRoutes({ status: 200, body: { billing: "failed", audit: "failed" } }),
      );
      const item = await startSuspend(deps);
      fireEvent.change(within(item).getByLabelText(TICKET_LABEL), { target: { value: TICKET } });
      fireEvent.click(within(item).getByRole("button", { name: "Suspend…" }));
      const dialog = await screen.findByRole("dialog", { name: SUSPEND_DIALOG_TITLE });
      fireEvent.click(within(dialog).getByRole("button", { name: SUSPEND_DIALOG_CONFIRM_LABEL }));
      const alert = await screen.findByText(BILLING_FAILED_NOTE);
      // True also when Stripe made the change and only its answer was lost.
      expect(alert.textContent).toContain("may not have been updated");
      expect(alert.textContent).toContain("if it shows a mismatch");
      expect(alert.closest("[role=alert]")?.textContent).toContain(SUSPENDED_DONE_MESSAGE);
      expect(alert.closest("[role=alert]")?.textContent).toContain(AUDIT_FAILED_NOTE);
    });

    it("answers already_suspended with its own message and reads the organisation again", async () => {
      const deps = stubDeps(suspendRoutes({ status: 409, body: { error: "already_suspended" } }));
      const item = await startSuspend(deps);
      fireEvent.change(within(item).getByLabelText(TICKET_LABEL), { target: { value: TICKET } });
      fireEvent.click(within(item).getByRole("button", { name: "Suspend…" }));
      const dialog = await screen.findByRole("dialog", { name: SUSPEND_DIALOG_TITLE });
      fireEvent.click(within(dialog).getByRole("button", { name: SUSPEND_DIALOG_CONFIRM_LABEL }));
      expect((await screen.findByRole("alert")).textContent).toBe(ALREADY_SUSPENDED_MESSAGE);
      expect(callsTo(deps, GET).length).toBeGreaterThanOrEqual(2);
    });

    it("does not post when the passkey prompt is cancelled", async () => {
      const deps = stubDeps(suspendRoutes({ status: 200, body: { billing: "unchanged" } }));
      deps.credentials.get.mockRejectedValueOnce(new DOMException("no", "NotAllowedError"));
      const item = await startSuspend(deps);
      fireEvent.change(within(item).getByLabelText(TICKET_LABEL), { target: { value: TICKET } });
      fireEvent.click(within(item).getByRole("button", { name: "Suspend…" }));
      const dialog = await screen.findByRole("dialog", { name: SUSPEND_DIALOG_TITLE });
      fireEvent.click(within(dialog).getByRole("button", { name: SUSPEND_DIALOG_CONFIRM_LABEL }));
      expect((await screen.findByRole("alert")).textContent).toBe(PASSKEY_FAILED_MESSAGE);
      expect(callsTo(deps, SUSPEND)).toHaveLength(0);
    });
  });

  describe("unsuspend", () => {
    it("shows Unsuspend only for a suspended community, with its own confirmation and result", async () => {
      const deps = stubDeps(
        routes(ok(detail([mary, john])), adminMe, {
          [`POST ${UNSUSPEND}`]: { status: 200, body: { billing: "unchanged" } },
        }),
      );
      await openPage(deps);
      expect(within(card("St Mary")).queryByRole("button", { name: /^Unsuspend/ })).toBeNull();
      expect(
        within(card("st-john")).queryByRole("button", { name: /^Suspend st-john/ }),
      ).toBeNull();
      const item = card("st-john");
      fireEvent.click(within(item).getByRole("button", { name: "Unsuspend st-john" }));
      expect(within(item).queryByLabelText(SUSPEND_REASON_LABEL)).toBeNull();
      fireEvent.change(within(item).getByLabelText(TICKET_LABEL), { target: { value: TICKET } });
      fireEvent.click(within(item).getByRole("button", { name: "Unsuspend…" }));
      const dialog = await screen.findByRole("dialog", { name: UNSUSPEND_DIALOG_TITLE });
      fireEvent.click(within(dialog).getByRole("button", { name: UNSUSPEND_DIALOG_CONFIRM_LABEL }));
      await screen.findByText("Unsuspended.");
      expect(callsTo(deps, UNSUSPEND)[0]!.body).toMatchObject({
        communityId: JOHN_ID,
        ticketReference: TICKET,
      });
    });

    it("says collection resumed when the answer says resumed", async () => {
      const deps = stubDeps(
        routes(ok(detail([{ ...john }], { expected: "paused", actual: "paused" })), adminMe, {
          [`POST ${UNSUSPEND}`]: { status: 200, body: { billing: "resumed" } },
        }),
      );
      await openPage(deps);
      const item = card("st-john");
      fireEvent.click(within(item).getByRole("button", { name: "Unsuspend st-john" }));
      fireEvent.change(within(item).getByLabelText(TICKET_LABEL), { target: { value: TICKET } });
      fireEvent.click(within(item).getByRole("button", { name: "Unsuspend…" }));
      const dialog = await screen.findByRole("dialog", { name: UNSUSPEND_DIALOG_TITLE });
      expect(dialog.textContent).toContain("finalise or delete them in the Stripe Dashboard");
      fireEvent.click(within(dialog).getByRole("button", { name: UNSUSPEND_DIALOG_CONFIRM_LABEL }));
      await screen.findByText(UNSUSPENDED_RESUMED_MESSAGE);
    });
  });

  describe("billing collection", () => {
    it("shows expected and actual, with no warning when they agree", async () => {
      const deps = stubDeps(routes(ok(detail([mary], { expected: "active", actual: "active" }))));
      await openPage(deps);
      expect(screen.getByRole("heading", { level: 2, name: "Stripe collection" })).not.toBeNull();
      expect(screen.queryByText(BILLING_MISMATCH_MESSAGE)).toBeNull();
      expect(screen.queryByRole("button", { name: RECONCILE_BUTTON_LABEL })).toBeNull();
    });

    it("shows nothing about Stripe when the organisation has no live subscription", async () => {
      const deps = stubDeps(routes(ok(detail([mary], null))));
      await openPage(deps);
      expect(screen.queryByRole("heading", { level: 2, name: "Stripe collection" })).toBeNull();
    });

    it("on a mismatch shows the notice and Reconcile billing, which takes a ticket and a passkey", async () => {
      const deps = stubDeps(
        routes(
          [
            ok(detail([john], { expected: "paused", actual: "active" })),
            ok(detail([john], { expected: "paused", actual: "paused" })),
          ],
          adminMe,
          { [`POST ${RECONCILE}`]: { status: 200, body: { billing: "paused" } } },
        ),
      );
      await openPage(deps);
      expect(screen.getByText(BILLING_MISMATCH_MESSAGE)).not.toBeNull();

      const section = screen
        .getByRole("heading", { level: 2, name: "Stripe collection" })
        .closest("section") as HTMLElement;
      fireEvent.click(within(section).getByRole("button", { name: RECONCILE_BUTTON_LABEL }));
      await within(section).findByText(TICKET_INVALID_MESSAGE);
      expect(callsTo(deps, RECONCILE)).toHaveLength(0);

      fireEvent.change(within(section).getByLabelText(TICKET_LABEL), { target: { value: TICKET } });
      fireEvent.click(within(section).getByRole("button", { name: RECONCILE_BUTTON_LABEL }));
      const dialog = await screen.findByRole("dialog");
      fireEvent.click(within(dialog).getByRole("button", { name: RECONCILE_DIALOG_CONFIRM_LABEL }));
      await screen.findByText(RECONCILE_PAUSED_MESSAGE);
      expect(callsTo(deps, RECONCILE)[0]!.body).toMatchObject({
        organisationId: ORG_ID,
        ticketReference: TICKET,
      });
      expect(deps.credentials.get).toHaveBeenCalledTimes(1);
      await waitFor(() => expect(screen.queryByText(BILLING_MISMATCH_MESSAGE)).toBeNull());
    });

    it("shows that billing does not match the number of communities, and Reconcile billing fixes it", async () => {
      const agreeing = { expected: "active", actual: "active" } as const;
      const deps = stubDeps(
        routes(
          [
            ok(detail([mary], { ...agreeing, quantityMismatch: { communities: 2, billed: 1 } })),
            ok(detail([mary], agreeing)),
          ],
          adminMe,
          { [`POST ${RECONCILE}`]: { status: 200, body: { billing: "updated" } } },
        ),
      );
      await openPage(deps);
      const section = screen
        .getByRole("heading", { level: 2, name: "Stripe collection" })
        .closest("section") as HTMLElement;
      expect(within(section).getByText(BILLING_QUANTITY_MISMATCH_MESSAGE)).not.toBeNull();
      // Only the number differs, so nothing is said about the communities' state.
      expect(screen.queryByText(BILLING_MISMATCH_MESSAGE)).toBeNull();
      const value = (term: string) =>
        within(section).getByText(term).closest("dt")?.nextElementSibling?.textContent;
      expect(value("Communities")).toBe("2");
      expect(value("Communities billed")).toBe("1");

      fireEvent.change(within(section).getByLabelText(TICKET_LABEL), { target: { value: TICKET } });
      fireEvent.click(within(section).getByRole("button", { name: RECONCILE_BUTTON_LABEL }));
      const dialog = await screen.findByRole("dialog");
      fireEvent.click(within(dialog).getByRole("button", { name: RECONCILE_DIALOG_CONFIRM_LABEL }));
      await screen.findByText(RECONCILE_UPDATED_MESSAGE);
      await waitFor(() => expect(screen.queryByText(BILLING_QUANTITY_MISMATCH_MESSAGE)).toBeNull());
    });

    it("says both when collection changed and the number billed did too", async () => {
      for (const [billing, message] of [
        ["paused", RECONCILE_PAUSED_MESSAGE],
        ["resumed", RECONCILE_RESUMED_MESSAGE],
      ] as const) {
        const deps = stubDeps(
          routes(
            ok(
              detail([mary], {
                expected: billing === "paused" ? "paused" : "active",
                actual: billing === "paused" ? "active" : "paused",
                quantityMismatch: { communities: 2, billed: 1 },
              }),
            ),
            adminMe,
            { [`POST ${RECONCILE}`]: { status: 200, body: { billing } } },
          ),
        );
        const view = await openPage(deps);
        const section = screen
          .getByRole("heading", { level: 2, name: "Stripe collection" })
          .closest("section") as HTMLElement;
        fireEvent.change(within(section).getByLabelText(TICKET_LABEL), {
          target: { value: TICKET },
        });
        fireEvent.click(within(section).getByRole("button", { name: RECONCILE_BUTTON_LABEL }));
        const dialog = await screen.findByRole("dialog");
        fireEvent.click(
          within(dialog).getByRole("button", { name: RECONCILE_DIALOG_CONFIRM_LABEL }),
        );
        const note = await screen.findByText(RECONCILE_ALSO_UPDATED_NOTE);
        expect(note.closest("[role=status]")?.textContent).toContain(message);
        view.unmount();
      }
    });

    it("reports resumed, and a failed reconcile as an error", async () => {
      for (const [billing, text, role] of [
        ["resumed", RECONCILE_RESUMED_MESSAGE, "status"],
        ["failed", "could not be updated", "alert"],
      ] as const) {
        const deps = stubDeps(
          routes(ok(detail([mary], { expected: "active", actual: "paused" })), adminMe, {
            [`POST ${RECONCILE}`]: { status: 200, body: { billing } },
          }),
        );
        const view = await openPage(deps);
        const section = screen
          .getByRole("heading", { level: 2, name: "Stripe collection" })
          .closest("section") as HTMLElement;
        fireEvent.change(within(section).getByLabelText(TICKET_LABEL), {
          target: { value: TICKET },
        });
        fireEvent.click(within(section).getByRole("button", { name: RECONCILE_BUTTON_LABEL }));
        const dialog = await screen.findByRole("dialog");
        fireEvent.click(
          within(dialog).getByRole("button", { name: RECONCILE_DIALOG_CONFIRM_LABEL }),
        );
        const message = await screen.findByText(new RegExp(text));
        expect(message.closest(`[role=${role}]`)).not.toBeNull();
        view.unmount();
      }
    });
  });

  it("passes axe on the page, with the suspend form and its dialog open, and with a message", async () => {
    const axeOptions = { rules: { "color-contrast": { enabled: false } } };
    const deps = stubDeps(
      routes(ok(detail([mary, john], { expected: "paused", actual: "active" })), adminMe, {
        [`POST ${SUSPEND}`]: { status: 200, body: { billing: "unchanged" } },
      }),
    );
    const { container } = await openPage(deps);
    await waitFor(() =>
      expect(within(card("St Mary")).getByRole("option", { name: "School" })).not.toBeNull(),
    );
    let results = await axe.run(container, axeOptions);
    expect(results.violations).toEqual([]);

    const item = card("St Mary");
    fireEvent.click(within(item).getByRole("button", { name: "Suspend St Mary" }));
    fireEvent.click(within(item).getByRole("button", { name: "Suspend…" }));
    await within(item).findByText(TICKET_INVALID_MESSAGE);
    results = await axe.run(container, axeOptions);
    expect(results.violations).toEqual([]);

    fireEvent.change(within(item).getByLabelText(TICKET_LABEL), { target: { value: TICKET } });
    fireEvent.click(within(item).getByRole("button", { name: "Suspend…" }));
    await screen.findByRole("dialog", { name: SUSPEND_DIALOG_TITLE });
    results = await axe.run(document.body, axeOptions);
    expect(results.violations).toEqual([]);

    fireEvent.click(screen.getByRole("button", { name: SUSPEND_DIALOG_CONFIRM_LABEL }));
    await screen.findByText(SUSPENDED_DONE_MESSAGE);
    results = await axe.run(container, axeOptions);
    expect(results.violations).toEqual([]);
  }, 30_000);
});
