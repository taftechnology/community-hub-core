import { Alert, Tabs } from "@community-hub/ui";
import { useRef, useState } from "react";

import { useCommunity } from "./community";
import { usePeopleAccess } from "./people-access";
import { ScreenTitle } from "./screen-title";
import { MESSAGES } from "./shop-api";
import { CategoriesTab } from "./shop-categories";
import { ProductsTab } from "./shop-products";
import { SettingsTab } from "./shop-settings";
import { useShopWrites } from "./shop-writes";

const TEXT = {
  permission: "You do not have access to this page.",
  plan: "E-commerce is not included in your plan. Upgrade your plan to use E-commerce.",
} as const;

const TABS = [
  { value: "products", label: "Products" },
  { value: "categories", label: "Categories" },
  { value: "settings", label: "Settings" },
];

export function ShopProductsPage() {
  const { access } = usePeopleAccess();
  const { slug, version } = useCommunity();
  const refusal =
    access.permissions["commerce.manage"] !== true ? (
      <p>{TEXT.permission}</p>
    ) : access.entitlements["module.commerce"] !== true ? (
      <Alert variant="warning">{TEXT.plan}</Alert>
    ) : slug === "" ? (
      <p>Choose a community to see its products.</p>
    ) : null;

  if (refusal !== null) {
    return (
      <div className="flex flex-col gap-4">
        <ScreenTitle>Products</ScreenTitle>
        {refusal}
      </div>
    );
  }
  // Another community starts again from nothing, and an answer for the old one is dropped with it.
  return <Shop key={`${slug}|${String(version)}`} slug={slug} />;
}

function Shop({ slug }: { slug: string }) {
  const writes = useShopWrites();
  const [tab, setTab] = useState("products");
  // The pick-up text as typed and not yet saved. It is held here so that another tab keeps it.
  const [pickupDraft, setPickupDraft] = useState<string | null>(null);
  const title = useRef<HTMLHeadingElement>(null);
  return (
    <div className="flex flex-col gap-6">
      <ScreenTitle ref={title}>Products</ScreenTitle>
      {writes.readOnly ? <Alert variant="warning">{MESSAGES.readOnly}</Alert> : null}
      <Tabs label="Shop sections" items={TABS} value={tab} onValueChange={setTab} />
      {tab === "products" ? <ProductsTab slug={slug} title={title} /> : null}
      {tab === "categories" ? <CategoriesTab slug={slug} title={title} /> : null}
      {tab === "settings" ? (
        <SettingsTab slug={slug} draft={pickupDraft} onDraft={setPickupDraft} />
      ) : null}
    </div>
  );
}
