import type {
  MobileHomeGetResponse,
  MobileNavItem,
  MobilePost,
  MobileTile,
} from "@community-hub/contracts/mobile-home";

// Synthetic data for the mobile app screens' tests and screenshots. Nothing here is a real person.

export const FORM_ID = "5b0a4f76-8d2e-4b52-9f43-0d8d5ec1f0a1";

function tile(over: Partial<MobileTile> & Pick<MobileTile, "key" | "title" | "kind">): MobileTile {
  return {
    subtitle: "",
    icon: "Star",
    enabled: true,
    link: null,
    items: [],
    rows: [],
    formId: null,
    ...over,
  };
}

export const DEFAULT_TILES: MobileTile[] = [
  tile({
    key: "events",
    title: "Events",
    subtitle: "What is on",
    icon: "Calendar",
    kind: "builtin",
  }),
  tile({
    key: "bulletin",
    title: "Bulletin",
    subtitle: "This week",
    icon: "FileText",
    kind: "builtin",
  }),
  tile({
    key: "services",
    title: "Services",
    subtitle: "Ways we serve",
    icon: "Shield",
    kind: "cards",
  }),
  tile({ key: "notices", title: "Notices", subtitle: "News", icon: "Bell", kind: "builtin" }),
  tile({
    key: "mass_timings",
    title: "Mass Timings",
    subtitle: "When we meet",
    icon: "Clock",
    kind: "builtin",
  }),
  tile({
    key: "articles",
    title: "Articles",
    subtitle: "Reading",
    icon: "BookOpen",
    kind: "builtin",
  }),
  tile({
    key: "ministries",
    title: "Ministries",
    subtitle: "Get involved",
    icon: "Users",
    kind: "cards",
  }),
  tile({
    key: "sacraments",
    title: "Sacraments",
    subtitle: "Milestones",
    icon: "Droplet",
    kind: "cards",
  }),
  tile({ key: "donate", title: "Donate", subtitle: "Give", icon: "Heart", kind: "builtin" }),
  tile({
    key: "gift_shop",
    title: "Gift Shop",
    subtitle: "Shop",
    icon: "ShoppingBag",
    kind: "builtin",
  }),
  tile({
    key: "parish_registration",
    title: "Parish Registration",
    subtitle: "Join us",
    icon: "UserPlus",
    kind: "contact",
  }),
  tile({
    key: "contact_info",
    title: "Contact information",
    subtitle: "Reach the office",
    icon: "Phone",
    kind: "contact",
  }),
];

export const DEFAULT_NAV: MobileNavItem[] = [
  { key: "nav_home", label: "Home", icon: "Home", action: "home", enabled: true },
  { key: "nav_events", label: "Events", icon: "Calendar", action: "events", enabled: true },
  { key: "nav_schedule", label: "Schedule", icon: "Clock", action: "schedule", enabled: true },
  { key: "nav_give", label: "Give", icon: "Heart", action: "donate", enabled: true },
  { key: "nav_parish", label: "My Parish", icon: "BookUser", action: "my_parish", enabled: true },
];

/** A community that has never saved: the defaults and no version. */
export function freshHome(over: Partial<MobileHomeGetResponse> = {}): MobileHomeGetResponse {
  return {
    version: null,
    logoFileId: null,
    logoUrl: null,
    fallbackLogoUrl: null,
    welcome: {
      show: true,
      style: "text",
      title: "",
      description: "",
      showTag: true,
      pictureFileId: null,
      pictureUrl: null,
    },
    tiles: DEFAULT_TILES.map((t) => ({ ...t })),
    navigation: DEFAULT_NAV.map((n) => ({ ...n })),
    forms: [{ id: FORM_ID, slug: "contact-us", title: "Contact us" }],
    contact: {
      physicalAddress: "1 Example Street, Sampletown",
      phone: "02 5550 0100",
      emergencyPhone: "0400 000 000",
      email: "office@example.org",
    },
    ...over,
  };
}

export function savedHome(over: Partial<MobileHomeGetResponse> = {}): MobileHomeGetResponse {
  return freshHome({ version: 4, ...over });
}

export const POSTS: MobilePost[] = [
  {
    id: "7a1e6c52-0a4f-4a77-9b2e-1f6f3c0d9a01",
    title: "Parish picnic",
    text: "Join us on Sunday after the service.",
    pictureFileId: null,
    pictureUrl: null,
    createdAt: "2026-12-10T01:00:00.000Z",
    updatedAt: "2026-12-10T01:00:00.000Z",
  },
  {
    id: "7a1e6c52-0a4f-4a77-9b2e-1f6f3c0d9a02",
    title: "Working bee",
    text: "Bring gloves.",
    pictureFileId: null,
    pictureUrl: null,
    createdAt: "2026-12-05T01:00:00.000Z",
    updatedAt: "2026-12-05T01:00:00.000Z",
  },
];
