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
    "people.delete": boolean;
    "service_times.manage": boolean;
    "bulletins.manage": boolean;
    // The Groups keys: absent means not granted, so a caller built before the Groups screen fits.
    "groups.manage"?: boolean;
    "groups.export"?: boolean;
  };
  entitlements: {
    "people.directory": boolean;
    "people.households": boolean;
    "module.engagement": boolean;
    "groups.basic"?: boolean;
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
};

export const defaultAccess: PeopleAccess = {
  permissions: {
    "people.view": false,
    "people.manage": false,
    "people.restricted.read": false,
    "people.delete": false,
    "service_times.manage": false,
    "bulletins.manage": false,
    "groups.manage": false,
    "groups.export": false,
  },
  entitlements: {
    "people.directory": false,
    "people.households": false,
    "module.engagement": false,
    "groups.basic": false,
  },
  userId: null,
  roles: {
    communityAdmin: false,
    orgOwner: false,
    orgAdmin: false,
  },
  suspended: false,
};

export type PeopleAccessContextValue = {
  access: PeopleAccess;
};

export const PeopleAccessContext = createContext<PeopleAccessContextValue>({
  access: defaultAccess,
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
      "people.delete": perms["people.delete"] === true,
      "service_times.manage": perms["service_times.manage"] === true,
      "bulletins.manage": perms["bulletins.manage"] === true,
      "groups.manage": perms["groups.manage"] === true,
      "groups.export": perms["groups.export"] === true,
    },
    entitlements: {
      "people.directory": ents["people.directory"] === true,
      "people.households": ents["people.households"] === true,
      "module.engagement": ents["module.engagement"] === true,
      "groups.basic": ents["groups.basic"] === true,
    },
    roles: {
      communityAdmin: roles.communityAdmin === true,
      orgOwner: roles.orgOwner === true,
      orgAdmin: roles.orgAdmin === true,
    },
    suspended: value.suspended === true,
  };
}

export function PeopleAccessProvider({ children }: { children: ReactNode }) {
  const { slug, version } = useCommunity();
  const [access, setAccess] = useState<PeopleAccess>(defaultAccess);
  const generation = useRef(0);

  const loadAccess = useCallback(
    async (communitySlug: string, isCurrent: () => boolean): Promise<void> => {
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
      } catch {
        if (!isCurrent()) {
          return;
        }
        setAccess(defaultAccess);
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
    void loadAccess(slug, () => generation.current === mine);
  }, [slug, version, loadAccess]);

  // Unmounting ends every request still open: each `isCurrent` compares against `generation`, so
  // an answer that arrives after the provider is gone sets no state.
  useEffect(() => {
    return () => {
      generation.current += 1;
    };
  }, []);

  return <PeopleAccessContext.Provider value={{ access }}>{children}</PeopleAccessContext.Provider>;
}
