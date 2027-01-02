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
import { CommunityInfoPanel } from "./community-info-panel";
import { EnquiriesPage } from "./enquiries";
import { EventsPage } from "./events";
import { FamilyRecordsPage } from "./family-records";
import { POSTS, savedHome } from "./fixtures/mobile-home";
import { FormBuilder } from "./form-builder";
import { FormOrigins } from "./form-origins";
import { FormsPage } from "./forms";
import { GeneralSettingsPage } from "./general-settings";
import { CampaignsPage } from "./giving/campaigns";
import { AddGift } from "./giving/add-gift";
import { DonationsPage } from "./giving/donations";
import { GivingSettingsPage } from "./giving/giving-settings";
import { StatementView } from "./giving/statement";
import { Statements } from "./giving/statements";
import { GroupPage, GroupsPage } from "./groups";
import { MobileHomePage } from "./mobile-home";
import { ModuleTogglesPage } from "./module-toggles";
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
import * as giving from "./test-support/giving-harness";
import * as membership from "./test-support/membership-harness";
import * as notices from "./test-support/notices-harness";
import * as records from "./test-support/records-harness";
import * as shop from "./test-support/shop-harness";
import * as volunteers from "./test-support/volunteers-harness";
import { UsersRolesPage } from "./users-roles";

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
    "people.pastoral_notes": true,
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

const pastoralNote = {
  noteId: "00000000-0000-4000-8000-0000000000c1",
  version: 1,
  body: "A visit.",
  writer: { kind: "member", name: "Sam Example" },
  createdAt: DATE,
  editedAt: null,
  mine: true,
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
    "/v1/pastoral-notes/list": () =>
      json(200, { notes: [pastoralNote], nextCursor: null, timeZone: "Australia/Sydney" }),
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

// Settings, the mobile app, Giving and Users & Roles. Every name here is made up.
const OTHER = "00000000-0000-4000-8000-000000000030";
const CALLER = "00000000-0000-4000-8000-000000000031";
const GIFT = "00000000-0000-4000-8000-000000000040";

const settingsAdmin: PeopleAccess = {
  ...defaultAccess,
  userId: CALLER,
  permissions: { ...defaultAccess.permissions, "settings.manage": true },
  roles: { ...defaultAccess.roles, orgOwner: true, orgAdmin: true },
};

function modulesApi(more: Handlers = {}) {
  return events.installApi({
    "/v1/entitlements/list": () =>
      json(200, { keys: [{ key: "people.directory", enabled: true }], canManage: true }),
    ...more,
  });
}

async function showModules(mode: Mode): Promise<void> {
  modulesApi();
  mount(<ModuleTogglesPage />, settingsAdmin, mode);
  await screen.findByText("Contacts and members");
  await settle();
}

const profile = {
  siteTitle: "St Example",
  siteDescription: null,
  denomination: null,
  missionStatement: null,
  description: null,
  physicalAddress: null,
  mailingAddress: null,
  phone: null,
  emergencyPhone: null,
  fax: null,
  generalEmail: null,
  website: null,
  timeZone: "Australia/Perth",
  logoFileId: GIFT,
  logoUrl: null,
  version: 3,
  updatedAt: DATE,
};

function infoApi(more: Handlers = {}) {
  return events.installApi({
    "/v1/community-info/get": () => json(200, { profile, opsName: "Example Parish" }),
    ...more,
  });
}

async function showInfo(mode: Mode): Promise<void> {
  infoApi();
  mount(<CommunityInfoPanel />, settingsAdmin, mode);
  await screen.findByText("St Example");
  await settle();
}

const mobileHome = () => {
  const home = savedHome();
  return {
    ...home,
    logoFileId: GIFT,
    tiles: [
      ...home.tiles,
      {
        key: "custom_youth",
        title: "Youth",
        subtitle: "",
        icon: "Star",
        kind: "cards",
        enabled: true,
        link: null,
        items: [],
        rows: [],
        formId: null,
      },
    ],
  };
};

function mobileApi(more: Handlers = {}) {
  return events.installApi({
    "/v1/mobile-home/get": () => json(200, mobileHome()),
    "/v1/mobile-home/posts/list": () => json(200, { posts: POSTS }),
    ...more,
  });
}

async function openMobile(mode: Mode, tab: "Screens" | "Navigation" | null): Promise<void> {
  mount(<MobileHomePage />, settingsAdmin, mode);
  await screen.findByRole("tab", { name: "Screens" });
  await screen.findByText("Parish picnic");
  if (tab !== null) {
    fireEvent.click(screen.getByRole("tab", { name: tab }));
  }
  await settle();
}

async function showMobile(mode: Mode, tab: "Screens" | "Navigation" | null): Promise<void> {
  mobileApi();
  await openMobile(mode, tab);
}

const campaign = {
  id: GIFT,
  title: "Roof appeal",
  slug: "roof-appeal",
  status: "active",
  goalCents: null,
  raisedCents: 0,
  donors: 0,
  donations: 0,
  startDate: null,
  endDate: null,
  createdAt: DATE,
  updatedAt: DATE,
  isActive: true,
  description: "Fix the roof",
  presetAmountsCents: [2500],
  allowRecurring: true,
  showGoal: false,
  showRaised: false,
  splits: [],
  splitTotals: [],
};

function campaignApi(more: Handlers = {}) {
  return events.installApi({
    "/v1/giving/campaigns/list": () =>
      json(200, { campaigns: [campaign], page: 1, pageSize: 25, total: 1 }),
    "/v1/giving/campaigns/get": () => json(200, campaign),
    ...more,
  });
}

async function openCampaign(mode: Mode): Promise<void> {
  mount(<CampaignsPage />, giving.everything, mode);
  fireEvent.click(await screen.findByRole("button", { name: "Roof appeal" }));
  await screen.findByText("Fix the roof");
  await settle();
}

const recurringGift = {
  id: "rec1",
  interval: "month" as const,
  amountCents: 1000,
  status: "active" as const,
  nextPaymentAt: null,
  cancelledAt: null,
  payments: [],
};

function donationsApi(more: Handlers = {}) {
  const row = giving.donationRow({ id: GIFT });
  return events.installApi({
    "/v1/giving/donations/list": () =>
      json(200, { donations: [row], page: 1, pageSize: 25, total: 1 }),
    "/v1/giving/donations/get": () =>
      json(200, giving.donationDetail({ id: GIFT, recurring: recurringGift })),
    ...more,
  });
}

async function openDonations(mode: Mode): Promise<void> {
  mount(<DonationsPage />, giving.everything, mode);
  await screen.findByRole("button", { name: "Ada Example" });
  await settle();
}

async function openDonation(mode: Mode): Promise<void> {
  await openDonations(mode);
  press("Ada Example");
  await screen.findByText("gv_synth_1");
  await settle();
}

const givingSettings = (over: Record<string, unknown> = {}) => ({
  accountStatus: "in_progress",
  requirementsDue: 1,
  stripeEmailsOff: false,
  paymentsReady: false,
  legalName: "Example Parish Inc",
  abn: null,
  isDgr: false,
  receiptPrefix: "R",
  useDefaultWording: true,
  wording: null,
  defaultWording: "Thank you for your gift.",
  abnMissing: true,
  ...over,
});

function givingSettingsApi(more: Handlers = {}, over: Record<string, unknown> = {}) {
  return events.installApi({
    "/v1/giving/settings/get": () => json(200, givingSettings(over)),
    "/v1/giving/settings/refresh-status": () => json(500, {}),
    ...more,
  });
}

const giftStaff: PeopleAccess = {
  ...giving.everything,
  permissions: { ...giving.everything.permissions, "people.view": true },
  entitlements: { ...giving.everything.entitlements, "people.directory": true },
};

/** A year with someone to email, one to print and two to settle; `run` while a run goes. */
async function openStatements(mode: Mode, run: unknown = null): Promise<void> {
  const donor = (n: number, name: string, state: string) => ({
    key: `00000000-0000-4000-9000-00000000000${String(n)}`,
    personId: `00000000-0000-4000-9000-00000000000${String(n)}`,
    donationId: null,
    name,
    gifts: 1,
    totalCents: 5000,
    state,
    sentOn: null,
  });
  events.installApi({
    "/v1/giving/statements/list": () =>
      json(200, {
        financialYear: 2027,
        years: [2027],
        legalNameMissing: false,
        counts: {
          states: {
            to_email: 1,
            to_print: 1,
            waiting: 0,
            sent: 0,
            changed: 0,
            not_sent: 1,
            unsure: 1,
          },
          nobodyGifts: 0,
          deletedContacts: 0,
          mixedAddresses: 0,
          changedToEmail: 0,
        },
        donors: [donor(1, "Ada Example", "not_sent"), donor(2, "Bede Example", "unsure")],
        nextCursor: null,
        run,
      }),
  });
  mount(
    <Statements slug={SLUG} initialYear={undefined} onOpenNobody={() => {}} onBack={() => {}} />,
    giving.everything,
    mode,
  );
  await screen.findByRole("button", { name: "Ada Example" });
  await settle();
}

const statement = {
  financialYear: 2027,
  years: [2027],
  madeOn: "2027-01-01",
  donorName: "Ada Example",
  email: "ada@example.test",
  legalName: "Example Parish Inc",
  abn: null,
  lines: [
    {
      receivedOn: "2026-08-01",
      campaignTitle: "Roof appeal",
      method: "cash",
      receiptNumber: "R12",
      amountCents: 5000,
      refundedCents: 0,
      donorName: "Ada Example",
    },
  ],
  totalCents: 5000,
  subject: "Your giving statement",
  text: "Giving statement 2026-27",
};

async function openGivingSettings(mode: Mode): Promise<void> {
  mount(<GivingSettingsPage />, giving.everything, mode);
  await screen.findByRole("region", { name: "Receipt preview" });
  await settle();
}

const usersAdmin = settingsAdmin;

const directory = {
  grants: [
    {
      grantId: "00000000-0000-4000-8000-000000000050",
      scope: "organisation",
      userId: OTHER,
      roleKey: "org_admin",
      customRoleId: null,
      customRoleKey: null,
    },
  ],
  customRoles: [
    {
      customRoleId: "00000000-0000-4000-8000-000000000060",
      key: "rosters",
      name: "Rosters",
      description: "Rosters work",
      permissions: ["access.users.view"],
    },
  ],
  catalogue: ["access.users.view"],
  builtIn: [],
  userLinks: [],
  permissions: [
    "access.users.view",
    "access.roles.view",
    "access.users.manage",
    "access.roles.manage",
  ],
};

function usersApi(more: Handlers = {}) {
  return events.installApi({
    "/v1/access/grants/list": () => json(200, directory),
    "/v1/access/users/list": () =>
      json(200, {
        phoneVisible: false,
        users: [
          {
            userId: OTHER,
            personId: null,
            name: { given: "Morgan", family: "Finch" },
            email: "morgan@example.org",
            phone: null,
            minor: false,
            status: "deactivated",
            awaitingSetupCode: true,
            lastSignedInAt: null,
            appOnly: false,
          },
        ],
      }),
    "/v1/access/invitations/list": () =>
      json(200, {
        invitations: [
          {
            id: "00000000-0000-4000-8000-000000000070",
            email: "waiting@example.org",
            roleKey: "org_admin",
            customRoleId: null,
            linksContact: false,
            expiresAt: DATE,
            canResend: true,
          },
        ],
      }),
    ...more,
  });
}

async function openUsers(mode: Mode): Promise<void> {
  mount(<UsersRolesPage />, usersAdmin, mode);
  await screen.findByText("waiting@example.org");
  await screen.findByRole("button", { name: "Actions for Morgan Finch" });
  await settle();
}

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
    screen: "a family's pastoral notes",
    files: ["pastoral-notes.tsx"],
    async show(mode) {
      await showFamily(mode);
      press("Show notes");
      await ready("button", "Hide notes");
      await screen.findByText("A visit.");
    },
    writes: [button("Add note"), button(/^Edit note/), button(/^Delete note/)],
    kept: [button("Hide notes")],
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
  {
    screen: "module toggles",
    files: ["module-toggles.tsx"],
    show: showModules,
    writes: [{ role: "switch", name: "Contacts and members" }],
  },
  {
    screen: "community info",
    files: ["community-info-panel.tsx"],
    show: showInfo,
    writes: [button("Edit details")],
  },
  {
    screen: "the mobile app's latest updates",
    files: ["mobile-home-latest.tsx", "mobile-home-picture.tsx", "mobile-home-posts.tsx"],
    show: (mode) => showMobile(mode, null),
    writes: [
      button("Change app logo"),
      button("Remove app logo"),
      button("Save settings"),
      button("New post"),
      button("Edit Parish picnic"),
      button("Delete Parish picnic"),
    ],
  },
  {
    screen: "the mobile app's screens",
    files: ["mobile-home-screens.tsx"],
    show: (mode) => showMobile(mode, "Screens"),
    writes: [
      button("Add custom screen"),
      button("Move Events down"),
      button("Edit Events"),
      button("Manage content, Youth"),
      button("Delete Youth"),
      button("Save settings"),
    ],
  },
  {
    screen: "the mobile app's navigation",
    files: ["mobile-home-navigation.tsx"],
    show: (mode) => showMobile(mode, "Navigation"),
    writes: [
      button("Add item"),
      button("Move Home down"),
      button("Edit Home"),
      button("Delete Home"),
      button("Save settings"),
    ],
  },
  {
    screen: "campaigns",
    files: ["giving/campaigns.tsx"],
    async show(mode) {
      campaignApi();
      mount(<CampaignsPage />, giving.everything, mode);
      await ready("button", "Roof appeal");
    },
    writes: [button("Create campaign")],
    kept: [button("Search")],
  },
  {
    screen: "a campaign",
    files: ["giving/campaigns.tsx"],
    async show(mode) {
      campaignApi();
      await openCampaign(mode);
    },
    writes: [button("Edit campaign"), button("Delete campaign")],
    kept: [button("Back to campaigns")],
  },
  {
    screen: "donations",
    files: ["giving/donations.tsx"],
    async show(mode) {
      donationsApi();
      await openDonations(mode);
      const box = screen.queryByRole("checkbox", { name: "Select donation from Ada Example" });
      if (box !== null) {
        fireEvent.click(box);
      }
    },
    writes: [
      { role: "checkbox", name: "Select donation from Ada Example" },
      button("Delete selected"),
      button("Add gift"),
    ],
    kept: [button("Export CSV"), button("Apply filters")],
  },
  {
    screen: "a donation",
    files: ["giving/donations.tsx"],
    async show(mode) {
      donationsApi();
      await openDonation(mode);
    },
    writes: [button("Refund"), button("Cancel recurring gift"), button("Resend receipt")],
    kept: [button("Back to donations"), button("Print receipt"), button("Yearly statement")],
  },
  {
    screen: "the add gift form",
    files: ["giving/add-gift.tsx"],
    async show(mode) {
      events.installApi({
        "/v1/giving/campaigns/list": () =>
          json(200, { campaigns: [], page: 1, pageSize: 25, total: 0 }),
      });
      mount(
        <AddGift slug={SLUG} mayChooseContact={false} onBack={() => {}} />,
        giving.everything,
        mode,
      );
      await screen.findByRole("button", { name: "Back to donations" });
      await settle();
    },
    writes: [button("Save gift")],
    kept: [button("Back to donations")],
  },
  {
    screen: "a gift's contact",
    files: ["giving/gift-contact.tsx"],
    async show(mode) {
      donationsApi({
        "/v1/giving/donations/get": () =>
          json(
            200,
            giving.donationDetail({
              id: GIFT,
              contact: { personId: GIFT, name: "Ada Example" },
              sameEmail: { count: 0, names: [] },
            }),
          ),
      });
      mount(<DonationsPage />, giftStaff, mode);
      await screen.findByRole("button", { name: "Ada Example" });
      press("Ada Example");
      await screen.findByText("gv_synth_1");
      await settle();
    },
    writes: [button("Change contact"), button("Remove contact")],
    kept: [button("Back to donations")],
  },
  {
    screen: "yearly statements",
    files: ["giving/statements.tsx"],
    show: (mode) => openStatements(mode),
    writes: [
      button("Email 1 statement"),
      button("Try again, Ada Example"),
      button("Send again, Bede Example"),
      button("Mark as sent, Bede Example"),
    ],
    kept: [button("Back to donations"), button("Print 1 statement"), button("Ada Example")],
  },
  {
    screen: "yearly statements with a run going",
    files: ["giving/statements.tsx"],
    show: (mode) =>
      openStatements(mode, {
        financialYear: 2027,
        startedAt: "2027-08-02T02:00:00.000Z",
        endedAt: null,
        endReason: null,
        waiting: 1,
        sent: 0,
        failed: 0,
        unsure: 0,
        held: false,
      }),
    writes: [button("Stop sending")],
    kept: [button("Back to donations")],
  },
  {
    screen: "a yearly statement",
    files: ["giving/statement.tsx"],
    async show(mode) {
      events.installApi({ "/v1/giving/statement/read": () => json(200, statement) });
      mount(
        <StatementView
          slug={SLUG}
          of={{ donationId: GIFT }}
          canSend
          backLabel="Back to the gift"
          onBack={() => {}}
        />,
        giving.everything,
        mode,
      );
      await screen.findByRole("button", { name: "Print" });
      await settle();
    },
    writes: [button("Email statement")],
    kept: [button("Print"), button("Back to the gift")],
  },
  {
    screen: "Giving settings during set-up",
    files: ["giving/giving-settings.tsx"],
    async show(mode) {
      givingSettingsApi();
      await openGivingSettings(mode);
    },
    writes: [button("Continue set-up"), button("Save receipt details"), button("Refresh")],
  },
  {
    screen: "Giving settings once ready",
    files: ["giving/giving-settings.tsx"],
    async show(mode) {
      givingSettingsApi({}, { accountStatus: "ready", stripeEmailsOff: true });
      await openGivingSettings(mode);
    },
    writes: [button("Save receipt details"), button("Refresh")],
    kept: [button("Open Stripe dashboard")],
  },
  {
    screen: "Users & Roles",
    files: ["users-roles.tsx", "invitations.tsx"],
    async show(mode) {
      usersApi();
      await openUsers(mode);
    },
    writes: [
      button("Send invitation"),
      button("Resend"),
      // An invitation's, then a role's, which names its role and its person.
      button("Revoke"),
      button(/^Revoke .+ from /),
      button(/^Edit /),
      button(/^Delete custom role /),
      button("Create custom role"),
      button("Grant"),
      button("Link"),
      button("Unlink"),
    ],
    kept: [button(/^Reset two-factor for/), button(/set-up code for/i)],
    menu: {
      trigger: "Actions for Morgan Finch",
      writes: ["Reactivate"],
      kept: ["Remove from organisation"],
    },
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

// Writes that the rule does not cover, and why.
const EXCEPTIONS: Readonly<Record<string, string>> = {
  "accept-invitation.tsx": "accepting an invitation; it has its own read-only message",
  "billing-banner.tsx": "billing itself",
  "community.tsx": "signing out",
  "general-settings.tsx":
    "choosing a plan, paying and the billing portal, which a client with no plan must reach",
  "file-upload.ts": "the upload's two requests; the screen that uses it follows the rule",
  "fresh-check.tsx": "the second step",
  "help-support.tsx": "Help & Support has its own rule",
  "private-uploads.tsx":
    "the upload of a form's pictures; the form locks them when writing stops, a refusal says why",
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
  /^(accept|add|allocate|apply|approve|archive|assign|attach|block|cancel|change|checkout|claim|close|complete|create|deactivate|delete|disable|duplicate|enable|end|finish|generate|grant|import|install|invite|issue|link|merge|move|pin|post|publish|refund|register|reject|remove|rename|renew|reorder|reply|request|resend|reset|resolve|restore|revoke|save|send|set|sign|submit|suspend|toggle|unarchive|unblock|unlink|unpin|unpublish|update|upload)[A-Z]/;
const READ_PATH =
  /\/(list|get|read|view|open|export|summary|activity|status|options|plans|family|app-status|contact-status|audience-count|communities\/list|capabilities|giving\/contact)$/;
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
  const listed = new Set([...ROWS.flatMap((row) => row.files), ...Object.keys(EXCEPTIONS)]);

  it("is in the table or named as an exception", () => {
    const writing = writingFiles();
    expect(writing.length).toBeGreaterThan(40);
    expect(writing.filter((file) => !listed.has(file))).toEqual([]);
  });

  it("is listed only while it writes", () => {
    const writing = new Set(writingFiles());
    expect(Object.keys(EXCEPTIONS).filter((f) => !writing.has(f))).toEqual([]);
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
    form: "a pastoral note",
    async send(answer) {
      await showFamily("normal", { "/v1/pastoral-notes/create": answer });
      press("Show notes");
      await screen.findByText("A visit.");
      fireEvent.change(screen.getByLabelText("Note"), { target: { value: "Typed words" } });
      fireEvent.click(screen.getByLabelText("This note holds no child's details."));
      press("Add note");
    },
    kept: () => expect(screen.getByDisplayValue("Typed words")).toBeTruthy(),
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
  {
    form: "a module switch",
    async send(answer) {
      modulesApi({ "/v1/entitlements/toggle": answer });
      mount(<ModuleTogglesPage />, settingsAdmin, "normal");
      fireEvent.click(await screen.findByRole("switch", { name: "Contacts and members" }));
    },
    kept: () => expect(screen.getByText("Contacts and members")).toBeTruthy(),
  },
  {
    form: "community info",
    async send(answer) {
      infoApi({ "/v1/community-info/save": answer });
      mount(<CommunityInfoPanel />, settingsAdmin, "normal");
      fireEvent.click(await screen.findByRole("button", { name: "Edit details" }));
      typeInto("Site Title", "Typed title");
      press("Save");
    },
    kept: () => expect(valueOf("Site Title")).toBe("Typed title"),
  },
  {
    form: "the mobile app's banner",
    async send(answer) {
      mobileApi({ "/v1/mobile-home/save": answer });
      await openMobile("normal", null);
      typeInto("Banner title", "Typed banner");
      press("Save settings");
    },
    kept: () => expect(valueOf("Banner title")).toBe("Typed banner"),
  },
  {
    form: "a mobile app post",
    async send(answer) {
      mobileApi({ "/v1/mobile-home/posts/update": answer });
      await openMobile("normal", null);
      press("Edit Parish picnic");
      const dialog = await screen.findByRole("dialog");
      typeInto("Title", "Typed title");
      fireEvent.click(within(dialog).getByRole("button", { name: "Save post" }));
    },
    kept: () => expect(valueOf("Title")).toBe("Typed title"),
  },
  {
    form: "deleting a mobile app post",
    async send(answer) {
      mobileApi({ "/v1/mobile-home/posts/delete": answer });
      await openMobile("normal", null);
      press("Delete Parish picnic");
      const dialog = await screen.findByRole("dialog");
      fireEvent.click(within(dialog).getByRole("button", { name: /^Delete/ }));
    },
    kept: () => expect(screen.getByText("Parish picnic")).toBeTruthy(),
  },
  {
    form: "the mobile app's screens",
    async send(answer) {
      mobileApi({ "/v1/mobile-home/save": answer });
      await openMobile("normal", "Screens");
      fireEvent.click(screen.getByRole("switch", { name: "Show Events" }));
      press("Save settings");
    },
    kept: () =>
      expect(
        (screen.getByRole("switch", { name: "Show Events" }) as HTMLInputElement).checked,
      ).toBe(false),
  },
  {
    form: "the mobile app's navigation",
    async send(answer) {
      mobileApi({ "/v1/mobile-home/save": answer });
      await openMobile("normal", "Navigation");
      fireEvent.click(screen.getByRole("switch", { name: "Show Home" }));
      press("Save settings");
    },
    kept: () =>
      expect((screen.getByRole("switch", { name: "Show Home" }) as HTMLInputElement).checked).toBe(
        false,
      ),
  },
  {
    form: "a campaign",
    async send(answer) {
      campaignApi({ "/v1/giving/campaigns/update": answer });
      await openCampaign("normal");
      press("Edit campaign");
      typeInto("Title", "Typed title");
      press("Save campaign");
    },
    kept: () => expect(valueOf("Title")).toBe("Typed title"),
  },
  {
    form: "deleting a campaign",
    async send(answer) {
      campaignApi({ "/v1/giving/campaigns/delete": answer });
      await openCampaign("normal");
      press("Delete campaign");
      const dialog = await screen.findByRole("dialog");
      fireEvent.click(within(dialog).getByRole("button", { name: "Delete" }));
    },
    kept: () => expect(screen.getByText("Fix the roof")).toBeTruthy(),
  },
  {
    form: "a refund",
    async send(answer) {
      donationsApi({ "/v1/giving/donations/refund": answer });
      await openDonation("normal");
      press("Refund");
      const dialog = await screen.findByRole("dialog");
      typeInto("Amount to refund", "12.50");
      fireEvent.click(within(dialog).getByRole("button", { name: "Refund" }));
    },
    kept: () => expect(screen.getByText("gv_synth_1")).toBeTruthy(),
  },
  {
    form: "resending a gift's receipt",
    async send(answer) {
      donationsApi({ "/v1/giving/donations/resend-receipt": answer });
      await openDonation("normal");
      press("Resend receipt");
    },
    kept: () => expect(screen.getByText("gv_synth_1")).toBeTruthy(),
  },
  {
    form: "cancelling a recurring gift",
    async send(answer) {
      donationsApi({ "/v1/giving/recurring/cancel": answer });
      await openDonation("normal");
      press("Cancel recurring gift");
      const dialog = await screen.findByRole("dialog");
      fireEvent.click(within(dialog).getByRole("button", { name: "Cancel recurring gift" }));
    },
    kept: () => expect(screen.getByText("gv_synth_1")).toBeTruthy(),
  },
  {
    form: "deleting gifts",
    async send(answer) {
      donationsApi({ "/v1/giving/donations/delete": answer });
      await openDonations("normal");
      fireEvent.click(screen.getByRole("checkbox", { name: "Select donation from Ada Example" }));
      press("Delete selected");
      const dialog = await screen.findByRole("dialog");
      fireEvent.click(within(dialog).getByRole("button", { name: "Delete" }));
    },
    kept: () => expect(screen.getByRole("button", { name: "Ada Example" })).toBeTruthy(),
  },
  {
    form: "the receipt details",
    async send(answer) {
      givingSettingsApi({ "/v1/giving/settings/save": answer });
      await openGivingSettings("normal");
      typeInto("Legal name", "Typed name");
      press("Save receipt details");
    },
    kept: () => expect(valueOf("Legal name")).toBe("Typed name"),
  },
  {
    form: "the payments set-up link",
    async send(answer) {
      givingSettingsApi({ "/v1/giving/settings/onboarding-link": answer });
      await openGivingSettings("normal");
      press("Continue set-up");
    },
    kept: () => expect(valueOf("Legal name")).toBe("Example Parish Inc"),
  },
  {
    form: "an invitation",
    async send(answer) {
      usersApi({ "/v1/access/invitations/create": answer });
      await openUsers("normal");
      typeInto("Email", "typed@example.org");
      fireEvent.change(screen.getByRole("combobox", { name: "Role" }), {
        target: { value: "custom:00000000-0000-4000-8000-000000000060" },
      });
      press("Send invitation");
    },
    // By role, so a field on a panel that was hidden does not count.
    kept: () =>
      expect((screen.getByRole("textbox", { name: "Email" }) as HTMLInputElement).value).toBe(
        "typed@example.org",
      ),
  },
  {
    form: "revoking an invitation",
    async send(answer) {
      usersApi({ "/v1/access/invitations/revoke": answer });
      await openUsers("normal");
      const row = screen.getByText("waiting@example.org").closest("li")!;
      fireEvent.click(within(row).getByRole("button", { name: "Revoke" }));
    },
    kept: () => expect(screen.getByText("waiting@example.org")).toBeTruthy(),
  },
  {
    form: "a new custom role",
    async send(answer) {
      usersApi({ "/v1/access/custom-roles": answer });
      await openUsers("normal");
      typeInto("Custom role key", "typed_key");
      typeInto("Name", "Typed name");
      typeInto("Description", "Typed words");
      fireEvent.click(screen.getByRole("checkbox", { name: "access.users.view" }));
      press("Create custom role");
    },
    kept: () => expect(valueOf("Custom role key")).toBe("typed_key"),
  },
  {
    form: "an edited custom role",
    async send(answer) {
      usersApi({ "/v1/access/custom-roles/update": answer });
      await openUsers("normal");
      press(/^Edit /);
      const dialog = await screen.findByRole("dialog");
      fireEvent.change(within(dialog).getByLabelText("Name"), {
        target: { value: "Typed name" },
      });
      fireEvent.click(within(dialog).getByRole("button", { name: "Save role" }));
    },
    kept: () =>
      expect(
        (within(screen.getByRole("dialog")).getByLabelText("Name") as HTMLInputElement).value,
      ).toBe("Typed name"),
  },
  {
    form: "a role grant",
    async send(answer) {
      usersApi({ "/v1/access/grants": answer });
      await openUsers("normal");
      fireEvent.change(screen.getByRole("textbox", { name: "Role" }), {
        target: { value: "org_admin" },
      });
      press("Grant");
    },
    kept: () =>
      expect((screen.getByRole("textbox", { name: "Role" }) as HTMLInputElement).value).toBe(
        "org_admin",
      ),
  },
  {
    form: "reactivating a member",
    async send(answer) {
      usersApi({ "/v1/access/members/reactivate": answer });
      await openUsers("normal");
      await choose("Actions for Morgan Finch", "Reactivate");
    },
    kept: () =>
      expect(screen.getByRole("button", { name: "Actions for Morgan Finch" })).toBeTruthy(),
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

// Choosing a plan, paying and the billing portal stay usable: a client with no plan buys one here.
describe("General Settings keeps billing usable", () => {
  it.each([
    ["none", "Start subscription"],
    ["read_only", "Manage billing"],
  ] as const)("offers %s billing its %s button", async (state, name) => {
    sessionStorage.setItem("community-hub.access-token", "test-token");
    sessionStorage.setItem("community-hub.community", SLUG);
    events.installApi({
      "/v1/community-info/get": () => json(200, { profile: null, opsName: null }),
      "/v1/billing/plans": () =>
        json(200, { plans: [{ key: "essentials", trialAvailable: false }] }),
    });
    installCommunitiesList([SLUG]);
    const router = createMemoryRouter([{ path: "/", element: <GeneralSettingsPage /> }]);
    render(
      <PeopleAccessContext.Provider
        value={{ access: { ...settingsAdmin, suspended: false }, loaded: true }}
      >
        <CommunityProvider>
          <BillingStatusContext.Provider
            value={{
              status: { state, trial_end: null, grace_until: null, canManage: true, canView: true },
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
    await communitiesLoaded();
    expect((await screen.findAllByRole("button", { name })).length).toBeGreaterThan(0);
  });
});

describe("Giving settings ask the provider only when something may be changed", () => {
  it.each<[Mode, number]>([
    ["normal", 1],
    ["suspended", 0],
    ["read-only", 0],
  ])("when %s", async (mode, times) => {
    const api = givingSettingsApi();
    await openGivingSettings(mode);
    expect(api.count("/v1/giving/settings/refresh-status")).toBe(times);
  });
});

// A setting stays readable when it cannot be changed.
describe.each<Mode>(["suspended", "read-only"])("a setting's value when %s", (mode) => {
  const locked = (element: HTMLElement) => element.matches(":disabled");

  it("is said in words for a module", async () => {
    await showModules(mode);
    const module = screen.getByRole("listitem");
    expect(module.textContent).toContain("Contacts and members On");
    expect(within(module).getByText("On").getAttribute("data-slot")).toBe("status-badge");
  });

  it("stays on the mobile app's banner form, locked", async () => {
    await showMobile(mode, null);
    expect(locked(screen.getByRole("switch", { name: "Show the welcome banner" }))).toBe(true);
    expect(locked(screen.getByLabelText("Banner title"))).toBe(true);
    expect(locked(screen.getByRole("radio", { name: "Text banner" }))).toBe(true);
  });

  it("stays on a mobile app screen's switch, locked", async () => {
    await showMobile(mode, "Screens");
    expect(locked(screen.getByRole("switch", { name: "Show Events" }))).toBe(true);
  });

  it("stays on a navigation item's switch, locked", async () => {
    await showMobile(mode, "Navigation");
    expect(locked(screen.getByRole("switch", { name: "Show Home" }))).toBe(true);
  });

  it("stays on the receipt details", async () => {
    givingSettingsApi();
    await openGivingSettings(mode);
    expect(valueOf("Legal name")).toBe("Example Parish Inc");
    expect(locked(screen.getByLabelText("Legal name"))).toBe(true);
  });
});

// A button that goes away takes keyboard focus with it, so the page title gets it.
describe("focus after a refused write on the rest of the screens", () => {
  const onTitle = () =>
    waitFor(() => expect(document.activeElement).toBe(screen.getByRole("heading", { level: 1 })));

  it("moves to the title from a dialog that closes", async () => {
    campaignApi({
      "/v1/giving/campaigns/delete": () => json(423, { error: "community_suspended" }),
    });
    await openCampaign("normal");
    const trigger = screen.getByRole("button", { name: "Delete campaign" });
    trigger.focus();
    fireEvent.click(trigger);
    const dialog = await screen.findByRole("dialog");
    fireEvent.click(within(dialog).getByRole("button", { name: "Delete" }));
    await screen.findByText(SUSPENDED_WORDS);
    await onTitle();
  });

  it("moves to the title from a switch in a list", async () => {
    modulesApi({
      "/v1/entitlements/toggle": () => json(423, { error: "community_suspended" }),
    });
    mount(<ModuleTogglesPage />, settingsAdmin, "normal");
    const control = await screen.findByRole("switch", { name: "Contacts and members" });
    control.focus();
    fireEvent.click(control);
    await screen.findByText(SUSPENDED_WORDS);
    await onTitle();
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
