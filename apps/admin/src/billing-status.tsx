import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
} from "react";

import { type BillingStatus, post } from "./api";
import { useCommunity } from "./community";

export type BillingStatusReadiness = "loading" | "ready" | "unavailable";

export type BillingStatusContextValue = {
  status: BillingStatus | null;
  readiness: BillingStatusReadiness;
  refresh: () => Promise<void>;
  returnMessage: string | null;
};

export const BillingStatusContext = createContext<BillingStatusContextValue>({
  status: null,
  readiness: "unavailable",
  refresh: async () => {},
  returnMessage: null,
});

export function useBillingStatus(): BillingStatusContextValue {
  return useContext(BillingStatusContext);
}

function isBillingStatus(value: unknown): value is BillingStatus {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  const candidate = value as Record<string, unknown>;
  return typeof candidate.state === "string";
}

function readAndStripBillingParam(): string | null {
  if (typeof window === "undefined") {
    return null;
  }
  try {
    const url = new URL(window.location.href);
    if (!url.searchParams.has("billing")) {
      return null;
    }
    const billing = url.searchParams.get("billing");
    url.searchParams.delete("billing");
    const nextSearch = url.searchParams.toString();
    const nextUrl = url.pathname + (nextSearch ? `?${nextSearch}` : "") + url.hash;
    window.history.replaceState(window.history.state, "", nextUrl);
    return billing;
  } catch {
    return null;
  }
}

type StoredStatus = {
  key: string;
  status: BillingStatus | null;
  readiness: "ready" | "unavailable";
};

export function BillingStatusProvider({ children }: { children: ReactNode }) {
  const { slug, version } = useCommunity();
  const [stored, setStored] = useState<StoredStatus | null>(null);
  const currentKey = `${slug ?? ""}|${version}`;
  const forCurrent = stored && stored.key === currentKey ? stored : null;
  const status = forCurrent?.status ?? null;
  const readiness: BillingStatusReadiness = !slug
    ? "unavailable"
    : forCurrent
      ? forCurrent.readiness
      : "loading";

  const [billingParam] = useState(() => readAndStripBillingParam());
  const [returnMessage, setReturnMessage] = useState<string | null>(() => {
    if (billingParam === "done") {
      return "Payment received, your plan will appear shortly";
    }
    if (billingParam === "cancelled") {
      return "Checkout was cancelled";
    }
    return null;
  });
  const slugRef = useRef(slug);
  const versionRef = useRef(version);
  const generation = useRef(0);
  const portalRefreshed = useRef(false);

  useEffect(() => {
    slugRef.current = slug;
    versionRef.current = version;
  }, [slug, version]);

  const loadStatus = useCallback(
    async (
      communitySlug: string,
      requestKey: string,
      isCurrent: () => boolean = () => true,
    ): Promise<void> => {
      const response = await post("/v1/billing/status", { communitySlug });
      if (!isCurrent()) {
        return;
      }
      if (response === "unavailable" || response.status !== 200) {
        if (!isCurrent()) {
          return;
        }
        setStored({ key: requestKey, status: null, readiness: "unavailable" });
        return;
      }
      try {
        const body: unknown = await response.json();
        if (!isCurrent()) {
          return;
        }
        if (isBillingStatus(body)) {
          setStored({ key: requestKey, status: body, readiness: "ready" });
        } else {
          setStored({ key: requestKey, status: null, readiness: "unavailable" });
        }
      } catch {
        if (!isCurrent()) {
          return;
        }
        setStored({ key: requestKey, status: null, readiness: "unavailable" });
      }
    },
    [],
  );

  const refresh = useCallback(async (): Promise<void> => {
    const currentSlug = slugRef.current;
    if (!currentSlug) {
      return;
    }
    const mine = generation.current;
    const reqKey = `${currentSlug}|${versionRef.current}`;
    await loadStatus(currentSlug, reqKey, () => generation.current === mine);
  }, [loadStatus]);

  // Unmounting ends every request still open: each `isCurrent` compares against `generation`, so
  // an answer that arrives after the provider is gone sets no state. In StrictMode the effects run
  // again right after this cleanup and take a fresh generation.
  useEffect(() => {
    return () => {
      generation.current += 1;
    };
  }, []);

  const lastCommunity = useRef<string | null>(null);

  useEffect(() => {
    const mine = ++generation.current;
    setStored(null);
    const key = `${slug ?? ""}|${version}`;
    // The first community arriving (the list is still loading on a fresh page) is not a switch: the
    // return message from Stripe stays.
    if (
      lastCommunity.current !== null &&
      !lastCommunity.current.startsWith("|") &&
      lastCommunity.current !== key
    ) {
      setReturnMessage(null);
    }
    lastCommunity.current = key;
    if (!slug) {
      return;
    }
    void loadStatus(slug, key, () => generation.current === mine);
  }, [slug, version, loadStatus]);

  // The five seconds start once there is a community to refresh: on a fresh page the list is still
  // loading, and the first community arriving would otherwise void the timer.
  const hasCommunity = Boolean(slug);

  useEffect(() => {
    if (billingParam === "done") {
      if (!hasCommunity) {
        return;
      }
      const mine = generation.current;
      const timer = setTimeout(async () => {
        const currentSlug = slugRef.current;
        if (!currentSlug || generation.current !== mine) {
          return;
        }
        const reqKey = `${currentSlug}|${versionRef.current}`;
        await loadStatus(currentSlug, reqKey, () => generation.current === mine);
        if (generation.current === mine) {
          setReturnMessage(null);
        }
      }, 5000);
      return () => clearTimeout(timer);
    }
    if (billingParam === "portal" && hasCommunity && !portalRefreshed.current) {
      portalRefreshed.current = true;
      void refresh();
    }
  }, [billingParam, hasCommunity, refresh, loadStatus]);

  return (
    <BillingStatusContext.Provider value={{ status, readiness, refresh, returnMessage }}>
      {children}
    </BillingStatusContext.Provider>
  );
}
