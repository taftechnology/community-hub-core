import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
} from "react";

import { post } from "./api";
import { useCommunity } from "./community";
import { clearCommunitySuspended } from "./suspended-communities";

export type PeopleAccess = {
  permissions: {
    "people.view": boolean;
    "people.manage": boolean;
    "people.restricted.read": boolean;
    "people.pastoral_notes"?: boolean;
    "website.manage"?: boolean;
    "website.edit"?: boolean;
    "people.delete": boolean;
    "service_times.manage": boolean;
    "bulletins.manage": boolean;
    // The Groups keys: absent means not granted, so a caller built before the Groups screen fits.
    "groups.manage"?: boolean;
    "groups.export"?: boolean;
    // The Notice Board keys: absent means not granted, so a caller built before this fits.
    "notices.manage"?: boolean;
    "notices.approve"?: boolean;
    // The Events key: absent means not granted, so a caller built before this fits.
    "events.manage"?: boolean;
    // The Giving keys: absent means not granted.
    "giving.view"?: boolean;
    "giving.manage"?: boolean;
    "giving.refund"?: boolean;
    "giving.export"?: boolean;
    "giving.settings"?: boolean;
    // The Forms keys: absent means not granted.
    "forms.manage"?: boolean;
    "enquiries.view"?: boolean;
    "enquiries.export"?: boolean;
    // The Community Info key: absent means not granted.
    "settings.manage"?: boolean;
    // The Certifications key: absent means not granted.
    "certifications.manage"?: boolean;
    // The Broadcast Messages key: absent means not granted.
    "broadcasts.send"?: boolean;
    // The Records key: absent means not granted.
    "records.manage"?: boolean;
    "volunteers.manage"?: boolean;
    "membership.manage"?: boolean;
    "commerce.manage"?: boolean;
  };
  entitlements: {
    "people.directory": boolean;
    "people.households": boolean;
    "module.engagement": boolean;
    "groups.basic"?: boolean;
    // Absent means the plan does not include Giving.
    "module.giving"?: boolean;
    // Absent means the plan does not include Forms.
    "module.forms"?: boolean;
    "communications.email"?: boolean;
    "communications.push"?: boolean;
    // Absent means the plan does not include Records.
    "module.records"?: boolean;
    "module.volunteers"?: boolean;
    "module.membership"?: boolean;
    "module.commerce"?: boolean;
    "website.jellycube"?: boolean;
  };
  // The caller's own user id, as the service answers it, so a list can tell which row is theirs.
  // Null when it is missing: whatever needs it then stays hidden. It is never written to the
  // address, to storage, to a title or to the console.
  userId: string | null;
  // Which role the caller holds here, as the service answers it. A Community Admin is the only
  // caller who sees children, and no permission says so: an organisation admin holds the same keys.
  // An organisation owner or admin may reset another member's two-factor.
  roles: {
    communityAdmin: boolean;
    orgOwner: boolean;
    orgAdmin: boolean;
  };
  // True while support has suspended this community: it can be read, and writes are refused.
  // Absent means not suspended, so a caller built before this fits.
  suspended?: boolean;
  // True while the service has Help & Support switched on. Absent means off, so a caller built
  // before this fits, and the menu item and the screens stay away until the service says so.
  supportRequests?: boolean;
  // False only when the service says the organisation has no plan. Absent means it has one, so a
  // failed load or an older service changes nothing.
  hasPlan?: boolean;
  // Present only in an admin session (ADR 0034): the community the operator is working in. Every
  // role is false and only the fixed support set of permissions is true.
  supportSession?: { communityName: string };
};

export const defaultAccess: PeopleAccess = {
  permissions: {
    "people.view": false,
    "people.manage": false,
    "people.restricted.read": false,
    "people.pastoral_notes": false,
    "website.manage": false,
    "website.edit": false,
    "people.delete": false,
    "service_times.manage": false,
    "bulletins.manage": false,
    "groups.manage": false,
    "groups.export": false,
    "notices.manage": false,
    "notices.approve": false,
    "events.manage": false,
    "giving.view": false,
    "giving.manage": false,
    "giving.refund": false,
    "giving.export": false,
    "giving.settings": false,
    "forms.manage": false,
    "enquiries.view": false,
    "enquiries.export": false,
    "settings.manage": false,
    "certifications.manage": false,
    "broadcasts.send": false,
    "records.manage": false,
    "volunteers.manage": false,
    "membership.manage": false,
    "commerce.manage": false,
  },
  entitlements: {
    "people.directory": false,
    "people.households": false,
    "module.engagement": false,
    "groups.basic": false,
    "module.giving": false,
    "module.forms": false,
    "communications.email": false,
    "communications.push": false,
    "module.records": false,
    "module.volunteers": false,
    "module.membership": false,
    "module.commerce": false,
    "website.jellycube": false,
  },
  userId: null,
  roles: {
    communityAdmin: false,
    orgOwner: false,
    orgAdmin: false,
  },
  suspended: false,
  supportRequests: false,
};

export type PeopleAccessContextValue = {
  access: PeopleAccess;
  // False while the capabilities answer for the community in view has not arrived (or failed to
  // arrive yet), so a screen that depends on it can wait instead of acting on the default. Absent
  // means answered, so a caller that builds the context by hand fits.
  loaded?: boolean;
};

export const PeopleAccessContext = createContext<PeopleAccessContextValue>({
  access: defaultAccess,
  loaded: true,
});

export function usePeopleAccess(): PeopleAccessContextValue {
  return useContext(PeopleAccessContext);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

export function parseAccess(value: unknown): PeopleAccess {
  if (!isRecord(value)) {
    return defaultAccess;
  }
  const perms = isRecord(value.permissions) ? value.permissions : {};
  const ents = isRecord(value.entitlements) ? value.entitlements : {};
  const roles = isRecord(value.roles) ? value.roles : {};
  return {
    userId: typeof value.userId === "string" && value.userId !== "" ? value.userId : null,
    permissions: {
      "people.view": perms["people.view"] === true,
      "people.manage": perms["people.manage"] === true,
      "people.restricted.read": perms["people.restricted.read"] === true,
      "people.pastoral_notes": perms["people.pastoral_notes"] === true,
      "website.manage": perms["website.manage"] === true,
      "website.edit": perms["website.edit"] === true,
      "people.delete": perms["people.delete"] === true,
      "service_times.manage": perms["service_times.manage"] === true,
      "bulletins.manage": perms["bulletins.manage"] === true,
      "groups.manage": perms["groups.manage"] === true,
      "groups.export": perms["groups.export"] === true,
      "notices.manage": perms["notices.manage"] === true,
      "notices.approve": perms["notices.approve"] === true,
      "events.manage": perms["events.manage"] === true,
      "giving.view": perms["giving.view"] === true,
      "giving.manage": perms["giving.manage"] === true,
      "giving.refund": perms["giving.refund"] === true,
      "giving.export": perms["giving.export"] === true,
      "giving.settings": perms["giving.settings"] === true,
      "forms.manage": perms["forms.manage"] === true,
      "enquiries.view": perms["enquiries.view"] === true,
      "enquiries.export": perms["enquiries.export"] === true,
      "settings.manage": perms["settings.manage"] === true,
      "certifications.manage": perms["certifications.manage"] === true,
      "broadcasts.send": perms["broadcasts.send"] === true,
      "records.manage": perms["records.manage"] === true,
      "volunteers.manage": perms["volunteers.manage"] === true,
      "membership.manage": perms["membership.manage"] === true,
      "commerce.manage": perms["commerce.manage"] === true,
    },
    entitlements: {
      "people.directory": ents["people.directory"] === true,
      "people.households": ents["people.households"] === true,
      "module.engagement": ents["module.engagement"] === true,
      "groups.basic": ents["groups.basic"] === true,
      "module.giving": ents["module.giving"] === true,
      "module.forms": ents["module.forms"] === true,
      "communications.email": ents["communications.email"] === true,
      "communications.push": ents["communications.push"] === true,
      "module.records": ents["module.records"] === true,
      "module.volunteers": ents["module.volunteers"] === true,
      "module.membership": ents["module.membership"] === true,
      "module.commerce": ents["module.commerce"] === true,
      "website.jellycube": ents["website.jellycube"] === true,
    },
    roles: {
      communityAdmin: roles.communityAdmin === true,
      orgOwner: roles.orgOwner === true,
      orgAdmin: roles.orgAdmin === true,
    },
    suspended: value.suspended === true,
    supportRequests: value.supportRequests === true,
    ...(value.hasPlan === false ? { hasPlan: false } : {}),
    ...(isRecord(value.supportSession) &&
    typeof value.supportSession.communityName === "string" &&
    value.supportSession.communityName !== ""
      ? { supportSession: { communityName: value.supportSession.communityName } }
      : {}),
  };
}

export function PeopleAccessProvider({ children }: { children: ReactNode }) {
  const { slug, version } = useCommunity();
  const [access, setAccess] = useState<PeopleAccess>(defaultAccess);
  // The community and version the last answer (or failure) was for, so a screen can tell an answer
  // that has not come yet from one that said no.
  const [answeredFor, setAnsweredFor] = useState<string | null>(null);
  const generation = useRef(0);
  const currentKey = `${slug}|${version}`;

  const loadAccess = useCallback(
    async (communitySlug: string, key: string, isCurrent: () => boolean): Promise<void> => {
      if (!communitySlug) {
        setAccess(defaultAccess);
        return;
      }
      const response = await post("/v1/access/capabilities", { communitySlug });
      if (!isCurrent()) {
        return;
      }
      if (response === "unavailable" || response.status !== 200) {
        setAccess(defaultAccess);
        setAnsweredFor(key);
        return;
      }
      try {
        const body: unknown = await response.json();
        if (!isCurrent()) {
          return;
        }
        const parsed = parseAccess(body);
        if (!parsed.suspended) {
          clearCommunitySuspended(communitySlug);
        }
        setAccess(parsed);
        setAnsweredFor(key);
      } catch {
        if (!isCurrent()) {
          return;
        }
        setAccess(defaultAccess);
        setAnsweredFor(key);
      }
    },
    [],
  );

  useEffect(() => {
    const mine = ++generation.current;
    if (!slug) {
      setAccess(defaultAccess);
      return;
    }
    void loadAccess(slug, `${slug}|${version}`, () => generation.current === mine);
  }, [slug, version, loadAccess]);

  // Unmounting ends every request still open: each `isCurrent` compares against `generation`, so
  // an answer that arrives after the provider is gone sets no state.
  useEffect(() => {
    return () => {
      generation.current += 1;
    };
  }, []);

  const loaded = !slug || answeredFor === currentKey;

  return (
    <PeopleAccessContext.Provider value={{ access, loaded }}>
      {children}
    </PeopleAccessContext.Provider>
  );
}
