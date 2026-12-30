import { catalogueEntry } from "@community-hub/contracts/entitlements";
import { Alert, Panel, StatusBadge, Switch } from "@community-hub/ui";
import { useEffect, useRef, useState } from "react";
import { Link } from "react-router";

import { post } from "./api";
import { useBillingStatus } from "./billing-status";
import { useCommunity } from "./community";
import { directoryOrigins, readAccessToken } from "./directory";
import { ScreenTitle } from "./screen-title";
import { useWritesOff } from "./writes-off";

type ModuleKey = {
  key: string;
  enabled: boolean;
};

type Notice = "forbidden" | "rejected" | "unavailable";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function readModules(value: unknown): { keys: ModuleKey[]; canManage: boolean } | undefined {
  if (!isRecord(value) || !Array.isArray(value.keys)) {
    return undefined;
  }
  return {
    keys: value.keys.flatMap((item) => {
      if (!isRecord(item) || typeof item.key !== "string" || typeof item.enabled !== "boolean") {
        return [];
      }
      return [{ key: item.key, enabled: item.enabled }];
    }),
    canManage: value.canManage === true,
  };
}

type Outcome = "ok" | Notice | "signed-out" | "payment-required";

function outcomeOf(response: Response | "unavailable"): Outcome {
  if (response === "unavailable") {
    return "unavailable";
  }
  if (response.status === 401) {
    return "signed-out";
  }
  if (response.status === 402) {
    return "payment-required";
  }
  if (response.status === 403) {
    return "forbidden";
  }
  if (response.status === 400) {
    return "rejected";
  }
  if (response.status === 200) {
    return "ok";
  }
  return "unavailable";
}

export function ModuleTogglesPage() {
  const [token, setToken] = useState(() => readAccessToken());
  const { slug, version } = useCommunity();
  const { readiness } = useBillingStatus();
  const { readOnly, writesOff, refused } = useWritesOff();
  const [readOnlyBlocked, setReadOnlyBlocked] = useState(false);
  const [modules, setModules] = useState<ModuleKey[] | undefined>(undefined);
  const [canManage, setCanManage] = useState(false);
  const [notice, setNotice] = useState<Notice | undefined>(undefined);
  const [refusal, setRefusal] = useState<string | null>(null);
  const origins = directoryOrigins();
  const generation = useRef(0);

  const isReadOnly = readOnly || readOnlyBlocked;
  const hideWrites = readiness === "loading" || writesOff || readOnlyBlocked;

  function show(outcome: Notice | "signed-out"): void {
    if (outcome === "signed-out") {
      setToken(null);
      setModules(undefined);
      return;
    }
    setNotice(outcome);
  }

  async function load(communitySlug: string, isCurrent: () => boolean = () => true): Promise<void> {
    const response = await post("/v1/entitlements/list", { communitySlug });
    if (!isCurrent()) {
      return;
    }
    const outcome = outcomeOf(response);
    if (outcome !== "ok" || response === "unavailable") {
      if (!isCurrent()) {
        return;
      }
      show(outcome === "ok" || outcome === "payment-required" ? "unavailable" : outcome);
      return;
    }
    try {
      const body: unknown = await response.json();
      if (!isCurrent()) {
        return;
      }
      const parsed = readModules(body);
      if (parsed === undefined) {
        setNotice("unavailable");
        return;
      }
      setNotice(undefined);
      setModules(parsed.keys);
      setCanManage(parsed.canManage);
    } catch {
      if (!isCurrent()) {
        return;
      }
      setNotice("unavailable");
    }
  }

  useEffect(() => {
    const mine = ++generation.current;
    setModules(undefined);
    setCanManage(false);
    setNotice(undefined);
    setRefusal(null);
    setReadOnlyBlocked(false);
    if (slug) {
      void load(slug, () => generation.current === mine);
    }
  }, [slug, version]);

  async function turn(key: string, enabled: boolean): Promise<void> {
    const mine = generation.current;
    const response = await post("/v1/entitlements/toggle", {
      communitySlug: slug,
      key,
      enabled,
    });
    if (generation.current !== mine) {
      return;
    }
    const words = response === "unavailable" ? null : refused(response);
    if (words !== null && response !== "unavailable") {
      if (response.status === 402) {
        setReadOnlyBlocked(true);
      }
      setNotice(undefined);
      setRefusal(words);
      return;
    }
    const outcome = outcomeOf(response);
    if (outcome !== "ok") {
      // A 402 was answered above.
      show(outcome === "payment-required" ? "unavailable" : outcome);
      return;
    }
    setNotice(undefined);
    setRefusal(null);
    setModules((current) => current?.map((row) => (row.key === key ? { key, enabled } : row)));
  }

  if (origins === undefined) {
    return (
      <>
        <ScreenTitle>Module Toggles</ScreenTitle>
        <p>Directory unavailable</p>
      </>
    );
  }

  if (token === null) {
    return (
      <>
        <ScreenTitle>Module Toggles</ScreenTitle>
        <p>Sign in required</p>
        <Link to="/sign-in">Sign in</Link>
      </>
    );
  }

  return (
    <>
      <ScreenTitle>Module Toggles</ScreenTitle>
      {isReadOnly ? (
        <Alert live="polite">
          <span>Read-only until billing is settled</span>{" "}
          <Link to="/settings/general">General Settings</Link>
        </Alert>
      ) : null}
      {refusal === null ? null : <Alert variant="destructive">{refusal}</Alert>}
      {notice === "forbidden" ? <p>You cannot manage modules</p> : null}
      {notice === "rejected" ? <p>That change was rejected</p> : null}
      {notice === "unavailable" ? <p>Directory unavailable</p> : null}
      {modules === undefined ? null : modules.length === 0 ? (
        <p>No modules are allocated.</p>
      ) : (
        <Panel>
          <ul>
            {modules.map((row) => {
              const known = catalogueEntry(row.key);
              const name = known?.name ?? row.key;
              const descriptionId = `module-description-${row.key}`;
              return (
                <li key={row.key}>
                  {canManage && !hideWrites ? (
                    <Switch
                      label={name}
                      checked={row.enabled}
                      aria-describedby={known ? descriptionId : undefined}
                      onChange={(event) => {
                        void turn(row.key, event.target.checked);
                      }}
                    />
                  ) : (
                    // The switch is gone, so its setting is said in words.
                    <>
                      {name}{" "}
                      <StatusBadge tone={row.enabled ? "success" : "neutral"}>
                        {row.enabled ? "On" : "Off"}
                      </StatusBadge>
                    </>
                  )}
                  {known ? <p id={descriptionId}>{known.description}</p> : null}
                </li>
              );
            })}
          </ul>
        </Panel>
      )}
    </>
  );
}
