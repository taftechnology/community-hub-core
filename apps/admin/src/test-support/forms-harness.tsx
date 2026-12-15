import { render, type RenderResult } from "@testing-library/react";
import { useState } from "react";
import { createMemoryRouter, RouterProvider } from "react-router";
import { vi } from "vitest";

import { BillingStatusContext } from "../billing-status";
import { CommunityProvider, useCommunity } from "../community";
import { FormBuilder } from "../form-builder";
import { FormOrigins } from "../form-origins";
import { FormSettings } from "../form-settings";
import { FormsPage } from "../forms";
import {
  DEFAULT_SETTINGS,
  type BuilderField,
  type FormDetail,
  type FormRow,
  type FormSettingsValue,
  type FormsList,
} from "../forms-api";
import { PeopleAccessContext, type PeopleAccess } from "../people-access";
import { installCommunitiesList } from "./communities-list";
import { SLUG, OTHER_SLUG } from "./events-harness";

export { cleanup, deferred, installApi, json, OTHER_SLUG, SLUG } from "./events-harness";
export type { Handler } from "./events-harness";

export interface Who {
  manage?: boolean;
  view?: boolean;
  export?: boolean;
  entitled?: boolean;
  communityAdmin?: boolean;
}

/** The capabilities a viewer holds. `entitled` is `module.forms`. */
export function accessFor({
  manage = false,
  view = false,
  export: exportable = false,
  entitled = true,
  communityAdmin = false,
}: Who): PeopleAccess {
  return {
    permissions: {
      "people.view": false,
      "people.manage": false,
      "people.restricted.read": false,
      "people.delete": false,
      "service_times.manage": false,
      "bulletins.manage": false,
      "forms.manage": manage,
      "enquiries.view": view,
      "enquiries.export": exportable,
    },
    entitlements: {
      "people.directory": true,
      "people.households": true,
      "module.engagement": true,
      "module.forms": entitled,
    },
    userId: null,
    roles: { communityAdmin, orgOwner: false, orgAdmin: false },
    suspended: false,
  };
}

export const manager = accessFor({ manage: true, view: true, export: true });
export const managerWithoutEnquiries = accessFor({ manage: true });
export const unentitledManager = accessFor({ manage: true, entitled: false });
export const noAccess = accessFor({});

let counter = 0;

export function makeForm(over: Partial<FormRow> = {}): FormRow {
  counter += 1;
  const n = String(counter).padStart(12, "0");
  return {
    id: `00000000-0000-4000-8000-${n}`,
    slug: `form-${counter}`,
    title: `Form ${counter}`,
    status: "active",
    rowVersion: 3,
    updatedAt: "2026-12-10T01:00:00.000Z",
    submissionCount: 0,
    ...over,
  };
}

export function listBody(rows: readonly FormRow[], stats?: Partial<FormsList["stats"]>): FormsList {
  return {
    forms: rows,
    stats: {
      total: rows.length,
      active: rows.filter((r) => r.status === "active").length,
      inactiveAndDraft: rows.filter((r) => r.status === "inactive" || r.status === "draft").length,
      totalSubmissions: rows.reduce((sum, r) => sum + r.submissionCount, 0),
      ...stats,
    },
  };
}

const BASE = "/v1/forms";
export const LIST = `${BASE}/list`;
export const SET_STATUS = `${BASE}/set-status`;
export const DUPLICATE = `${BASE}/duplicate`;
export const DELETE = `${BASE}/delete`;
export const INSTALL = `${BASE}/install-ready-made`;
export const GET = `${BASE}/get`;
export const CREATE = `${BASE}/create`;
export const SAVE_DRAFT = `${BASE}/save-draft`;
export const PUBLISH = `${BASE}/publish`;
export const CANDIDATES = `${BASE}/recipient-candidates`;
export const ORIGINS_GET = `${BASE}/origins/get`;
export const ORIGINS_SAVE = `${BASE}/origins/save`;

/** A form as the get, create, save-draft and publish routes answer it. */
export function makeDetail(over: Partial<FormDetail> = {}, definition?: unknown): FormDetail {
  const row = makeForm();
  return {
    id: row.id,
    title: row.title,
    description: null,
    status: "draft",
    rowVersion: 1,
    draft: {
      definition: definition ?? { fields: [], confirmationMessage: "Thank you." },
      settings: { saveContacts: true, confirmationFieldKey: null },
    },
    published: null,
    recipientUserIds: [],
    ...over,
  };
}

function ChooseCommunityControls() {
  const { communities, setSlug } = useCommunity();
  return (
    <div hidden>
      {communities.map((community) => (
        <button
          key={community.id}
          type="button"
          aria-label={`Choose ${community.slug}`}
          onClick={() => {
            setSlug(community.slug);
          }}
        />
      ))}
    </div>
  );
}

export function renderForms(
  access: PeopleAccess = manager,
  props: { onCreate?: () => void; onEdit?: (id: string) => void } = {},
): RenderResult & { router: ReturnType<typeof createMemoryRouter> } {
  sessionStorage.setItem("community-hub.access-token", "test-token");
  sessionStorage.setItem("community-hub.community", SLUG);
  const router = createMemoryRouter(
    [
      { path: "/forms", element: <FormsPage {...props} /> },
      { path: "*", element: <div>Elsewhere</div> },
    ],
    { initialEntries: ["/forms"] },
  );
  installCommunitiesList([SLUG, OTHER_SLUG]);
  const rendered = render(
    <PeopleAccessContext.Provider value={{ access }}>
      <CommunityProvider>
        <BillingStatusContext.Provider
          value={{
            status: {
              state: "ok",
              trial_end: null,
              grace_until: null,
              canView: true,
              canManage: true,
            },
            readiness: "ready",
            refresh: vi.fn(),
            returnMessage: null,
          }}
        >
          <ChooseCommunityControls />
          <RouterProvider router={router} />
        </BillingStatusContext.Provider>
      </CommunityProvider>
    </PeopleAccessContext.Provider>,
  );
  return { ...rendered, router };
}

/** The builder on its own, inside the router the unsaved guard needs. */
export function renderBuilder(
  access: PeopleAccess = manager,
  props: { editingId?: string | null; onLeave?: () => void } = {},
): RenderResult & { router: ReturnType<typeof createMemoryRouter> } {
  sessionStorage.setItem("community-hub.access-token", "test-token");
  sessionStorage.setItem("community-hub.community", SLUG);
  const router = createMemoryRouter(
    [
      {
        path: "/forms",
        element: (
          <FormBuilder editingId={props.editingId ?? null} onLeave={props.onLeave ?? (() => {})} />
        ),
      },
      { path: "*", element: <div>Elsewhere</div> },
    ],
    { initialEntries: ["/forms"] },
  );
  installCommunitiesList([SLUG, OTHER_SLUG]);
  const rendered = render(
    <PeopleAccessContext.Provider value={{ access }}>
      <CommunityProvider>
        <ChooseCommunityControls />
        <RouterProvider router={router} />
      </CommunityProvider>
    </PeopleAccessContext.Provider>,
  );
  return { ...rendered, router };
}

/** The settings panel on its own, holding the state the builder would hold. */
export function renderSettings(
  access: PeopleAccess = manager,
  props: {
    emailFields?: readonly BuilderField[];
    settings?: FormSettingsValue;
    recipientUserIds?: readonly string[];
    onChange?: (state: {
      settings: FormSettingsValue;
      confirmationMessage: string;
      recipientUserIds: readonly string[];
    }) => void;
  } = {},
): RenderResult {
  sessionStorage.setItem("community-hub.access-token", "test-token");
  sessionStorage.setItem("community-hub.community", SLUG);
  installCommunitiesList([SLUG, OTHER_SLUG]);
  function Holder() {
    const { slug } = useCommunity();
    const [settings, setSettings] = useState(props.settings ?? DEFAULT_SETTINGS);
    const [message, setMessage] = useState("Thank you.");
    const [ids, setIds] = useState<readonly string[]>(props.recipientUserIds ?? []);
    props.onChange?.({ settings, confirmationMessage: message, recipientUserIds: ids });
    return (
      <FormSettings
        slug={slug}
        settings={settings}
        emailFields={props.emailFields ?? []}
        confirmationMessage={message}
        recipientUserIds={ids}
        onSettings={setSettings}
        onConfirmationMessage={setMessage}
        onRecipients={setIds}
      />
    );
  }
  return render(
    <PeopleAccessContext.Provider value={{ access }}>
      <CommunityProvider>
        <Holder />
      </CommunityProvider>
    </PeopleAccessContext.Provider>,
  );
}

/** The website addresses panel on its own. */
export function renderOrigins(access: PeopleAccess = manager): RenderResult {
  sessionStorage.setItem("community-hub.access-token", "test-token");
  sessionStorage.setItem("community-hub.community", SLUG);
  installCommunitiesList([SLUG, OTHER_SLUG]);
  return render(
    <PeopleAccessContext.Provider value={{ access }}>
      <CommunityProvider>
        <FormOrigins />
      </CommunityProvider>
    </PeopleAccessContext.Provider>,
  );
}
