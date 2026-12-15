import { Alert, Button, CommunitySwitcher } from "@community-hub/ui";
import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
} from "react";
import { useNavigate } from "react-router";

import { endSession as endSessionEverywhere, onSessionEnded, post } from "./api";
import { isSupportSession } from "./support-session";
import { clearAccessToken, clearSignOutHandle, readAccessToken } from "./directory";
import { ScreenTitle, useScreenTitleContext } from "./screen-title";
import { signOut } from "./sign-out";

// The browser keeps the id of the community last chosen on this device. A value written before
// communities were listed is a slug, which is never an id in the list, so it is not used.
const COMMUNITY_STORAGE_KEY = "community-hub.community";
const LIST_PATH = "/v1/access/communities/list";

export type CommunityItem = { id: string; slug: string; label: string };

// signed-out: no access token, so there is nothing to list and the shell shows what it always did.
// loading, ready, empty, error: the list call is in flight, answered with some communities, with
// none, or failed.
export type CommunityStatus = "signed-out" | "loading" | "ready" | "empty" | "error";

type CommunityContextValue = {
  slug: string;
  label: string;
  communityId: string;
  communities: readonly CommunityItem[];
  status: CommunityStatus;
  // Why the status is `signed-out`: "ended" when a session that was in use stopped being accepted,
  // nothing when there never was one in this tab.
  reason?: "ended";
  version: number;
  // Chooses a listed community by id; an id that is not listed does nothing.
  select: (id: string) => void;
  // Chooses a listed community by slug; a slug that is not listed does nothing.
  setSlug: (slug: string) => void;
  // Asks for the list again. The answer replaces the list; the selection stays when it is still
  // listed. With a slug, that listed community is chosen once the answer is in (a community the
  // user has just joined), stored like any other choice.
  reload: (chooseSlug?: string) => Promise<void>;
  // After a sign-in: the token is new, so the list is asked for again and the screens reload.
  refresh: () => void;
};

export const CommunityContext = createContext<CommunityContextValue>({
  slug: "",
  label: "",
  communityId: "",
  communities: [],
  status: "ready",
  version: 0,
  select: () => {},
  setSlug: () => {},
  reload: async () => {},
  refresh: () => {},
});

export function useCommunity(): CommunityContextValue {
  return useContext(CommunityContext);
}

function readStoredId(): string {
  try {
    const value = sessionStorage.getItem(COMMUNITY_STORAGE_KEY);
    return typeof value === "string" ? value : "";
  } catch {
    return "";
  }
}

function storeId(id: string): void {
  try {
    sessionStorage.setItem(COMMUNITY_STORAGE_KEY, id);
  } catch {
    // Throwing sessionStorage means no crash
  }
}

function hasToken(): boolean {
  try {
    return readAccessToken() !== null;
  } catch {
    return false;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function readCommunities(value: unknown): CommunityItem[] | undefined {
  if (!isRecord(value) || !Array.isArray(value.communities)) {
    return undefined;
  }
  const items: CommunityItem[] = [];
  for (const entry of value.communities as unknown[]) {
    if (
      !isRecord(entry) ||
      typeof entry.id !== "string" ||
      entry.id === "" ||
      typeof entry.slug !== "string" ||
      entry.slug === "" ||
      typeof entry.label !== "string"
    ) {
      return undefined;
    }
    items.push({
      id: entry.id,
      slug: entry.slug,
      label: entry.label === "" ? entry.slug : entry.label,
    });
  }
  return items;
}

export function CommunityProvider({ children }: { children: ReactNode }) {
  const [status, setStatus] = useState<CommunityStatus>(() =>
    hasToken() ? "loading" : "signed-out",
  );
  const [reason, setReason] = useState<"ended" | undefined>(undefined);
  const [communities, setCommunities] = useState<readonly CommunityItem[]>([]);
  const [selectedId, setSelectedId] = useState("");
  const [version, setVersion] = useState(0);
  const generation = useRef(0);
  const selectedRef = useRef("");
  const started = useRef(false);

  const choose = useCallback((id: string) => {
    selectedRef.current = id;
    setSelectedId(id);
  }, []);

  // A data call was answered 401 while a session was in use: the tab's token and sign-out handle go
  // (no server call, the session has already ended) and the shell becomes signed out with the reason,
  // so the guard sends the person to sign in. A list call still in flight is made out of date.
  const endSession = useCallback(() => {
    generation.current += 1;
    clearAccessToken();
    clearSignOutHandle();
    setReason("ended");
    setStatus("signed-out");
    setCommunities([]);
    choose("");
  }, [choose]);

  useEffect(() => onSessionEnded(endSession), [endSession]);

  // Every answer is checked against the call that is current now: a newer call, or a sign-out,
  // makes an older answer (its status, its body, or its failure) a no-op.
  const reload = useCallback(
    async (chooseSlug?: string): Promise<void> => {
      const mine = ++generation.current;
      const isCurrent = () => generation.current === mine;
      if (!hasToken()) {
        setStatus("signed-out");
        setCommunities([]);
        choose("");
        return;
      }
      setReason(undefined);
      setStatus((previous) =>
        previous === "ready" || previous === "empty" ? previous : "loading",
      );
      // The 401 of this call is handled below, once it is known that the answer is still current.
      const response = await post(LIST_PATH, {}, { announce: false });
      if (!isCurrent()) {
        return;
      }
      if (response === "unavailable") {
        setStatus("error");
        return;
      }
      if (response.status === 401) {
        // An admin session ends with its own notice, never the staff sign-in redirect.
        if (isSupportSession()) {
          endSessionEverywhere();
          return;
        }
        endSession();
        return;
      }
      if (response.status !== 200) {
        setStatus("error");
        return;
      }
      try {
        const body: unknown = await response.json();
        if (!isCurrent()) {
          return;
        }
        const listed = readCommunities(body);
        if (listed === undefined) {
          setStatus("error");
          return;
        }
        const stored = readStoredId();
        const first = listed[0];
        const keep = listed.find((item) => item.id === selectedRef.current);
        const asked =
          chooseSlug === undefined ? undefined : listed.find((item) => item.slug === chooseSlug);
        const chosen = asked ?? keep ?? listed.find((item) => item.id === stored) ?? first;
        setCommunities(listed);
        choose(chosen?.id ?? "");
        if (asked !== undefined) {
          storeId(asked.id);
          setVersion((v) => v + 1);
        }
        setStatus(listed.length === 0 ? "empty" : "ready");
      } catch {
        if (!isCurrent()) {
          return;
        }
        setStatus("error");
      }
    },
    [choose, endSession],
  );

  useEffect(() => {
    // One list call per provider, also when React runs this effect twice in development.
    if (started.current) {
      return;
    }
    started.current = true;
    void reload();
  }, [reload]);

  function select(id: string): void {
    if (!communities.some((item) => item.id === id)) {
      return;
    }
    choose(id);
    setVersion((v) => v + 1);
    storeId(id);
  }

  function setSlug(nextSlug: string): void {
    const found = communities.find((item) => item.slug === nextSlug);
    if (found !== undefined) {
      select(found.id);
    }
  }

  function refresh(): void {
    setVersion((v) => v + 1);
    void reload();
  }

  const selected = communities.find((item) => item.id === selectedId);

  return (
    <CommunityContext.Provider
      value={{
        slug: selected?.slug ?? "",
        label: selected?.label ?? "",
        communityId: selected?.id ?? "",
        communities,
        status,
        ...(reason === undefined ? {} : { reason }),
        version,
        select,
        setSlug,
        reload,
        refresh,
      }}
    >
      {children}
    </CommunityContext.Provider>
  );
}

// The switcher for the sidebar and the drawer. Switching returns to the Dashboard, so no screen
// keeps another community's rows. It shows only when the user has more than one community.
// onSwitched lets the drawer close, as it does after a nav link.
export function CommunityMenu({ onSwitched }: { onSwitched?: () => void }) {
  const { communities, communityId, select } = useCommunity();
  const navigate = useNavigate();

  return (
    <CommunitySwitcher
      communities={communities.map(({ id, label }) => ({ id, label }))}
      currentId={communityId}
      onChange={(id) => {
        if (id === communityId) {
          return;
        }
        select(id);
        onSwitched?.();
        void navigate("/");
      }}
    />
  );
}

// What the content area shows until there is a community to work in: the list is loading, it came
// back empty, or it could not be loaded. Null when a community is ready.
export function CommunityStateScreen(): ReactNode {
  const { status, reload } = useCommunity();
  const titleContext = useScreenTitleContext();
  const retryRef = useRef<HTMLButtonElement | null>(null);
  // Set when Try again is pressed: the button is replaced by the loading text while the call is in
  // flight, so focus is put back (or moved on) when the answer is in.
  const retried = useRef(false);

  useEffect(() => {
    if (!retried.current) {
      return;
    }
    if (status === "error") {
      retried.current = false;
      retryRef.current?.focus();
    } else if (status === "empty") {
      retried.current = false;
      titleContext?.titleRef.current?.focus();
    }
  }, [status, titleContext]);

  // When the retry finds communities this screen goes away while it is still waiting for the
  // answer: focus moves to the title, as after a route change.
  useEffect(() => {
    return () => {
      if (retried.current) {
        retried.current = false;
        titleContext?.titleRef.current?.focus();
      }
    };
  }, [titleContext]);

  if (status === "loading") {
    return <p role="status">Loading your communities…</p>;
  }
  if (status === "empty") {
    return (
      <>
        <ScreenTitle>Your communities</ScreenTitle>
        <p>
          Your account is not part of any community yet. Ask your community&apos;s administrator to
          invite you.
        </p>
        <SignOutButton />
      </>
    );
  }
  if (status === "error") {
    return (
      <>
        <ScreenTitle>Your communities</ScreenTitle>
        <Alert>We could not load your communities. Try again.</Alert>
        <div className="flex gap-2">
          <Button
            ref={retryRef}
            type="button"
            onClick={() => {
              retried.current = true;
              void reload();
            }}
          >
            Try again
          </Button>
          <SignOutButton />
        </div>
      </>
    );
  }
  return null;
}

function SignOutButton() {
  const signingOut = useRef(false);
  return (
    <Button
      type="button"
      variant="outline"
      onClick={() => {
        if (signingOut.current) {
          return;
        }
        signingOut.current = true;
        void signOut().finally(() => {
          signingOut.current = false;
        });
      }}
    >
      Sign out
    </Button>
  );
}
