import { useSyncExternalStore } from "react";

// Communities this browser has been told are suspended, by slug. A write the service refused with
// 423 `community_suspended` puts one here; the capabilities answer clears it when it reports the
// community is no longer suspended. It holds slugs only: no reason, no person, nothing stored.
let suspended: ReadonlySet<string> = new Set();
const listeners = new Set<() => void>();

function publish(next: ReadonlySet<string>): void {
  suspended = next;
  for (const listener of listeners) {
    listener();
  }
}

export function markCommunitySuspended(slug: string): void {
  if (slug === "" || suspended.has(slug)) {
    return;
  }
  publish(new Set([...suspended, slug]));
}

export function clearCommunitySuspended(slug: string): void {
  if (!suspended.has(slug)) {
    return;
  }
  const next = new Set(suspended);
  next.delete(slug);
  publish(next);
}

export function isCommunitySuspendedHere(slug: string): boolean {
  return suspended.has(slug);
}

export function resetSuspendedCommunities(): void {
  if (suspended.size > 0) {
    publish(new Set());
  }
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useCommunitySuspendedHere(slug: string): boolean {
  return useSyncExternalStore(
    subscribe,
    () => suspended.has(slug),
    () => false,
  );
}
