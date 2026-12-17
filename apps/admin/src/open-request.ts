import { useEffect, useMemo, useRef } from "react";
import { useLocation, useNavigate } from "react-router";

// The Dashboard asks a screen to open one of its records, or to start a new one, by navigation
// state: `{ open: "<uuid>" }` or `{ create: true }`. Anything else in the state is ignored and left
// where it is. A request is read once: the screen acts on it (or not) and then the state is cleared
// with a replace navigation, so a reload, Back or Forward never repeats it.

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type OpenRequest =
  { readonly kind: "open"; readonly id: string } | { readonly kind: "create" };

/** The request the navigation state holds, or null when it holds none. */
export function parseOpenRequest(state: unknown): OpenRequest | null {
  if (typeof state !== "object" || state === null || Array.isArray(state)) {
    return null;
  }
  const record = state as Record<string, unknown>;
  const hasOpen = "open" in record;
  const hasCreate = "create" in record;
  // Exactly one of the two keys: both, or neither, is not a request.
  if (hasOpen === hasCreate) {
    return null;
  }
  if (hasOpen) {
    const id = record.open;
    return typeof id === "string" && UUID.test(id) ? { kind: "open", id } : null;
  }
  return record.create === true ? { kind: "create" } : null;
}

/**
 * Hands a request from the navigation state to the screen once, when the screen is ready.
 *
 * - `ready`: a community is chosen and the permissions have loaded (or failed to; see the context).
 * - `communityKey`: the community in view, "" until one is chosen. The key from the render that
 *   first saw the request is remembered; if it has changed by the time `ready` is true, the request
 *   is dropped without calling `act`. An empty key is not a change.
 * - `act`: the screen's own handler. It checks the screen's entitlement and permission itself.
 *
 * Either way, once ready, the state is cleared with a replace navigation to the same address.
 */
export function useOpenRequest({
  ready,
  communityKey,
  act,
}: {
  readonly ready: boolean;
  readonly communityKey: string;
  readonly act: (request: OpenRequest) => void;
}): void {
  const location = useLocation();
  const navigate = useNavigate();
  const request = useMemo(() => parseOpenRequest(location.state), [location.state]);
  const { key, pathname, search, hash } = location;

  // The latest `act`, so the screen's closures are current without making `act` a dependency.
  const actRef = useRef(act);
  actRef.current = act;
  // The community the request was first seen in, for the request with this location key.
  const seen = useRef<{ readonly key: string; community: string } | null>(null);
  // The location key the request was already handed on for: one act per request.
  const handled = useRef<string | null>(null);

  useEffect(() => {
    if (request === null) {
      return;
    }
    let first = seen.current;
    if (first === null || first.key !== key) {
      first = { key, community: communityKey };
      seen.current = first;
    } else if (first.community === "") {
      first.community = communityKey;
    }
    if (!ready || handled.current === key) {
      return;
    }
    handled.current = key;
    const changed =
      first.community !== "" && communityKey !== "" && communityKey !== first.community;
    if (!changed) {
      actRef.current(request);
    }
    void navigate({ pathname, search, hash }, { replace: true, state: null });
  }, [request, ready, communityKey, key, pathname, search, hash, navigate]);
}
