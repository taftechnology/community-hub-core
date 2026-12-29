import { Alert } from "@community-hub/ui";
import { type ReactNode } from "react";
import { useParams } from "react-router";

import { useCommunity } from "./community";
import { usePeopleAccess } from "./people-access";
import { ScreenTitle } from "./screen-title";
import { ShopOrder } from "./shop-order";
import { OrderNotFound } from "./shop-order-not-found";
import { ShopOrders } from "./shop-orders-list";

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Why this person can't see the orders here, or null. */
function useRefusal(): ReactNode {
  const { access } = usePeopleAccess();
  const { slug } = useCommunity();
  return access.permissions["commerce.manage"] !== true ? (
    <p>You do not have access to this page.</p>
  ) : access.entitlements["module.commerce"] !== true ? (
    <Alert variant="warning">
      E-commerce is not included in your plan. Upgrade your plan to use E-commerce.
    </Alert>
  ) : slug === "" ? (
    <p>Choose a community to see its orders.</p>
  ) : null;
}

function Refused({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div className="flex flex-col gap-4">
      <ScreenTitle>{title}</ScreenTitle>
      {children}
    </div>
  );
}

export function ShopOrdersPage() {
  const refusal = useRefusal();
  const { slug, version } = useCommunity();
  // Another community starts again from nothing, and an answer for the old one is dropped with it.
  return refusal !== null ? (
    <Refused title="Orders">{refusal}</Refused>
  ) : (
    <ShopOrders key={`${slug}|${String(version)}`} slug={slug} />
  );
}

/** One order. Its address is the link in the email to staff, so it may be opened cold. */
export function ShopOrderPage() {
  const refusal = useRefusal();
  const { slug, version } = useCommunity();
  const { id } = useParams();
  if (refusal !== null) {
    return <Refused title="Order">{refusal}</Refused>;
  }
  // Something that is no order's id is not sent to the service.
  return id === undefined || !UUID_PATTERN.test(id) ? (
    <Refused title="Order">
      <OrderNotFound />
    </Refused>
  ) : (
    <ShopOrder key={`${slug}|${String(version)}|${id}`} slug={slug} id={id} />
  );
}
