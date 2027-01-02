import {
  Alert,
  Button,
  DescriptionList,
  type DescriptionListItem,
  Panel,
  StatusBadge,
  type StatusBadgeTone,
} from "@community-hub/ui";
import { useEffect, useRef, useState } from "react";

import {
  type BillingPlan,
  type BillingPlansResponse,
  type BillingState,
  type BillingUrlResponse,
  post,
} from "./api";
import {
  plansPausedLine,
  priceChangeLine,
  specialPricingLine,
  timestampDateText,
} from "./billing-price-lines";
import { useBillingStatus } from "./billing-status";
import { CommunityInfoPanel } from "./community-info-panel";
import { useCommunity } from "./community";
import { planLabels } from "./labels";
import { ScreenTitle } from "./screen-title";

const STATE_WORDS: Record<BillingState, string> = {
  invoiced: "Invoiced",
  none: "No active subscription",
  ok: "Active",
  retrying: "Payment retrying",
  grace: "In grace period",
  read_only: "Read-only",
};

const STATE_TONES: Record<BillingState, StatusBadgeTone> = {
  invoiced: "neutral",
  none: "neutral",
  ok: "success",
  retrying: "warning",
  grace: "warning",
  read_only: "danger",
};

// The reason in a 409 body from checkout, or null for an empty or unrecognised body.
async function conflictReason(
  response: Response,
): Promise<"checkout_open" | "checkout_busy" | null> {
  try {
    const body: unknown = await response.clone().json();
    if (typeof body === "object" && body !== null && "error" in body) {
      const reason = (body as { error: unknown }).error;
      if (reason === "checkout_open" || reason === "checkout_busy") {
        return reason;
      }
    }
  } catch {
    // An empty body is not JSON.
  }
  return null;
}

export function GeneralSettingsPage() {
  const { slug, version } = useCommunity();
  const { status, refresh } = useBillingStatus();
  const statusRef = useRef(status);
  statusRef.current = status;
  const generation = useRef(0);
  const lastCommunityKey = useRef<string | null>(null);
  const lastPlansKey = useRef<string | null>(null);

  const [plans, setPlans] = useState<BillingPlan[] | undefined>(undefined);
  const [contactSupport, setContactSupport] = useState(false);
  const [offerPortal, setOfferPortal] = useState(false);
  const [hidePortal, setHidePortal] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);

  useEffect(() => {
    const communityKey = `${slug ?? ""}|${version}`;
    if (lastCommunityKey.current !== communityKey) {
      lastCommunityKey.current = communityKey;
      generation.current++;
      setPlans(undefined);
      setContactSupport(false);
      setOfferPortal(false);
      setHidePortal(false);
      setNotice(null);
    }
  }, [slug, version]);

  useEffect(() => {
    if (!slug || !status || !status.canManage) {
      return;
    }
    const shouldLoadPlans =
      status.state === "none" || (status.state === "read_only" && !status.grace_until);
    if (!shouldLoadPlans) {
      return;
    }

    const plansKey = `${slug}|${version}|${status.state}|${status.grace_until ?? ""}`;
    if (lastPlansKey.current === plansKey) {
      return;
    }
    lastPlansKey.current = plansKey;

    const mine = generation.current;
    async function fetchPlans() {
      const response = await post("/v1/billing/plans", { communitySlug: slug });
      if (generation.current !== mine) {
        return;
      }
      if (response === "unavailable") {
        setNotice("Billing is unavailable, try again shortly");
        return;
      }
      if (response.status === 422) {
        setNotice("This plan is not available yet");
        return;
      }
      if (response.status === 503) {
        setNotice("Billing is unavailable, try again shortly");
        return;
      }
      if (response.status !== 200) {
        setNotice("Billing is unavailable, try again shortly");
        return;
      }
      try {
        const body: unknown = await response.json();
        if (generation.current !== mine) {
          return;
        }
        if (
          typeof body === "object" &&
          body !== null &&
          "plans" in body &&
          Array.isArray((body as BillingPlansResponse).plans)
        ) {
          setPlans((body as BillingPlansResponse).plans);
        } else {
          setNotice("Billing is unavailable, try again shortly");
        }
      } catch {
        if (generation.current === mine) {
          setNotice("Billing is unavailable, try again shortly");
        }
      }
    }

    void fetchPlans();
  }, [slug, version, status?.state, status?.canManage, status?.grace_until]);

  async function handleCheckout(planKey: string) {
    if (!slug) {
      return;
    }
    const mine = generation.current;
    const response = await post("/v1/billing/checkout", {
      communitySlug: slug,
      planKey,
    });
    if (generation.current !== mine) {
      return;
    }
    if (response === "unavailable") {
      setNotice("Billing is unavailable, try again shortly");
      return;
    }
    if (response.status === 409) {
      // A body names a sign-up that is open or just finished. An empty 409 is today's conflict.
      const reason = await conflictReason(response);
      if (generation.current !== mine) {
        return;
      }
      if (reason === "checkout_open") {
        setNotice("Your sign-up has just finished. Reload the page.");
        return;
      }
      if (reason === "checkout_busy") {
        setNotice("A sign-up is already in progress. Wait a minute and try again.");
        return;
      }
      const current = statusRef.current;
      if (current?.state === "none") {
        setOfferPortal(true);
        return;
      }
      if (current?.state === "read_only" && !current?.grace_until) {
        setContactSupport(true);
        return;
      }
      await refresh();
      return;
    }
    if (response.status === 422) {
      setNotice("This plan is not available yet");
      return;
    }
    if (response.status === 503) {
      setNotice("Billing is unavailable, try again shortly");
      return;
    }
    if (response.status !== 200) {
      setNotice("Billing is unavailable, try again shortly");
      return;
    }
    try {
      const body: unknown = await response.json();
      if (generation.current !== mine) {
        return;
      }
      if (
        typeof body === "object" &&
        body !== null &&
        "url" in body &&
        typeof (body as BillingUrlResponse).url === "string"
      ) {
        const url = (body as BillingUrlResponse).url;
        if (typeof window.location.assign === "function") {
          window.location.assign(url);
        } else {
          window.location.href = url;
        }
      } else {
        setNotice("Billing is unavailable, try again shortly");
      }
    } catch {
      if (generation.current === mine) {
        setNotice("Billing is unavailable, try again shortly");
      }
    }
  }

  async function handlePortal() {
    if (!slug) {
      return;
    }
    const mine = generation.current;
    const response = await post("/v1/billing/portal", {
      communitySlug: slug,
    });
    if (generation.current !== mine) {
      return;
    }
    if (response === "unavailable") {
      setNotice("Billing is unavailable, try again shortly");
      return;
    }
    if (response.status === 409) {
      setHidePortal(true);
      setOfferPortal(false);
      await refresh();
      return;
    }
    if (response.status === 422) {
      setNotice("This plan is not available yet");
      return;
    }
    if (response.status === 503) {
      setNotice("Billing is unavailable, try again shortly");
      return;
    }
    if (response.status !== 200) {
      setNotice("Billing is unavailable, try again shortly");
      return;
    }
    try {
      const body: unknown = await response.json();
      if (generation.current !== mine) {
        return;
      }
      if (
        typeof body === "object" &&
        body !== null &&
        "url" in body &&
        typeof (body as BillingUrlResponse).url === "string"
      ) {
        const url = (body as BillingUrlResponse).url;
        if (typeof window.location.assign === "function") {
          window.location.assign(url);
        } else {
          window.location.href = url;
        }
      } else {
        setNotice("Billing is unavailable, try again shortly");
      }
    } catch {
      if (generation.current === mine) {
        setNotice("Billing is unavailable, try again shortly");
      }
    }
  }

  const showPortalButton =
    status?.canManage &&
    (status.state === "ok" ||
      status.state === "retrying" ||
      status.state === "grace" ||
      status.state === "read_only") &&
    !hidePortal;

  const showPlanList =
    status?.canManage &&
    (status.state === "none" || (status.state === "read_only" && !status.grace_until));

  const billingItems: DescriptionListItem[] = status?.canView
    ? [
        {
          term: "State",
          value: (
            <StatusBadge tone={STATE_TONES[status.state] ?? "neutral"}>
              {STATE_WORDS[status.state] ?? status.state}
            </StatusBadge>
          ),
        },
        ...(status.planKey
          ? [{ term: "Plan", value: planLabels[status.planKey] ?? status.planKey }]
          : []),
        ...(status.quantity != null ? [{ term: "Quantity", value: status.quantity }] : []),
        ...(status.current_period_end
          ? [
              {
                term: "Current period end",
                value: timestampDateText(status.current_period_end),
              },
            ]
          : []),
        ...(status.trial_end
          ? [
              {
                term: "Trial end",
                value: timestampDateText(status.trial_end),
              },
            ]
          : []),
        ...(status.grace_until
          ? [
              {
                term: "Grace until",
                value: timestampDateText(status.grace_until),
              },
            ]
          : []),
        ...(status.specialPricing
          ? [{ term: "Special pricing", value: specialPricingLine(status.specialPricing) }]
          : []),
        ...(status.priceChange
          ? [{ term: "Price change", value: priceChangeLine(status.priceChange) }]
          : []),
      ]
    : [];

  return (
    <>
      <ScreenTitle>General Settings</ScreenTitle>
      <CommunityInfoPanel />
      <Panel title="Billing" level={2}>
        {notice && (
          <Alert live="polite" variant="default">
            {notice}
          </Alert>
        )}

        {slug && status === null && <p>Billing status unavailable</p>}

        {status && !status.canView && !status.canManage && (
          <p>You do not have access to billing for this organisation.</p>
        )}

        {status && (status.canView || status.canManage) && status.state === "invoiced" && (
          <p>Billing is handled by invoice.</p>
        )}

        {status && (status.canView || status.canManage) && status.state !== "invoiced" && (
          <>
            {status.canView && <DescriptionList items={billingItems} />}

            {status.canManage && status.priceChange && <p>{plansPausedLine(status.priceChange)}</p>}

            {status.canManage && (
              <div>
                {showPortalButton && (
                  <Button type="button" onClick={() => void handlePortal()}>
                    Manage billing
                  </Button>
                )}

                {offerPortal && (
                  <Button type="button" onClick={() => void handlePortal()}>
                    Finish payment
                  </Button>
                )}

                {showPlanList && (
                  <>
                    {contactSupport ? (
                      <p>Contact support</p>
                    ) : (
                      plans && (
                        <ul className="grid divide-y divide-border">
                          {plans.map((plan) => (
                            <li
                              key={plan.key}
                              className="flex flex-wrap items-center justify-between gap-3 py-3 first:pt-0 last:pb-0"
                            >
                              <div>
                                <span className="font-medium">
                                  {planLabels[plan.key] ?? plan.key}
                                </span>
                                {plan.trialAvailable && (
                                  <>
                                    {" "}
                                    <span className="text-sm text-muted-foreground">
                                      Includes a free trial
                                    </span>
                                  </>
                                )}
                              </div>
                              <Button type="button" onClick={() => void handleCheckout(plan.key)}>
                                Start subscription
                              </Button>
                            </li>
                          ))}
                        </ul>
                      )
                    )}
                  </>
                )}
              </div>
            )}
          </>
        )}
      </Panel>
    </>
  );
}
