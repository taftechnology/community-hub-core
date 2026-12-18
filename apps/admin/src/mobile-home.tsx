import type {
  MobileHomeGetResponse,
  MobileHomeSaveResponse,
} from "@community-hub/contracts/mobile-home";
import { Alert, Button, ConfirmDialog, Panel, Tabs } from "@community-hub/ui";
import { useCallback, useEffect, useState } from "react";
import { useBlocker } from "react-router";

import { useCommunity } from "./community";
import { getMobileHome } from "./mobile-home-api";
import { MOBILE_TEXT } from "./mobile-home-model";
import { LatestTab } from "./mobile-home-latest";
import { NavigationTab } from "./mobile-home-navigation";
import { ScreensTab } from "./mobile-home-screens";
import { usePeopleAccess } from "./people-access";
import { ScreenTitle } from "./screen-title";

// Settings -> Mobile app: what the Parish Hub app shows for this community. Three tabs, each saved
// on its own; one version number on the stored home stops a stale save on any of them. The page is
// for a person holding settings.manage. A community whose plan lacks the app sees the plan message
// and no form.

export type TabKey = "latest" | "screens" | "navigation";

const TAB_ITEMS: { value: TabKey; label: string }[] = [
  { value: "latest", label: "Latest Updates" },
  { value: "screens", label: "Screens" },
  { value: "navigation", label: "Navigation" },
];

type Screen =
  | { readonly kind: "loading" }
  | { readonly kind: "failed" }
  | { readonly kind: "plan" }
  | { readonly kind: "forbidden" }
  | { readonly kind: "ready"; readonly home: MobileHomeGetResponse };

export function MobileHomePage() {
  const { slug, version } = useCommunity();
  const { access } = usePeopleAccess();
  const allowed = access.permissions["settings.manage"] === true;
  const [screen, setScreen] = useState<Screen>({ kind: "loading" });
  const [reloads, setReloads] = useState(0);
  const [tab, setTab] = useState<TabKey>("latest");
  const [wanted, setWanted] = useState<TabKey | null>(null);
  const [dirty, setDirty] = useState(false);
  const blocker = useBlocker(dirty);

  useEffect(() => {
    if (!allowed || !slug) {
      return undefined;
    }
    let current = true;
    setScreen({ kind: "loading" });
    setDirty(false);
    void getMobileHome(slug).then((outcome) => {
      if (!current) {
        return;
      }
      if (outcome.kind === "ok") {
        setScreen({ kind: "ready", home: outcome.data });
      } else if (outcome.kind === "plan") {
        setScreen({ kind: "plan" });
      } else if (outcome.kind === "forbidden") {
        setScreen({ kind: "forbidden" });
      } else {
        setScreen({ kind: "failed" });
      }
    });
    return () => {
      current = false;
    };
  }, [allowed, slug, version, reloads]);

  // Closing the tab or reloading with unsaved changes asks first. Moving inside the app does too,
  // through the blocker.
  useEffect(() => {
    if (!dirty) {
      return undefined;
    }
    const warn = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = "";
    };
    window.addEventListener("beforeunload", warn);
    return () => {
      window.removeEventListener("beforeunload", warn);
    };
  }, [dirty]);

  const onSaved = useCallback((saved: MobileHomeSaveResponse) => {
    setScreen((previous) =>
      previous.kind === "ready"
        ? { kind: "ready", home: { ...previous.home, ...saved } }
        : previous,
    );
  }, []);
  const onReload = useCallback(() => {
    setReloads((n) => n + 1);
  }, []);

  function requestTab(next: string) {
    const key = next as TabKey;
    if (key === tab) {
      return;
    }
    if (dirty) {
      setWanted(key);
    } else {
      setTab(key);
    }
  }

  if (!allowed || !slug) {
    return (
      <>
        <ScreenTitle>{MOBILE_TEXT.title}</ScreenTitle>
        <Panel>
          <p className="m-0">{MOBILE_TEXT.noAccess}</p>
        </Panel>
      </>
    );
  }

  return (
    <>
      <ScreenTitle>{MOBILE_TEXT.title}</ScreenTitle>
      {screen.kind === "loading" && <p role="status">{MOBILE_TEXT.loading}</p>}
      {screen.kind === "failed" && (
        <Panel>
          <div className="grid gap-3">
            <Alert live="polite" variant="destructive">
              {MOBILE_TEXT.loadFailed}
            </Alert>
            <div>
              <Button type="button" onClick={onReload}>
                {MOBILE_TEXT.tryAgain}
              </Button>
            </div>
          </div>
        </Panel>
      )}
      {screen.kind === "forbidden" && (
        <Panel>
          <p className="m-0">{MOBILE_TEXT.noAccess}</p>
        </Panel>
      )}
      {screen.kind === "plan" && (
        <Panel title={MOBILE_TEXT.noPlan} level={2}>
          <p className="m-0 text-muted-foreground">{MOBILE_TEXT.noPlanHelp}</p>
        </Panel>
      )}
      {screen.kind === "ready" && (
        <div className="grid gap-4">
          <Tabs
            label="Mobile app sections"
            items={TAB_ITEMS}
            value={tab}
            onValueChange={requestTab}
          />
          {tab === "latest" && (
            <LatestTab
              slug={slug}
              home={screen.home}
              onSaved={onSaved}
              onReload={onReload}
              onDirtyChange={setDirty}
            />
          )}
          {tab === "screens" && (
            <ScreensTab
              slug={slug}
              home={screen.home}
              onSaved={onSaved}
              onReload={onReload}
              onDirtyChange={setDirty}
            />
          )}
          {tab === "navigation" && (
            <NavigationTab
              slug={slug}
              home={screen.home}
              onSaved={onSaved}
              onReload={onReload}
              onDirtyChange={setDirty}
            />
          )}
        </div>
      )}
      <ConfirmDialog
        open={wanted !== null || blocker.state === "blocked"}
        onOpenChange={(open) => {
          if (!open) {
            setWanted(null);
            if (blocker.state === "blocked") {
              blocker.reset();
            }
          }
        }}
        title={MOBILE_TEXT.leaveTitle}
        description={MOBILE_TEXT.leaveBody}
        confirmLabel={MOBILE_TEXT.leaveConfirm}
        cancelLabel={MOBILE_TEXT.stay}
        tone="danger"
        onConfirm={() => {
          if (wanted !== null) {
            setDirty(false);
            setTab(wanted);
            setWanted(null);
          } else if (blocker.state === "blocked") {
            blocker.proceed();
          }
        }}
      />
    </>
  );
}
