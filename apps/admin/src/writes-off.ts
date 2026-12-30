import { useCallback, useEffect, useLayoutEffect, useRef } from "react";

import { useBillingStatus } from "./billing-status";
import { useCommunity } from "./community";
import { usePeopleAccess } from "./people-access";
import { useCommunitySuspendedHere } from "./suspended-communities";

// One rule for every button that changes something: while the community is suspended, or billing
// makes it read-only, the button is not offered, and a write that was refused for either reason
// says so instead of asking the person to try again. The service refuses the write itself; this is
// the screen not promising otherwise.

export const SUSPENDED_REFUSAL = "This community is suspended, so nothing was changed.";
export const READ_ONLY_REFUSAL = "Your subscription is read-only, so nothing was changed.";

/** The words for a write refused because the community is suspended or read-only, or null. */
export function refusalText(status: number | undefined): string | null {
  if (status === 423) {
    return SUSPENDED_REFUSAL;
  }
  return status === 402 ? READ_ONLY_REFUSAL : null;
}

// A button that is taken away takes keyboard focus with it, to nowhere. The page title gets it.
function useFocusKept(writesOff: boolean): void {
  const held = useRef<Element | null>(null);
  useEffect(() => {
    const note = (event: FocusEvent) => {
      held.current = event.target instanceof Element ? event.target : null;
    };
    document.addEventListener("focusin", note);
    return () => {
      document.removeEventListener("focusin", note);
    };
  }, []);
  useLayoutEffect(() => {
    if (!writesOff) {
      return;
    }
    const rescue = () => {
      if (
        held.current !== null &&
        !held.current.isConnected &&
        document.activeElement === document.body
      ) {
        held.current = null;
        document.querySelector<HTMLElement>("h1")?.focus();
      }
    };
    rescue();
    // A dialog that closes after the refusal takes its button away later than this render.
    const observer = new MutationObserver(rescue);
    observer.observe(document.body, { childList: true, subtree: true });
    return () => {
      observer.disconnect();
    };
  }, [writesOff]);
}

export function useWritesOff() {
  const { slug } = useCommunity();
  const { access } = usePeopleAccess();
  const refusedHere = useCommunitySuspendedHere(slug);
  const { status, refresh } = useBillingStatus();
  const readOnly = status?.state === "none" || status?.state === "read_only";
  const writesOff = readOnly || access.suspended === true || refusedHere;
  useFocusKept(writesOff);

  /** The words for a refused write; a 402 reads billing again, so the screen catches up. */
  const refused = useCallback(
    (outcome: { readonly kind?: string; readonly status?: number }): string | null => {
      if (outcome.status === 402) {
        void refresh();
      }
      return refusalText(outcome.status);
    },
    [refresh],
  );

  return { readOnly, writesOff, refused };
}
