import "./test-support/prosemirror-dom";

import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import fs from "node:fs";
import path from "node:path";
import type { ReactElement } from "react";
import { createMemoryRouter, RouterProvider } from "react-router";

import { AllContactsPage } from "./all-contacts";
import { BillingStatusContext } from "./billing-status";
import { BroadcastsPage } from "./broadcasts";
import { BulletinsPage } from "./bulletins";
import { CertificationsPage } from "./certifications";
import { CommunityProvider } from "./community";
import { EnquiriesPage } from "./enquiries";
import { EventsPage } from "./events";
import { FamilyRecordsPage } from "./family-records";
import { FormBuilder } from "./form-builder";
import { FormOrigins } from "./form-origins";
import { FormsPage } from "./forms";
import { GroupPage, GroupsPage } from "./groups";
import { NoticesPage } from "./notices";
import { defaultAccess, PeopleAccessContext, type PeopleAccess } from "./people-access";
import { ServiceTimesPage } from "./service-times";
import { clearCommunitySuspended } from "./suspended-communities";
import * as broadcasts from "./test-support/broadcasts-harness";
import * as bulletins from "./test-support/bulletins-harness";
import * as certifications from "./test-support/certifications-harness";
import { communitiesLoaded, installCommunitiesList } from "./test-support/communities-list";
import * as enquiries from "./test-support/enquiries-harness";
import * as events from "./test-support/events-harness";
import * as forms from "./test-support/forms-harness";
import * as membership from "./test-support/membership-harness";
import * as notices from "./test-support/notices-harness";
import * as records from "./test-support/records-harness";
import * as shop from "./test-support/shop-harness";
import * as volunteers from "./test-support/volunteers-harness";

// One rule for every button that changes something (writes-off.ts): a suspended community and a
// read-only subscription are offered none of them, and a refused write says why.

type EditorInstance = Parameters<
  NonNullable<import("@community-hub/ui/rich-text-editor").RichTextEditorProps["onEditorReady"]>
>[0];

const captured = vi.hoisted(() => ({ editor: null as EditorInstance | null }));

vi.mock("@community-hub/ui/rich-text-editor", async (importOriginal) => {
  const React = await import("react");
  const actual = await importOriginal<typeof import("@community-hub/ui/rich-text-editor")>();
  const Wrapped = React.forwardRef<
    import("@community-hub/ui/rich-text-editor").RichTextEditorHandle,
    import("@community-hub/ui/rich-text-editor").RichTextEditorProps
  >((props, ref) =>
    React.createElement(actual.RichTextEditor, {
      ...props,
      ref,
      onEditorReady: (editor) => {
        captured.editor = editor;
        props.onEditorReady?.(editor);
      },
    }),
  );
  return { ...actual, RichTextEditor: Wrapped };
});

const SLUG = "parish-test";
const SUSPENDED_WORDS = "This community is suspended, so nothing was changed.";
const READ_ONLY_WORDS = "Your subscription is read-only, so nothing was changed.";
const { json } = events;

type Mode = "normal" | "suspended" | "read-only";
type Handlers = Record<string, events.Handler>;

interface Control {
  readonly role: string;
  readonly name: string | RegExp;
}

interface Menu {
  readonly trigger: string;
  readonly writes: readonly string[];
  readonly kept: readonly string[];
}

interface Row {
  readonly screen: string;
  /** The source files whose writes this row answers for. */
  readonly files: readonly string[];
  /** Screens built before the shared rule show their buttons turned off instead. */
  readonly off?: "turned off";
  readonly show: (mode: Mode) => Promise<void>;
  readonly writes: readonly Control[];
  readonly kept?: readonly Control[];
  readonly menu?: Menu;
}

const button = (name: string | RegExp): Control => ({ role: "button", name });

async function settle(): Promise<void> {
  await act(async () => {});
  await act(async () => {});
}

const suspendedIn = (access: PeopleAccess, mode: Mode): PeopleAccess => ({
  ...access,
  suspended: mode === "suspended",
});

const refresh = vi.fn(async () => {});

function mount(
  element: ReactElement,
  access: PeopleAccess,
  mode: Mode,
  state: unknown = null,
  at = "/",
  pattern = at,
): void {
  sessionStorage.setItem("community-hub.access-token", "test-token");
  sessionStorage.setItem("community-hub.community", SLUG);
  const router = createMemoryRouter(
    [
      { path: pattern, element },
      { path: "*", element: <div>Elsewhere</div> },
    ],
    { initialEntries: [{ pathname: at, state }] },
  );
  installCommunitiesList([SLUG]);
  render(
    <PeopleAccessContext.Provider value={{ access: suspendedIn(access, mode), loaded: true }}>
      <CommunityProvider>
        <BillingStatusContext.Provider
          value={{
            status: {
              state: mode === "read-only" ? "read_only" : "ok",
              trial_end: null,
              grace_until: null,
              canView: true,
              canManage: true,
            },
            readiness: "ready",
            refresh,
            returnMessage: null,
          }}
        >
          <RouterProvider router={router} />
        </BillingStatusContext.Provider>
      </CommunityProvider>
    </PeopleAccessContext.Provider>,
  );
}

// Data -------------------------------------------------------------------------------------------

const bulletin = () => bulletins.makeRow({ title: "Sunday sheet" });
const notice = () =>
  notices.makeNotice({ title: "Fete Update", approvalStatus: "pending", status: "pending" });
const event = () => events.makeEvent({ title: "Parish Fete" });
const draftEvent = () => events.makeEvent({ title: "Parish Fete", status: "draft" });
const message = () => broadcasts.makeRow({ subject: "Fete news" });
const form = () => forms.makeForm({ title: "Contact Us", submissionCount: 0 });
const enquiry = () => enquiries.makeRow({ reference: "20261215-A00001" });

function bulletinApi(row: bulletins.TestRow, more: Handlers = {}) {
  return events.installApi({
    [bulletins.LIST]: () => json(200, bulletins.listBody([row])),
    [bulletins.GET]: () => json(200, bulletins.detailOf(row, { fileId: row.id })),
    ...more,
  });
}

type Notice = ReturnType<typeof notice>;

function noticeApi(row: Notice, more: Handlers = {}) {
  return events.installApi({
    [notices.LIST]: () => json(200, notices.listBody([row])),
    [notices.VIEW]: () => json(200, notices.detailOf(row)),
    "/v1/engagement/notices/get": () => json(200, notices.detailOf(row)),
    ...more,
  });
}

type Event = ReturnType<typeof event>;

function eventApi(row: Event, more: Handlers = {}) {
  return events.installApi({
    [events.LIST]: () => json(200, events.listBody([row])),
    [events.VIEW]: () => json(200, events.detailOf(row)),
    [events.GET]: () => json(200, events.detailOf(row)),
    [events.RSVPS_LIST]: () =>
      json(
        200,
        events.reportBody(events.detailOf(row), [events.makeRsvp({ name: "Sam Example" })]),
      ),
    [events.PEOPLE_LIST]: () => json(200, { items: [] }),
    ...more,
  });
}

type Message = ReturnType<typeof message>;

function broadcastApi(row: Message, more: Handlers = {}) {
  return events.installApi({
    [broadcasts.LIST]: () => json(200, broadcasts.listBody([row])),
    [broadcasts.READ]: () => json(200, broadcasts.detailOf(row)),
    [broadcasts.COUNT]: () => json(200, { recipients: 3, unsubscribed: 0 }),
    ...more,
  });
}

function formsApi(more: Handlers = {}) {
  const row = form();
  const detail = forms.makeDetail({ title: "Contact Us" });
  const api = events.installApi({
    [forms.LIST]: () => json(200, forms.listBody([row])),
    [forms.GET]: () => json(200, detail),
    [forms.CANDIDATES]: () => json(200, { candidates: [] }),
    [forms.ORIGINS_GET]: () => json(200, { origins: ["https://www.example.org"] }),
    ...more,
  });
  return { api, row, detail };
}

function enquiryApi(row: ReturnType<typeof enquiry>, more: Handlers = {}) {
  return events.installApi({
    [enquiries.LIST]: () => json(200, enquiries.listBody([row])),
    [enquiries.SUMMARY]: () => json(200, enquiries.summaryBody()),
    [enquiries.GET]: () => json(200, enquiries.detailOf(row)),
    [enquiries.FORMS_LIST]: () => json(200, forms.listBody([])),
    ...more,
  });
}

const ready = async (role: string, name: string | RegExp) => {
  await screen.findAllByRole(role, { name });
  await settle();
};

const press = (name: string | RegExp) => {
  fireEvent.click(screen.getByRole("button", { name }));
};

async function openMenu(trigger: string): Promise<void> {
  fireEvent.click(await screen.findByRole("button", { name: trigger }));
  await screen.findByRole("menu");
}

async function choose(trigger: string, item: string): Promise<void> {
  await openMenu(trigger);
  fireEvent.click(screen.getByRole("menuitem", { name: item }));
}

// People and families. Every name here is made up.
const PERSON = "00000000-0000-4000-8000-000000000010";
const CHILD = "00000000-0000-4000-8000-000000000020";
const HOUSEHOLD = "00000000-0000-4000-8000-0000000000a1";
const GROUP = "00000000-0000-4000-8000-0000000000b1";
const DATE = "2026-12-01T00:00:00.000Z";

const peopleAdmin: PeopleAccess = {
  ...defaultAccess,
  permissions: {
    ...defaultAccess.permissions,
    "people.view": true,
    "people.manage": true,
    "people.restricted.read": true,
    "people.delete": true,
    "groups.manage": true,
    "groups.export": true,
  },
  entitlements: {
    ...defaultAccess.entitlements,
    "people.directory": true,
    "people.households": true,
    "groups.basic": true,
  },
  roles: { ...defaultAccess.roles, orgAdmin: true, communityAdmin: true },
};

const contact = {
  id: PERSON,
  givenName: "Sam",
  familyName: "Example",
  version: 1,
  email: "sam@example.org",
  phone: null,
  age: 40,
  createdAt: DATE,
  status: "active",
  source: "manual",
};

function contactsApi(more: Handlers = {}) {
  return events.installApi({
    "/v1/people/list": () => json(200, { items: [contact], nextCursor: null }),
    "/v1/people/summary": () => json(200, { total: 1, active: 1, inactive: 0, addedSince: 0 }),
    "/v1/people/read": () => json(200, { ...contact, personId: PERSON, isMinor: false }),
    "/v1/people/activity": () => json(200, { items: [] }),
    "/v1/people/groups": () => json(200, { groups: [{ id: GROUP, name: "Choir" }] }),
    "/v1/groups/list": () => json(200, { items: [{ id: GROUP, name: "Choir" }], total: 1 }),
    "/v1/access/members/app-status": () =>
      json(200, { app: { userId: PERSON, state: "signed_in", passkey: true } }),
    ...more,
  });
}

async function showContacts(mode: Mode, more: Handlers = {}): Promise<void> {
  contactsApi(more);
  mount(<AllContactsPage />, peopleAdmin, mode);
  await ready("button", "View Sam Example");
}

async function showContact(mode: Mode, more: Handlers = {}): Promise<void> {
  await showContacts(mode, more);
  press("View Sam Example");
  await ready("link", "Choir");
  await ready("button", "Block from the app");
}

const familyRow = {
  householdId: HOUSEHOLD,
  version: 1,
  status: "active",
  label: "Example",
  adultCount: 1,
};

const familyDetail = {
  ...familyRow,
  adults: [{ personId: PERSON, givenName: "Sam", familyName: "Example", version: 1 }],
  minors: { childCount: 1, children: [{ personId: CHILD, label: "Child 1", version: 1 }] },
  guardians: [
    {
      linkId: "00000000-0000-4000-8000-000000000030",
      guardianId: PERSON,
      childId: CHILD,
      rights: { consent: true, pickup: false, view: true, manage: false },
    },
  ],
};

const lifeEvent = {
  eventId: "00000000-0000-4000-8000-000000000040",
  version: 1,
  subject: "family",
  title: "House blessing",
  type: "other",
  date: "2026-12-01",
  place: null,
  notes: null,
  photoCount: 0,
  firstPhotoUrl: null,
};

function familyApi(more: Handlers = {}) {
  return events.installApi({
    "/v1/households/list": () => json(200, { items: [familyRow], nextCursor: null }),
    "/v1/households/read": () => json(200, familyDetail),
    "/v1/households/emergency-contacts/read": () =>
      json(200, {
        householdId: HOUSEHOLD,
        version: 1,
        contacts: [{ name: "Jo Sample", relationship: null, phone: "0400 000 000" }],
      }),
    "/v1/people/life-events/list": () => json(200, { items: [lifeEvent] }),
    "/v1/people/list": () => json(200, { items: [], nextCursor: null }),
    ...more,
  });
}

async function showFamilies(mode: Mode, more: Handlers = {}): Promise<void> {
  familyApi(more);
  mount(<FamilyRecordsPage />, peopleAdmin, mode);
  await ready("button", "View Example");
}

async function showFamily(mode: Mode, more: Handlers = {}): Promise<void> {
  await showFamilies(mode, more);
  press("View Example");
  await ready("button", "View name for Child 1");
}

async function showLifeEvents(mode: Mode, more: Handlers = {}): Promise<void> {
  await showFamily(mode, more);
  fireEvent.click(screen.getByRole("tab", { name: "Life Events" }));
  await ready("table", "Life events");
}

const certificate = () => certifications.makeRow({ referenceNo: "REQ-000001" });

async function showCertifications(mode: Mode, more: Handlers = {}): Promise<void> {
  const row = certificate();
  events.installApi({
    [certifications.LIST]: () => json(200, certifications.listBody([row])),
    [certifications.READ]: () => json(200, { row }),
    ...more,
  });
  mount(<CertificationsPage />, certifications.manager, mode);
  await ready("button", "Actions for REQ-000001");
}

const group = {
  id: GROUP,
  name: "Choir",
  description: null,
  kind: "group",
  status: "active",
  category: null,
  colour: "blue",
  meetingDay: null,
  meetingTime: null,
  location: null,
  createdAt: DATE,
  updatedAt: DATE,
  memberCount: 1,
  leaders: [],
};

function groupsApi(more: Handlers = {}) {
  return events.installApi({
    "/v1/groups/list": () =>
      json(200, {
        items: [group],
        page: 1,
        pageSize: 25,
        total: 1,
        counts: { totalGroups: 1, activeGroups: 1, archivedGroups: 0, totalMembers: 1 },
        categories: [],
      }),
    "/v1/groups/read": () => json(200, { group }),
    "/v1/groups/members/list": () =>
      json(200, {
        members: [
          {
            kind: "adult",
            personId: PERSON,
            givenName: "Sam",
            familyName: "Example",
            email: null,
            phone: null,
            role: "member",
            addedAt: DATE,
          },
        ],
      }),
    "/v1/people/list": () => json(200, { items: [], nextCursor: null }),
    ...more,
  });
}

async function showGroups(mode: Mode, more: Handlers = {}): Promise<void> {
  groupsApi(more);
  mount(<GroupsPage />, peopleAdmin, mode);
  await ready("table", "Groups");
}

async function showGroup(mode: Mode, more: Handlers = {}): Promise<void> {
  groupsApi(more);
  mount(<GroupPage />, peopleAdmin, mode, null, `/groups/${GROUP}`, "/groups/:id");
  await ready("button", "Export CSV");
}

// The table --------------------------------------------------------------------------------------

const ROWS: readonly Row[] = [
  {
    screen: "Bulletins",
    files: ["bulletins.tsx"],
    async show(mode) {
      bulletinApi(bulletin());
      mount(<BulletinsPage />, bulletins.manageAccess, mode);
      await ready("table", "Bulletins");
    },
    writes: [
      button("Create bulletin"),
      button("Edit Sunday sheet"),
      button("Duplicate Sunday sheet"),
      button("Delete Sunday sheet"),
      { role: "switch", name: "Published Sunday sheet" },
      { role: "checkbox", name: "Select Sunday sheet" },
      { role: "checkbox", name: "Select all shown bulletins" },
    ],
    kept: [button("View Sunday sheet"), button("Export CSV"), button("Download Sunday sheet")],
  },
  {
    screen: "a new bulletin",
    files: ["bulletin-form.tsx"],
    async show(mode) {
      bulletinApi(bulletin());
      mount(<BulletinsPage />, bulletins.manageAccess, mode, { create: true });
      await screen.findByLabelText("Title");
      await settle();
    },
    writes: [button("Save")],
    kept: [button("Cancel")],
  },
  {
    screen: "Notice Board",
    files: ["notices.tsx"],
    async show(mode) {
      noticeApi(notice());
      mount(<NoticesPage />, notices.both, mode);
      await ready("button", "Actions for Fete Update");
    },
    writes: [
      button("Create notice"),
      { role: "checkbox", name: "Select Fete Update" },
      { role: "checkbox", name: "Select all notices on this page" },
    ],
    kept: [button("Export CSV"), button("Search")],
    menu: {
      trigger: "Actions for Fete Update",
      writes: ["Edit", "Duplicate", "Approve", "Reject", "Pin", "Delete"],
      kept: ["View"],
    },
  },
  {
    screen: "a notice",
    files: ["notice-view.tsx"],
    async show(mode) {
      const row = notice();
      noticeApi(row);
      mount(<NoticesPage />, notices.both, mode, { open: row.id });
      await ready("button", "Back to notices");
    },
    writes: [
      button("Edit"),
      button("Duplicate"),
      button("Pin"),
      button("Delete"),
      button("Approve notice"),
      button("Reject notice"),
    ],
    kept: [button("Back to notices")],
  },
  {
    screen: "a new notice",
    files: ["notice-form.tsx"],
    async show(mode) {
      noticeApi(notice());
      mount(<NoticesPage />, notices.both, mode, { create: true });
      await screen.findByLabelText("Title");
      await settle();
    },
    writes: [button("Create notice")],
    kept: [button("Cancel")],
  },
  {
    screen: "Events",
    files: ["events.tsx"],
    async show(mode) {
      eventApi(event());
      mount(<EventsPage />, events.manager, mode);
      await ready("button", "Actions for Parish Fete");
    },
    writes: [button("Create event")],
    kept: [button("Export CSV"), button("RSVP report for Parish Fete")],
    menu: {
      trigger: "Actions for Parish Fete",
      writes: ["Edit", "Duplicate", "Move to drafts", "Delete"],
      kept: ["View"],
    },
  },
  {
    screen: "an event",
    files: ["event-view.tsx"],
    async show(mode) {
      const row = event();
      eventApi(row);
      mount(<EventsPage />, events.manager, mode, { open: row.id });
      await ready("button", "RSVP report");
    },
    writes: [button("Edit"), button("Duplicate"), button("Move to drafts"), button("Delete")],
    kept: [button("Back to Events"), button("RSVP report")],
  },
  {
    screen: "an event's RSVPs",
    files: ["event-rsvps.tsx", "event-rsvp-add.tsx"],
    async show(mode) {
      eventApi(event());
      mount(<EventsPage />, rsvpSender, mode);
      fireEvent.click(await screen.findByRole("button", { name: "RSVP report for Parish Fete" }));
      await screen.findByRole("table");
      await settle();
    },
    writes: [
      button("Add RSVP"),
      button("Actions for Sam Example"),
      { role: "link", name: "Send message" },
    ],
    kept: [button("Export report")],
  },
  {
    screen: "a new event",
    files: ["event-form.tsx"],
    async show(mode) {
      eventApi(event());
      mount(<EventsPage />, events.manager, mode, { create: true });
      await screen.findByLabelText("Event title");
      await settle();
    },
    writes: [button("Save draft")],
    kept: [button("Next"), button("Previous")],
  },
  {
    screen: "Mass Times",
    files: ["service-times.tsx"],
    async show(mode) {
      events.installApi({
        "/v1/engagement/service-times/get": () => json(200, { html: "<p>Sunday</p>", version: 1 }),
      });
      mount(<ServiceTimesPage />, serviceTimesAccess, mode);
      await screen.findByText("Sunday");
      await settle();
    },
    writes: [button("Save")],
  },
  {
    screen: "Broadcast Messages",
    files: ["broadcasts.tsx"],
    async show(mode) {
      broadcastApi(message());
      mount(<BroadcastsPage />, broadcasts.accessFor(), mode);
      await ready("button", "Actions for Fete news");
    },
    writes: [button("Write a message")],
    menu: { trigger: "Actions for Fete news", writes: ["Delete"], kept: ["View"] },
  },
  {
    screen: "a sent message",
    files: ["broadcasts.tsx"],
    async show(mode) {
      broadcastApi(message());
      mount(<BroadcastsPage />, broadcasts.accessFor(), mode);
      await choose("Actions for Fete news", "View");
      await ready("button", "Back to messages");
    },
    writes: [button("Delete")],
    kept: [button("Back to messages")],
  },
  {
    screen: "a new message",
    files: ["broadcasts-compose.tsx"],
    async show(mode) {
      broadcastApi(message());
      mount(<BroadcastsPage />, broadcasts.accessFor(), mode, { audience: "members" });
      await screen.findByText(/3 people will get this/);
      await settle();
    },
    writes: [button("Send message")],
    kept: [button("Cancel")],
  },
  {
    screen: "Forms",
    files: ["forms.tsx"],
    async show(mode) {
      formsApi();
      mount(<FormsPage onCreate={() => {}} onEdit={() => {}} />, forms.manager, mode);
      await ready("button", "Actions for Contact Us");
      await ready("button", "Back to forms").catch(() => {});
    },
    writes: [button("Create form"), { role: "switch", name: "Active: Contact Us" }],
    menu: {
      trigger: "Actions for Contact Us",
      writes: ["Edit", "Install ready-made forms", "Duplicate", "Archive", "Delete"],
      kept: ["Copy form key"],
    },
  },
  {
    screen: "Forms with none yet",
    files: ["forms.tsx"],
    async show(mode) {
      formsApi({ [forms.LIST]: () => json(200, forms.listBody([])) });
      mount(<FormsPage />, forms.manager, mode);
      await screen.findByText("No forms yet");
      await settle();
    },
    writes: [button("Install ready-made forms")],
  },
  {
    screen: "the form builder",
    files: ["form-builder.tsx"],
    async show(mode) {
      const { detail } = formsApi();
      mount(<FormBuilder editingId={detail.id} onLeave={() => {}} />, forms.manager, mode);
      await screen.findByDisplayValue("Contact Us");
      await settle();
    },
    writes: [button("Save draft"), button("Publish")],
  },
  {
    screen: "website addresses",
    files: ["form-origins.tsx"],
    async show(mode) {
      formsApi();
      mount(<FormOrigins />, forms.manager, mode);
      await screen.findByText("https://www.example.org");
      await settle();
    },
    writes: [
      button("Add address"),
      button("Remove https://www.example.org"),
      { role: "textbox", name: "Website address" },
    ],
  },
  {
    screen: "Enquiries",
    files: ["enquiries.tsx"],
    async show(mode) {
      enquiryApi(enquiry());
      mount(<EnquiriesPage />, enquiries.reader, mode);
      await ready("button", /^Actions for /);
    },
    writes: [],
    menu: { trigger: "Actions for 20261215-A00001", writes: ["Delete"], kept: ["View", "Print"] },
  },
  {
    screen: "an enquiry",
    files: ["enquiry-view.tsx"],
    async show(mode) {
      enquiryApi(enquiry());
      mount(<EnquiriesPage />, enquiries.reader, mode);
      fireEvent.click(await screen.findByRole("button", { name: "20261215-A00001" }));
      await ready("button", "Print");
    },
    writes: [button("Delete")],
    kept: [button("Print"), button("Back to enquiries")],
  },
  // Built before the shared rule, and already following it through useRecordWrites.
  {
    screen: "Records",
    files: ["records.tsx", "record-page.tsx", "record-form.tsx", "record-documents.tsx"],
    off: "turned off",
    async show(mode) {
      const record = records.makeRecord({ title: "Fire certificate" });
      records.installApi({ [records.LIST]: () => json(200, records.listBody([record])) });
      records.renderRecords(
        suspendedIn(records.accessFor(), mode),
        mode === "read-only" ? "read_only" : "ok",
      );
      await ready("button", "Actions for Fire certificate");
    },
    writes: [button("Add record")],
    menu: { trigger: "Actions for Fire certificate", writes: ["Edit", "Delete"], kept: ["View"] },
  },
  {
    screen: "Volunteers",
    files: [
      "volunteers.tsx",
      "volunteer-page.tsx",
      "volunteer-form.tsx",
      "volunteer-check-form.tsx",
      "volunteer-documents.tsx",
    ],
    off: "turned off",
    async show(mode) {
      const row = volunteers.makeRow({ name: "Alpha One" });
      volunteers.installApi({ [volunteers.LIST]: () => json(200, volunteers.listBody([row])) });
      volunteers.renderVolunteers(
        suspendedIn(volunteers.accessFor(), mode),
        mode === "read-only" ? "read_only" : "ok",
      );
      await ready("button", "Actions for Alpha One");
    },
    writes: [button("Add volunteer")],
    menu: { trigger: "Actions for Alpha One", writes: ["Edit", "Delete"], kept: ["View"] },
  },
  {
    screen: "Membership",
    files: [
      "membership-add.tsx",
      "membership-attention.tsx",
      "membership-contact.tsx",
      "membership-dialogs.tsx",
      "membership-emails.tsx",
      "membership-gst.tsx",
      "membership-page.tsx",
      "membership-payments.tsx",
      "membership-plan-form.tsx",
      "membership-plans.tsx",
      "membership-templates.tsx",
    ],
    off: "turned off",
    async show(mode) {
      const row = membership.makeRow({ name: "Alpha One", number: "M-0001" });
      membership.installApi({
        [membership.LIST]: () => json(200, membership.listBody([row])),
        [membership.PLANS]: () => json(200, { plans: [membership.makePlan()], settings: {} }),
      });
      membership.renderMembership(
        suspendedIn(membership.accessFor(), mode),
        mode === "read-only" ? "read_only" : "ok",
      );
      await ready("button", "Actions for Alpha One, M-0001");
    },
    writes: [button("Add member")],
    menu: { trigger: "Actions for Alpha One, M-0001", writes: ["Delete"], kept: ["View"] },
  },
  {
    screen: "the shop",
    files: [
      "shop-products.tsx",
      "shop-product-form.tsx",
      "shop-categories.tsx",
      "shop-settings.tsx",
    ],
    off: "turned off",
    async show(mode) {
      shop.installApi({
        [shop.LIST]: () =>
          json(200, shop.listBody([shop.makeProduct({ name: "Rosary", sku: null })])),
      });
      shop.renderShop(
        suspendedIn(shop.accessFor(), mode),
        mode === "read-only" ? "read_only" : "ok",
      );
      await ready("table", "Products");
    },
    writes: [button("Add product"), button("Edit Rosary"), button("Delete Rosary")],
  },
  {
    screen: "a shop order",
    files: ["shop-order-dialogs.tsx", "shop-order.tsx", "shop-orders-list.tsx"],
    off: "turned off",
    async show(mode) {
      const order = shop.makeOrder({
        status: "completed",
        actions: shop.allowed({ accept: true, delete: true }),
      });
      shop.installApi({ [shop.ORDER]: () => json(200, { order }) });
      shop.renderOrders(
        `/shop/orders/${order.id}`,
        suspendedIn(shop.accessFor(), mode),
        mode === "read-only" ? "read_only" : "ok",
      );
      await ready("button", "Refund");
    },
    writes: [
      button("Mark as new"),
      button("Mark as ready to collect"),
      button("Refund"),
      button("Delete order"),
    ],
  },
  {
    screen: "All Contacts",
    files: ["all-contacts.tsx"],
    show: (mode) => showContacts(mode),
    writes: [
      button("Add contact"),
      button("Delete Sam Example"),
      { role: "switch", name: "Active status for Sam Example" },
    ],
    kept: [button("View Sam Example")],
  },
  {
    screen: "a contact's page",
    files: ["all-contacts.tsx", "parish-hub-app-line.tsx"],
    show: (mode) => showContact(mode),
    writes: [
      button("Edit contact"),
      button("Remove from Choir"),
      { role: "combobox", name: "Add to group" },
      button("Reset app passkey"),
    ],
    // Blocking is let through by both gates.
    kept: [button("Block from the app"), button("Back to list")],
  },
  {
    screen: "Family Records",
    files: ["family-records.tsx", "family-status.tsx"],
    show: (mode) => showFamilies(mode),
    writes: [button("Create household"), { role: "switch", name: "Active status for Example" }],
    kept: [button("View Example")],
  },
  {
    screen: "a family",
    files: [
      "family-records.tsx",
      "family-status.tsx",
      "child-dialogs.tsx",
      "emergency-contacts-panel.tsx",
    ],
    show: (mode) => showFamily(mode),
    writes: [
      button("Rename household"),
      button("Delete family"),
      button("Add adult"),
      button("Move adult Sam Example"),
      button("Add minor"),
      button("Edit child Child 1"),
      button("Move child Child 1"),
      button("Delete child Child 1"),
      button("Link guardian"),
      button(/^Unlink /),
    ],
    kept: [button("View name for Child 1"), button("Back to list")],
  },
  {
    screen: "a family's emergency contacts",
    files: ["emergency-contacts-panel.tsx"],
    async show(mode) {
      await showFamily(mode);
      press("Show emergency contacts");
      await ready("button", "Hide emergency contacts");
    },
    writes: [button("Edit emergency contacts")],
    kept: [button("Hide emergency contacts")],
  },
  {
    screen: "a family's life events",
    files: ["life-events.tsx"],
    show: (mode) => showLifeEvents(mode),
    writes: [
      button("Add life event"),
      button("Edit House blessing for Family"),
      button("Delete House blessing for Family"),
    ],
    kept: [{ role: "combobox", name: "Show life events" }],
  },
  {
    screen: "Certifications",
    files: ["certifications.tsx"],
    show: (mode) => showCertifications(mode),
    writes: [],
    menu: {
      trigger: "Actions for REQ-000001",
      writes: ["Delete Request"],
      kept: ["Manage request"],
    },
  },
  {
    screen: "Groups",
    files: ["groups.tsx"],
    show: (mode) => showGroups(mode),
    writes: [button("Create group"), button("Actions for Choir")],
    kept: [{ role: "link", name: "Choir" }],
  },
  {
    screen: "a group",
    files: ["groups.tsx"],
    show: (mode) => showGroup(mode),
    writes: [
      button("Edit group"),
      button("Archive group"),
      button("Add members"),
      button("Remove Sam Example"),
    ],
    kept: [button("Export CSV")],
  },
];

const rsvpSender: PeopleAccess = {
  ...events.manager,
  permissions: { ...events.manager.permissions, "broadcasts.send": true },
  entitlements: { ...events.manager.entitlements, "communications.email": true },
};

const serviceTimesAccess: PeopleAccess = {
  ...events.manager,
  permissions: { ...events.manager.permissions, "service_times.manage": true },
};

// Screens that write and do not follow the rule yet: the plan's task 6 empties this list.
const STILL_TO_DO: readonly string[] = [
  "community-info-panel.tsx",
  "general-settings.tsx",
  "giving/campaigns.tsx",
  "giving/donations.tsx",
  "giving/giving-settings.tsx",
  "invitations.tsx",
  "mobile-home-latest.tsx",
  "mobile-home-navigation.tsx",
  "mobile-home-picture.tsx",
  "mobile-home-posts.tsx",
  "mobile-home-screens.tsx",
  "module-toggles.tsx",
  "users-roles.tsx",
];

// Writes that the rule does not cover, and why.
const EXCEPTIONS: Readonly<Record<string, string>> = {
  "accept-invitation.tsx": "accepting an invitation; it has its own read-only message",
  "billing-banner.tsx": "billing itself",
  "community.tsx": "signing out",
  "file-upload.ts": "the upload's two requests; the screen that uses it follows the rule",
  "fresh-check.tsx": "the second step",
  "help-support.tsx": "Help & Support has its own rule",
  "private-uploads.tsx": "the upload of a form's pictures; the form that uses it follows the rule",
  "profile-settings.tsx": "a person's own profile",
  "second-factor.tsx": "the second step",
  "security.tsx": "a person's own security",
  "shell-layout.tsx": "ending a support session",
  "sign-in.tsx": "signing in",
  "support-banner.tsx": "ending a support session",
  "support-handoff.ts": "claiming a support session's code",
  "support-session.ts": "the list of paths an admin session may call; it offers no button",
  "support-request.tsx": "Help & Support has its own rule",
};

// A call that changes something: an imported request whose name starts with one of these, or a
// request path typed in the screen whose last part is not a way of reading.
const WRITE_NAME =
  /^(accept|add|approve|archive|attach|cancel|change|claim|close|complete|create|delete|disable|duplicate|enable|end|import|install|invite|issue|merge|move|pin|publish|refund|reject|remove|renew|reply|request|resend|reset|resolve|restore|revoke|save|send|set|submit|unarchive|unpin|unpublish|update|upload)[A-Z]/;
const READ_PATH =
  /\/(list|get|read|view|open|export|summary|activity|status|options|plans|family|app-status|contact-status|audience-count|communities\/list|capabilities)$/;
// The files that only make requests for the screens, and are not checked for writes of their own.
const API_FILE = /(^|\/)(api|[a-z-]+-api)(\.tsx?)?$/;
// Where a screen's requests are imported from: the files above, and the helpers that also call the
// service. The helpers are checked like any other file.
const CLIENT =
  /(^|\/)(api|[a-z-]+-api|file-upload|sign-out|billing-status|people-access|support-session|announcement-confirm|announcement-pickers|family-line|newsletter-status)(\.tsx?)?$/;

function writingFiles(): string[] {
  const root = path.resolve(process.cwd(), "src");
  const sources = (fs.readdirSync(root, { recursive: true }) as string[])
    .map((file) => file.split(path.sep).join("/"))
    .filter((file) => /\.tsx?$/.test(file))
    .filter((file) => !/\.test\.|^test-support\//.test(file));
  return sources
    .filter((file) => !API_FILE.test(file))
    .filter((file) => {
      const text = fs.readFileSync(path.join(root, file), "utf8");
      const imported = [...text.matchAll(/import\s+\{([^}]*)\}\s+from\s+"(\.[^"]*)"/g)]
        .filter((match) => CLIENT.test(match[2]!))
        .flatMap((match) => match[1]!.split(",").map((name) => name.trim()));
      const paths = [...text.matchAll(/["`](\/v1\/[^"`]*)["`]/g)].map((match) => match[1]!);
      return (
        imported.some((name) => WRITE_NAME.test(name)) ||
        paths.some((written) => !READ_PATH.test(written))
      );
    })
    .sort();
}

const clean = () => {
  cleanup();
  clearCommunitySuspended(SLUG);
  sessionStorage.clear();
  captured.editor = null;
  refresh.mockClear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
};

beforeEach(() => {
  sessionStorage.clear();
});
afterEach(clean);

function found(control: Control): HTMLElement[] {
  return screen.queryAllByRole(control.role, { name: control.name });
}

const turnedOff = (element: HTMLElement): boolean =>
  element.hasAttribute("disabled") || element.getAttribute("aria-disabled") === "true";

/** True when nobody can use this control: absent, or, on the earlier screens, turned off. */
function expectOff(elements: readonly HTMLElement[], row: Row, name: string): void {
  if (row.off === "turned off") {
    expect(elements.filter((element) => !turnedOff(element)).length, name).toBe(0);
    return;
  }
  expect(elements.length, name).toBe(0);
}

describe.each(ROWS)("write buttons: $screen", (row) => {
  it("offers them all when the community may write", async () => {
    await row.show("normal");
    for (const control of row.writes) {
      expect(found(control).length, String(control.name)).toBeGreaterThan(0);
      expect(turnedOff(found(control)[0]!), String(control.name)).toBe(false);
    }
    for (const control of row.kept ?? []) {
      expect(found(control).length, String(control.name)).toBeGreaterThan(0);
    }
    if (row.menu !== undefined) {
      await openMenu(row.menu.trigger);
      for (const name of [...row.menu.writes, ...row.menu.kept]) {
        expect(screen.getByRole("menuitem", { name }), name).toBeTruthy();
      }
    }
  });

  it.each<Mode>(["suspended", "read-only"])("offers none of them when %s", async (mode) => {
    await row.show(mode);
    for (const control of row.writes) {
      expectOff(found(control), row, String(control.name));
    }
    for (const control of row.kept ?? []) {
      expect(found(control).length, String(control.name)).toBeGreaterThan(0);
    }
    if (row.menu !== undefined) {
      await openMenu(row.menu.trigger);
      for (const name of row.menu.writes) {
        expectOff(screen.queryAllByRole("menuitem", { name }), row, name);
      }
      for (const name of row.menu.kept) {
        expect(screen.getByRole("menuitem", { name }), name).toBeTruthy();
      }
    }
  });
});

describe("every screen that writes", () => {
  const listed = new Set([
    ...ROWS.flatMap((row) => row.files),
    ...STILL_TO_DO,
    ...Object.keys(EXCEPTIONS),
  ]);

  it("is in the table, named as an exception, or still to do", () => {
    const writing = writingFiles();
    expect(writing.length).toBeGreaterThan(40);
    expect(writing.filter((file) => !listed.has(file))).toEqual([]);
  });

  it("is listed only while it writes", () => {
    const writing = new Set(writingFiles());
    expect([...STILL_TO_DO, ...Object.keys(EXCEPTIONS)].filter((f) => !writing.has(f))).toEqual([]);
  });
});

// A form that is open when writing stops -----------------------------------------------------------

interface Refusal {
  readonly form: string;
  /** Opens the form, types, and sends; the write is answered with `status`. */
  readonly send: (answer: events.Handler) => Promise<void>;
  /** What was typed, still there. */
  readonly kept: () => void;
}

const typeInto = (label: string, value: string) => {
  fireEvent.change(screen.getByLabelText(label), { target: { value } });
};

const valueOf = (label: string) => (screen.getByLabelText(label) as HTMLInputElement).value;

const REFUSALS: readonly Refusal[] = [
  {
    form: "a bulletin",
    async send(answer) {
      bulletinApi(bulletin(), { [bulletins.SAVE]: answer });
      mount(<BulletinsPage />, bulletins.manageAccess, "normal");
      fireEvent.click(await screen.findByRole("button", { name: "Edit Sunday sheet" }));
      await screen.findByDisplayValue("Sunday sheet");
      typeInto("Title", "Typed title");
      press("Save");
    },
    kept: () => expect(valueOf("Title")).toBe("Typed title"),
  },
  {
    form: "a notice",
    async send(answer) {
      noticeApi(notice(), { "/v1/engagement/notices/update": answer });
      mount(<NoticesPage />, notices.both, "normal");
      await choose("Actions for Fete Update", "Edit");
      await screen.findByDisplayValue("Fete Update");
      typeInto("Title", "Typed title");
      press("Save changes");
    },
    kept: () => expect(valueOf("Title")).toBe("Typed title"),
  },
  {
    form: "the reason for rejecting a notice, from the list",
    async send(answer) {
      noticeApi(notice(), { [notices.REJECT]: answer });
      mount(<NoticesPage />, notices.both, "normal");
      await choose("Actions for Fete Update", "Reject");
      const dialog = await screen.findByRole("dialog");
      typeInto("Reason (shown to staff)", "Typed reason");
      fireEvent.click(within(dialog).getByRole("button", { name: /Reject/ }));
    },
    kept: () => expect(valueOf("Reason (shown to staff)")).toBe("Typed reason"),
  },
  {
    form: "the reason for rejecting a notice, from the notice",
    async send(answer) {
      const row = notice();
      noticeApi(row, { [notices.REJECT]: answer });
      mount(<NoticesPage />, notices.both, "normal", { open: row.id });
      fireEvent.click(await screen.findByRole("button", { name: "Reject notice" }));
      const dialog = await screen.findByRole("dialog");
      typeInto("Reason (shown to staff)", "Typed reason");
      fireEvent.click(within(dialog).getByRole("button", { name: "Reject notice" }));
    },
    kept: () => expect(valueOf("Reason (shown to staff)")).toBe("Typed reason"),
  },
  {
    form: "an event",
    async send(answer) {
      eventApi(draftEvent(), { [events.UPDATE]: answer });
      mount(<EventsPage />, events.manager, "normal");
      await choose("Actions for Parish Fete", "Edit");
      await screen.findByDisplayValue("Parish Fete");
      typeInto("Event title", "Typed title");
      press("Save draft");
    },
    kept: () => expect(valueOf("Event title")).toBe("Typed title"),
  },
  {
    form: "an RSVP",
    async send(answer) {
      eventApi(event(), {
        [events.PEOPLE_LIST]: () =>
          json(200, {
            items: [
              {
                id: "00000000-0000-4000-b000-000000000001",
                isMinor: false,
                givenName: "Jo",
                familyName: "Sample",
                email: null,
              },
            ],
          }),
        [events.RSVPS_ADD]: answer,
      });
      mount(<EventsPage />, events.manager, "normal");
      fireEvent.click(await screen.findByRole("button", { name: "RSVP report for Parish Fete" }));
      fireEvent.click(await screen.findByRole("button", { name: "Add RSVP" }));
      const dialog = await screen.findByRole("dialog");
      fireEvent.click(await within(dialog).findByRole("checkbox", { name: /Jo Sample/ }));
      fireEvent.click(within(dialog).getByRole("button", { name: "Add RSVP" }));
    },
    kept: () =>
      expect(
        (screen.getByRole("checkbox", { name: /Jo Sample/ }) as HTMLInputElement).checked,
      ).toBe(true),
  },
  {
    form: "Mass Times",
    async send(answer) {
      events.installApi({
        "/v1/engagement/service-times/get": () => json(200, { html: "<p>Sunday</p>", version: 1 }),
        "/v1/engagement/service-times/save": answer,
      });
      mount(<ServiceTimesPage />, serviceTimesAccess, "normal");
      await screen.findByText("Sunday");
      await settle();
      await act(async () => {
        captured.editor!.commands.setContent("<p>Typed times</p>", { emitUpdate: true });
      });
      press("Save");
    },
    kept: () => expect(screen.getByText("Typed times")).toBeTruthy(),
  },
  {
    form: "a broadcast message",
    async send(answer) {
      broadcastApi(message(), { [broadcasts.CREATE]: answer });
      mount(<BroadcastsPage />, broadcasts.accessFor(), "normal", { audience: "members" });
      await screen.findByText(/3 people will get this/);
      typeInto("Subject", "Typed subject");
      typeInto("Message", "Typed message");
      press("Send message");
      const dialog = await screen.findByRole("dialog");
      fireEvent.click(within(dialog).getByRole("button", { name: "Send" }));
    },
    kept: () => {
      expect(valueOf("Subject")).toBe("Typed subject");
      expect(valueOf("Message")).toBe("Typed message");
    },
  },
  {
    form: "the form builder",
    async send(answer) {
      const { detail } = formsApi({ [forms.SAVE_DRAFT]: answer });
      mount(<FormBuilder editingId={detail.id} onLeave={() => {}} />, forms.manager, "normal");
      await screen.findByDisplayValue("Contact Us");
      typeInto("Form title", "Typed name");
      press("Save draft");
    },
    kept: () => expect(screen.getByDisplayValue("Typed name")).toBeTruthy(),
  },
  {
    form: "a website address",
    async send(answer) {
      formsApi({ [forms.ORIGINS_SAVE]: answer });
      mount(<FormOrigins />, forms.manager, "normal");
      await screen.findByText("https://www.example.org");
      typeInto("Website address", "https://typed.example.org");
      press("Add address");
    },
    kept: () => expect(valueOf("Website address")).toBe("https://typed.example.org"),
  },
  // Deleting and the like: nothing is typed, but the sentence is the same.
  {
    form: "deleting a bulletin",
    async send(answer) {
      bulletinApi(bulletin(), { [bulletins.DELETE]: answer });
      mount(<BulletinsPage />, bulletins.manageAccess, "normal");
      fireEvent.click(await screen.findByRole("button", { name: "Delete Sunday sheet" }));
      const dialog = await screen.findByRole("dialog");
      fireEvent.click(within(dialog).getByRole("button", { name: "Delete" }));
    },
    kept: () => expect(screen.queryByRole("dialog")).toBeNull(),
  },
  {
    form: "deleting a notice",
    async send(answer) {
      noticeApi(notice(), { [notices.DELETE]: answer });
      mount(<NoticesPage />, notices.both, "normal");
      await choose("Actions for Fete Update", "Delete");
      const dialog = await screen.findByRole("dialog");
      fireEvent.click(within(dialog).getByRole("button", { name: "Delete" }));
    },
    kept: () => expect(screen.queryByRole("dialog")).toBeNull(),
  },
  {
    form: "deleting an event",
    async send(answer) {
      eventApi(event(), { [events.DELETE]: answer });
      mount(<EventsPage />, events.manager, "normal");
      await choose("Actions for Parish Fete", "Delete");
      const dialog = await screen.findByRole("dialog");
      fireEvent.click(within(dialog).getByRole("button", { name: "Delete" }));
    },
    kept: () => expect(screen.queryByRole("dialog")).toBeNull(),
  },
  {
    form: "deleting a form",
    async send(answer) {
      formsApi({ [forms.DELETE]: answer });
      mount(<FormsPage />, forms.manager, "normal");
      await choose("Actions for Contact Us", "Delete");
      const dialog = await screen.findByRole("dialog");
      fireEvent.click(within(dialog).getByRole("button", { name: "Delete" }));
    },
    kept: () => expect(screen.queryByRole("dialog")).toBeNull(),
  },
  {
    form: "deleting an enquiry",
    async send(answer) {
      enquiryApi(enquiry(), { [enquiries.DELETE]: answer });
      mount(<EnquiriesPage />, enquiries.reader, "normal");
      await choose("Actions for 20261215-A00001", "Delete");
      const dialog = await screen.findByRole("dialog");
      fireEvent.click(within(dialog).getByRole("button", { name: "Delete" }));
    },
    kept: () => expect(screen.queryByRole("dialog")).toBeNull(),
  },
  {
    form: "deleting a message",
    async send(answer) {
      broadcastApi(message(), { [broadcasts.DELETE]: answer });
      mount(<BroadcastsPage />, broadcasts.accessFor(), "normal");
      await choose("Actions for Fete news", "Delete");
      const dialog = await screen.findByRole("dialog");
      fireEvent.click(within(dialog).getByRole("button", { name: "Delete" }));
    },
    kept: () => expect(screen.queryByRole("dialog")).toBeNull(),
  },
  // People and families.
  {
    form: "a new contact",
    async send(answer) {
      await showContacts("normal", { "/v1/people/create": answer });
      press("Add contact");
      typeInto("Given name", "Typed");
      typeInto("Family name", "Person");
      press("Save contact");
    },
    kept: () => expect(valueOf("Given name")).toBe("Typed"),
  },
  {
    form: "a contact",
    async send(answer) {
      await showContact("normal", { "/v1/people/update": answer });
      press("Edit contact");
      typeInto("Given name", "Typed");
      press("Save changes");
    },
    kept: () => expect(valueOf("Given name")).toBe("Typed"),
  },
  {
    form: "a contact's status",
    async send(answer) {
      await showContacts("normal", { "/v1/people/status": answer });
      fireEvent.click(screen.getByRole("switch", { name: "Active status for Sam Example" }));
    },
    kept: () => expect(screen.getByRole("button", { name: "View Sam Example" })).toBeTruthy(),
  },
  {
    form: "deleting a contact",
    async send(answer) {
      await showContacts("normal", { "/v1/people/delete": answer });
      press("Delete Sam Example");
      const dialog = await screen.findByRole("dialog");
      fireEvent.click(within(dialog).getByRole("button", { name: "Delete contact" }));
    },
    kept: () => expect(screen.queryByRole("dialog")).toBeNull(),
  },
  {
    form: "adding a contact to a group",
    async send(answer) {
      await showContact("normal", {
        "/v1/groups/list": () => json(200, { items: [{ id: CHILD, name: "Youth" }], total: 1 }),
        "/v1/groups/members/add": answer,
      });
      const combobox = await screen.findByRole("combobox", { name: "Add to group" });
      await settle();
      combobox.focus();
      fireEvent.input(combobox, { target: { value: "Y" }, inputType: "insertText" });
      fireEvent.click(await screen.findByRole("option", { name: "Youth" }));
      press("Add");
    },
    kept: () => expect(screen.getByRole("button", { name: "Back to list" })).toBeTruthy(),
  },
  {
    form: "taking a contact out of a group",
    async send(answer) {
      await showContact("normal", { "/v1/groups/members/remove": answer });
      press("Remove from Choir");
      const dialog = await screen.findByRole("dialog");
      fireEvent.click(within(dialog).getByRole("button", { name: "Remove from group" }));
    },
    kept: () => expect(screen.queryByRole("dialog")).toBeNull(),
  },
  {
    form: "unblocking a contact from the app",
    async send(answer) {
      await showContacts("normal", {
        "/v1/access/members/app-status": () =>
          json(200, { app: { userId: PERSON, state: "blocked" } }),
        "/v1/access/members/reactivate": answer,
      });
      press("View Sam Example");
      await ready("button", "Unblock");
      press("Unblock");
      const dialog = await screen.findByRole("dialog");
      fireEvent.click(within(dialog).getByRole("button", { name: "Unblock" }));
    },
    kept: () => expect(screen.queryByRole("dialog")).toBeNull(),
  },
  {
    form: "a new family",
    async send(answer) {
      await showFamilies("normal", { "/v1/households/create": answer });
      press("Create household");
      typeInto("Household name (optional)", "Typed name");
      press("Save household");
    },
    kept: () => expect(valueOf("Household name (optional)")).toBe("Typed name"),
  },
  {
    form: "a family's name",
    async send(answer) {
      await showFamily("normal", { "/v1/households/rename": answer });
      press("Rename household");
      typeInto("Household name", "Typed name");
      press("Save changes");
    },
    kept: () => expect(valueOf("Household name")).toBe("Typed name"),
  },
  {
    form: "a family's status",
    async send(answer) {
      await showFamilies("normal", { "/v1/households/status": answer });
      fireEvent.click(screen.getByRole("switch", { name: "Active status for Example" }));
    },
    kept: () => expect(screen.getByRole("button", { name: "View Example" })).toBeTruthy(),
  },
  {
    form: "deleting a family",
    async send(answer) {
      await showFamily("normal", { "/v1/households/delete": answer });
      press("Delete family");
      const dialog = await screen.findByRole("dialog");
      fireEvent.click(within(dialog).getByRole("button", { name: /Delete/ }));
    },
    kept: () => expect(screen.queryByRole("dialog")).toBeNull(),
  },
  {
    form: "a new adult",
    async send(answer) {
      await showFamily("normal", { "/v1/households/members/add-adult": answer });
      press("Add adult");
      press("Create new adult");
      typeInto("Given name", "Typed");
      typeInto("Family name", "Person");
      typeInto("Date of birth", "1980-01-01");
      press("Save adult");
    },
    kept: () => expect(valueOf("Given name")).toBe("Typed"),
  },
  {
    form: "taking away a guardian link",
    async send(answer) {
      await showFamily("normal", { "/v1/households/guardians/unlink": answer });
      press(/^Unlink /);
      press("Confirm unlink");
    },
    kept: () => expect(screen.getByRole("button", { name: "Back to list" })).toBeTruthy(),
  },
  {
    form: "a child",
    async send(answer) {
      await showFamily("normal", { "/v1/households/members/minor/update": answer });
      press("Edit child Child 1");
      const dialog = await screen.findByRole("dialog");
      fireEvent.change(within(dialog).getByLabelText("Given name"), {
        target: { value: "Typed" },
      });
      fireEvent.click(within(dialog).getByRole("button", { name: "Save child" }));
    },
    kept: () => expect(valueOf("Given name")).toBe("Typed"),
  },
  {
    form: "deleting a child",
    async send(answer) {
      await showFamily("normal", { "/v1/households/members/minor/delete": answer });
      press("Delete child Child 1");
      const dialog = await screen.findByRole("dialog");
      fireEvent.click(within(dialog).getByRole("button", { name: /Delete/ }));
    },
    kept: () => expect(screen.queryByRole("dialog")).toBeNull(),
  },
  {
    form: "emergency contacts",
    async send(answer) {
      await showFamily("normal", { "/v1/households/emergency-contacts/save": answer });
      press("Show emergency contacts");
      await ready("button", "Edit emergency contacts");
      press("Edit emergency contacts");
      fireEvent.change(screen.getByDisplayValue("Jo Sample"), { target: { value: "Typed name" } });
      press("Save emergency contacts");
    },
    kept: () => expect(screen.getByDisplayValue("Typed name")).toBeTruthy(),
  },
  {
    form: "a life event",
    async send(answer) {
      await showLifeEvents("normal", { "/v1/people/life-events/update": answer });
      press("Edit House blessing for Family");
      typeInto("Title", "Typed title");
      press("Save changes");
    },
    kept: () => expect(valueOf("Title")).toBe("Typed title"),
  },
  {
    form: "deleting a life event",
    async send(answer) {
      await showLifeEvents("normal", { "/v1/people/life-events/delete": answer });
      press("Delete House blessing for Family");
      const dialog = await screen.findByRole("dialog");
      fireEvent.click(within(dialog).getByRole("button", { name: /Delete/ }));
    },
    kept: () => expect(screen.queryByRole("dialog")).toBeNull(),
  },
  {
    form: "a certificate request's status",
    async send(answer) {
      await showCertifications("normal", { [certifications.STATUS]: answer });
      await choose("Actions for REQ-000001", "Manage request");
      await screen.findByLabelText("Est. Days");
      typeInto("Est. Days", "9");
      press("Update Status");
    },
    kept: () => expect(valueOf("Est. Days")).toBe("9"),
  },
  {
    form: "deleting a certificate request",
    async send(answer) {
      await showCertifications("normal", { [certifications.DELETE]: answer });
      await choose("Actions for REQ-000001", "Delete Request");
      const dialog = await screen.findByRole("dialog");
      fireEvent.click(within(dialog).getByRole("button", { name: /Delete/ }));
    },
    kept: () => expect(screen.queryByRole("dialog")).toBeNull(),
  },
  {
    form: "a new group",
    async send(answer) {
      await showGroups("normal", { "/v1/groups/create": answer });
      press("Create group");
      const dialog = await screen.findByRole("dialog");
      typeInto("Name", "Typed name");
      fireEvent.click(within(dialog).getByRole("button", { name: "Create group" }));
    },
    kept: () => expect(valueOf("Name")).toBe("Typed name"),
  },
  {
    form: "archiving a group",
    async send(answer) {
      await showGroup("normal", { "/v1/groups/archive": answer });
      press("Archive group");
      const dialog = await screen.findByRole("dialog");
      fireEvent.click(within(dialog).getByRole("button", { name: "Archive group" }));
    },
    kept: () => expect(screen.queryByRole("dialog")).toBeNull(),
  },
  {
    form: "a new contact added from a group",
    async send(answer) {
      await showGroup("normal", { "/v1/people/create": answer });
      press("Add members");
      const dialog = await screen.findByRole("dialog");
      fireEvent.click(within(dialog).getByRole("button", { name: "Add New Contact" }));
      typeInto("Given name", "Typed");
      typeInto("Family name", "Person");
      press("Save contact");
    },
    kept: () => expect(valueOf("Given name")).toBe("Typed"),
  },
];

describe.each(REFUSALS)("a refused write: $form", (refusal) => {
  it.each([
    [423, "community_suspended", SUSPENDED_WORDS],
    [402, "subscription_read_only", READ_ONLY_WORDS],
  ])("says why after a %i and keeps what was typed", async (status, error, words) => {
    await refusal.send(() => json(status, { error }));
    expect(await screen.findByText(words)).toBeTruthy();
    await waitFor(() => expect(screen.queryByText(/Try again/i)).toBeNull());
    refusal.kept();
    if (status === 402) {
      expect(refresh).toHaveBeenCalled();
    }
  });
});

describe("an upload that is refused", () => {
  it.each([
    [423, SUSPENDED_WORDS],
    [402, READ_ONLY_WORDS],
  ])("says why after a %i", async (status, words) => {
    bulletinApi(bulletin(), { [bulletins.FILES_UPLOADS]: () => json(status, {}) });
    mount(<BulletinsPage />, bulletins.manageAccess, "normal", { create: true });
    const file = new File(["x"], "sheet.pdf", { type: "application/pdf" });
    fireEvent.change(await screen.findByLabelText("PDF file"), { target: { files: [file] } });
    expect(await screen.findByText(words)).toBeTruthy();
    await communitiesLoaded();
  });
});
