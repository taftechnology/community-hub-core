import {
  MOBILE_WELCOME_DEFAULTS,
  type MobileNavItem,
  type MobileTile,
} from "@community-hub/contracts/mobile-home";

export const DEFAULT_WELCOME = MOBILE_WELCOME_DEFAULTS;

function builtin(key: string, title: string, subtitle: string, icon: string): MobileTile {
  return {
    key,
    title,
    subtitle,
    icon,
    kind: "builtin",
    enabled: true,
    link: null,
    items: [],
    rows: [],
    formId: null,
  };
}

function custom(
  key: string,
  title: string,
  subtitle: string,
  icon: string,
  kind: "cards" | "contact",
): MobileTile {
  return {
    key,
    title,
    subtitle,
    icon,
    kind,
    enabled: true,
    link: null,
    items: [],
    rows: [],
    formId: null,
  };
}

/**
 * Laravel's twelve tiles, in its order, with its titles, subtitles and icons. Mass Timings is on
 * `Clock`: Laravel's `Church` is not an icon the app has, so the app showed a star.
 */
export function defaultTiles(): MobileTile[] {
  return [
    builtin("events", "Events", "Upcoming parish events", "Calendar"),
    builtin("bulletin", "Bulletin", "Weekly announcements", "FileText"),
    custom("services", "Services", "Sacraments & more", "Shield", "cards"),
    builtin("notices", "Notices", "Alerts", "Bell"),
    builtin("mass_timings", "Mass Timings", "Service schedules", "Clock"),
    builtin("articles", "Articles", "Faith & reflections", "BookOpen"),
    custom("ministries", "Ministries", "Get involved", "Users", "cards"),
    custom("sacraments", "Sacraments", "Holy sacraments", "Droplet", "cards"),
    builtin("donate", "Donate", "Support our mission", "Heart"),
    builtin("gift_shop", "Gift Shop", "Parish merchandise", "ShoppingBag"),
    custom(
      "parish_registration",
      "Parish Registration",
      "Join our community",
      "UserPlus",
      "contact",
    ),
    custom("contact_info", "Contact information", "Get in touch", "Phone", "contact"),
  ];
}

/**
 * Laravel's bar. Its Schedule opened Services; here it opens Mass Times (`schedule`), which its
 * label promises.
 */
export function defaultNavigation(): MobileNavItem[] {
  return [
    { key: "nav_home", label: "Home", icon: "Home", action: "home", enabled: true },
    { key: "nav_events", label: "Events", icon: "Calendar", action: "events", enabled: true },
    { key: "nav_schedule", label: "Schedule", icon: "Clock", action: "schedule", enabled: true },
    { key: "nav_give", label: "Give", icon: "Heart", action: "donate", enabled: true },
    {
      key: "nav_my_parish",
      label: "My Parish",
      icon: "BookUser",
      action: "my_parish",
      enabled: true,
    },
  ];
}

const KEY_ALPHABET = "abcdefghijklmnopqrstuvwxyz0123456789";

/** `custom_` and eight lowercase letters or digits. Generated once and never changed. */
export function newCustomKey(random: () => number = Math.random): string {
  let out = "custom_";
  for (let i = 0; i < 8; i += 1) {
    out += KEY_ALPHABET[Math.floor(random() * KEY_ALPHABET.length)] ?? "a";
  }
  return out;
}

/** The five default custom screens, which can be deleted like any other. */
export const DEFAULT_CUSTOM_KEYS = [
  "services",
  "ministries",
  "sacraments",
  "parish_registration",
  "contact_info",
] as const;

/** The key of the contact screen, whose title must keep the word "Contact". */
export const CONTACT_KEY = "contact_info";
