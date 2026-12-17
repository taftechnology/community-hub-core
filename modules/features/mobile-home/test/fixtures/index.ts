import type {
  MobileItem,
  MobileNavItem,
  MobileRow,
  MobileTile,
} from "@community-hub/contracts/mobile-home";

import { defaultTiles } from "../../domain/defaults.js";

export const FORM_ID = "5b0a4f76-8d2e-4b52-9f43-0d8d5ec1f0a1";

export function item(over: Partial<MobileItem> = {}): MobileItem {
  return {
    id: "item-1",
    title: "Baptism",
    icon: "Droplet",
    subtitle: "For babies",
    description: "<p>Contact the office.</p>",
    formId: null,
    ...over,
  };
}

export function row(over: Partial<MobileRow> = {}): MobileRow {
  return {
    id: "row-1",
    title: "Office",
    value: "02 9000 0000",
    subtext: "",
    icon: "Phone",
    ...over,
  };
}

export function tile(over: Partial<MobileTile> = {}): MobileTile {
  return {
    key: "custom_ab12cd34",
    title: "Groups",
    subtitle: "Join in",
    icon: "Users",
    kind: "cards",
    enabled: true,
    link: null,
    items: [],
    rows: [],
    formId: null,
    ...over,
  };
}

export function nav(over: Partial<MobileNavItem> = {}): MobileNavItem {
  return { key: "nav_a", label: "Home", icon: "Home", action: "home", enabled: true, ...over };
}

/** The twelve defaults, with the given tiles appended. */
export function tilesWith(...extra: MobileTile[]): MobileTile[] {
  return [...defaultTiles(), ...extra];
}
