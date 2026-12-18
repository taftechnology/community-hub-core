import { z } from "zod";

const uuid = z.string().uuid();
const slug = z.string().min(1);

// ---- Lists and limits ------------------------------------------------------------------------

/** The icons the installed app's home map knows. Content items and contact rows use them too. */
export const MOBILE_TILE_ICONS = [
  "Calendar",
  "FileText",
  "Shield",
  "Bell",
  "Home",
  "BookOpen",
  "Users",
  "Droplet",
  "Heart",
  "ShoppingBag",
  "UserPlus",
  "Phone",
  "Star",
  "MessageSquare",
  "MapPin",
  "Info",
  "Clock",
  "Music",
  "Sun",
  "Globe",
  "Briefcase",
  "Smartphone",
] as const;
export type MobileTileIcon = (typeof MOBILE_TILE_ICONS)[number];

/** The icons the installed app's bottom bar knows. */
export const MOBILE_NAV_ICONS = [
  "Home",
  "Calendar",
  "Clock",
  "Heart",
  "Grid",
  "LayoutGrid",
  "FileText",
  "Bell",
  "BookOpen",
  "Users",
  "ShoppingBag",
  "UserPlus",
  "Phone",
  "MessageSquare",
  "MapPin",
  "Info",
  "Star",
  "Shield",
  "Droplet",
  "Sparkles",
  "HelpCircle",
  "Mail",
  "AlertCircle",
  "BookUser",
] as const;
export type MobileNavIcon = (typeof MOBILE_NAV_ICONS)[number];

/**
 * The actions the installed app understands. The app also accepts `give` and `parish` as synonyms of
 * `donate` and `my_parish`; the editor does not offer them.
 */
export const MOBILE_NAV_ACTIONS = [
  "home",
  "events",
  "services",
  "sacraments",
  "schedule",
  "donate",
  "my_parish",
  "bulletins",
  "notices",
  "articles",
  "registration",
  "gift_shop",
] as const;
export type MobileNavAction = (typeof MOBILE_NAV_ACTIONS)[number];

/** The words the editor shows for each action. */
export const MOBILE_NAV_ACTION_LABELS: Record<MobileNavAction, string> = {
  home: "Home",
  events: "Events",
  services: "Services",
  sacraments: "Sacraments",
  schedule: "Schedule (Mass Times)",
  donate: "Give",
  my_parish: "My Parish",
  bulletins: "Bulletins",
  notices: "Notices",
  articles: "Articles",
  registration: "Registration",
  gift_shop: "Gift Shop",
};

export const MOBILE_TILE_KINDS = ["builtin", "cards", "contact", "link"] as const;
export type MobileTileKind = (typeof MOBILE_TILE_KINDS)[number];

/** The seven tiles whose screen the app owns. They can be renamed, hidden and reordered, never deleted. */
export const MOBILE_BUILTIN_KEYS = [
  "events",
  "bulletin",
  "notices",
  "mass_timings",
  "articles",
  "donate",
  "gift_shop",
] as const;

export const MOBILE_WELCOME_STYLES = ["text", "picture"] as const;
export type MobileWelcomeStyle = (typeof MOBILE_WELCOME_STYLES)[number];

export const MOBILE_HOME_LIMITS = {
  welcomeTitle: 80,
  welcomeDescription: 300,
  tiles: 40,
  tileTitle: 60,
  tileSubtitle: 80,
  link: 2048,
  items: 50,
  itemTitle: 80,
  itemSubtitle: 120,
  /** The description's HTML as typed, before it is sanitised. */
  itemDescription: 5000,
  rows: 30,
  rowTitle: 80,
  rowValue: 200,
  rowSubtext: 120,
  navItems: 6,
  navLabel: 20,
  posts: 200,
  /** What the app is sent. */
  publicPosts: 50,
  postTitle: 120,
  postText: 5000,
} as const;

/** The longest a text field may be in a body, whatever its own limit: the domain names the real one. */
const RAW_MAX = 20_000;

export const MOBILE_PICTURE_MAX_BYTES = 2 * 1024 * 1024;
export const MOBILE_PICTURE_TYPES = ["image/png", "image/jpeg", "image/webp"] as const;

/** The words the app shows when the community has set none. */
export const MOBILE_WELCOME_DEFAULTS = {
  title: "Welcome Home",
  description: "Connect, engage, and grow with your local community.",
} as const;

// ---- Tiles and navigation --------------------------------------------------------------------

export const mobileItem = z
  .object({
    id: z.string().max(80),
    title: z.string().max(RAW_MAX),
    icon: z.string().max(80),
    subtitle: z.string().max(RAW_MAX),
    /** The rich-text description as HTML. Sanitised on save and on read. */
    description: z.string().max(RAW_MAX),
    formId: uuid.nullable(),
  })
  .strict();
export type MobileItem = z.infer<typeof mobileItem>;

export const mobileRow = z
  .object({
    id: z.string().max(80),
    title: z.string().max(RAW_MAX),
    value: z.string().max(RAW_MAX),
    subtext: z.string().max(RAW_MAX),
    icon: z.string().max(80),
  })
  .strict();
export type MobileRow = z.infer<typeof mobileRow>;

export const mobileTile = z
  .object({
    key: z.string().max(80),
    title: z.string().max(RAW_MAX),
    subtitle: z.string().max(RAW_MAX),
    icon: z.string().max(80),
    kind: z.string().max(40),
    enabled: z.boolean(),
    /** The web address of a Website link tile, else null. */
    link: z.string().max(RAW_MAX).nullable(),
    /** List / Cards content. */
    items: z.array(mobileItem).max(500),
    /** Contact + Form content. */
    rows: z.array(mobileRow).max(500),
    /** The one form of a Contact + Form screen. */
    formId: uuid.nullable(),
  })
  .strict();
export type MobileTile = z.infer<typeof mobileTile>;

export const mobileNavItem = z
  .object({
    key: z.string().max(80),
    label: z.string().max(RAW_MAX),
    icon: z.string().max(80),
    action: z.string().max(80),
    enabled: z.boolean(),
  })
  .strict();
export type MobileNavItem = z.infer<typeof mobileNavItem>;

// ---- Admin: get ------------------------------------------------------------------------------

export const mobileHomeGetBody = z.object({ communitySlug: slug }).strict();
export type MobileHomeGetBody = z.infer<typeof mobileHomeGetBody>;

const welcomeView = z
  .object({
    show: z.boolean(),
    style: z.enum(MOBILE_WELCOME_STYLES),
    /** The stored text, or "" when none is stored or it equals the default. */
    title: z.string(),
    description: z.string(),
    showTag: z.boolean(),
    pictureFileId: uuid.nullable(),
    pictureUrl: z.string().nullable(),
  })
  .strict();
export type MobileWelcomeView = z.infer<typeof welcomeView>;

export const mobileHomeForm = z.object({ id: uuid, slug: z.string(), title: z.string() }).strict();
export type MobileHomeForm = z.infer<typeof mobileHomeForm>;

/** What the contact screen adds from Community Info, read only. Each is null when unset. */
export const mobileHomeCommunityContact = z
  .object({
    physicalAddress: z.string().nullable(),
    phone: z.string().nullable(),
    emergencyPhone: z.string().nullable(),
    email: z.string().nullable(),
  })
  .strict();
export type MobileHomeCommunityContact = z.infer<typeof mobileHomeCommunityContact>;

/**
 * `version` is null before the first save; the page then starts from the defaults. An empty
 * `navigation` after a save is a stored empty bar, which the app answers with the default bar.
 */
export const mobileHomeGetResponse = z
  .object({
    version: z.number().int().min(1).nullable(),
    logoFileId: uuid.nullable(),
    logoUrl: z.string().nullable(),
    /** The Community Info logo the app falls back to, or null. */
    fallbackLogoUrl: z.string().nullable(),
    welcome: welcomeView,
    tiles: z.array(mobileTile),
    navigation: z.array(mobileNavItem),
    /** The community's published forms, for the content editors. */
    forms: z.array(mobileHomeForm),
    contact: mobileHomeCommunityContact,
  })
  .strict();
export type MobileHomeGetResponse = z.infer<typeof mobileHomeGetResponse>;

// ---- Admin: save -----------------------------------------------------------------------------

const welcomeBody = z
  .object({
    show: z.boolean(),
    style: z.string().max(40),
    title: z.string().max(RAW_MAX),
    description: z.string().max(RAW_MAX),
    showTag: z.boolean(),
    pictureFileId: uuid.nullable(),
  })
  .strict();

const saveBase = {
  communitySlug: slug,
  /** The version the editor loaded, or null for the first save. */
  version: z.number().int().min(1).nullable(),
};

/**
 * Each tab saves only its own fields: Latest Updates the logo and banner, Screens the tiles and
 * their content, Navigation the bar. The body parser checks types and a generous size; the limits,
 * the lists and their messages belong to the domain.
 */
export const mobileHomeSaveBody = z.discriminatedUnion("tab", [
  z
    .object({
      tab: z.literal("latest"),
      ...saveBase,
      logoFileId: uuid.nullable(),
      welcome: welcomeBody,
    })
    .strict(),
  z
    .object({ tab: z.literal("screens"), ...saveBase, tiles: z.array(mobileTile).max(500) })
    .strict(),
  z
    .object({
      tab: z.literal("navigation"),
      ...saveBase,
      navigation: z.array(mobileNavItem).max(100),
    })
    .strict(),
]);
export type MobileHomeSaveBody = z.infer<typeof mobileHomeSaveBody>;

/** The saved row's version and what the tab just saved; the editor reloads the rest. */
export const mobileHomeSaveResponse = mobileHomeGetResponse.omit({ forms: true, contact: true });
export type MobileHomeSaveResponse = z.infer<typeof mobileHomeSaveResponse>;

/**
 * 400: each invalid field, named by its path (for example `tiles.2.title`), with a fixed message
 * that holds no value. `error` is `validation_failed` for a field, `picture_required`, `contact_title_required`
 * or `form_not_found` for the three named refusals.
 */
export const mobileHomeFieldErrors = z
  .object({
    error: z.enum([
      "validation_failed",
      "picture_required",
      "contact_title_required",
      "form_not_found",
    ]),
    fields: z.record(z.string(), z.string()),
  })
  .strict();
export type MobileHomeFieldErrors = z.infer<typeof mobileHomeFieldErrors>;

/** 409: someone else saved first, or two first saves crossed. */
export const mobileHomeConflict = z.object({ error: z.literal("version_conflict") }).strict();
export type MobileHomeConflict = z.infer<typeof mobileHomeConflict>;

/** 403: the community's plan does not include the Parish Hub app. */
export const mobileHomeEntitlementMissing = z
  .object({ error: z.literal("entitlement_missing") })
  .strict();

// ---- Admin: posts ----------------------------------------------------------------------------

export const mobilePost = z
  .object({
    id: uuid,
    title: z.string(),
    text: z.string(),
    pictureFileId: uuid.nullable(),
    pictureUrl: z.string().nullable(),
    createdAt: z.string(),
    updatedAt: z.string(),
  })
  .strict();
export type MobilePost = z.infer<typeof mobilePost>;

export const mobilePostsListBody = z.object({ communitySlug: slug }).strict();
export const mobilePostsListResponse = z.object({ posts: z.array(mobilePost) }).strict();
export type MobilePostsListResponse = z.infer<typeof mobilePostsListResponse>;

const postFields = {
  title: z.string().max(RAW_MAX),
  text: z.string().max(RAW_MAX),
  pictureFileId: uuid.nullable(),
};

export const mobilePostCreateBody = z.object({ communitySlug: slug, ...postFields }).strict();
export type MobilePostCreateBody = z.infer<typeof mobilePostCreateBody>;

export const mobilePostUpdateBody = z
  .object({ communitySlug: slug, id: uuid, ...postFields })
  .strict();
export type MobilePostUpdateBody = z.infer<typeof mobilePostUpdateBody>;

export const mobilePostDeleteBody = z.object({ communitySlug: slug, id: uuid }).strict();
export type MobilePostDeleteBody = z.infer<typeof mobilePostDeleteBody>;

export const mobilePostResponse = mobilePost;

/** 409: the community already keeps the most posts it may. */
export const mobileTooManyPosts = z.object({ error: z.literal("too_many_posts") }).strict();

// ---- Public reads ----------------------------------------------------------------------------

export const mobileHomeQuery = z.object({ community: uuid }).strict();
export const mobileScreenQuery = z
  .object({ community: uuid, screen: z.string().min(1).max(80) })
  .strict();

export const mobilePublicTile = z
  .object({
    key: z.string(),
    title: z.string(),
    subtitle: z.string(),
    icon: z.string(),
    kind: z.enum(MOBILE_TILE_KINDS),
    link: z.string().nullable(),
    enabled: z.boolean(),
  })
  .strict();
export type MobilePublicTile = z.infer<typeof mobilePublicTile>;

export const mobilePublicNavItem = z
  .object({
    key: z.string(),
    label: z.string(),
    icon: z.string(),
    action: z.string(),
    enabled: z.boolean(),
  })
  .strict();
export type MobilePublicNavItem = z.infer<typeof mobilePublicNavItem>;

export const mobilePublicPost = z
  .object({
    id: uuid,
    title: z.string(),
    text: z.string(),
    pictureUrl: z.string().nullable(),
    createdAt: z.string(),
  })
  .strict();
export type MobilePublicPost = z.infer<typeof mobilePublicPost>;

/** `GET /v1/public/app-home?community=<uuid>` */
export const mobileHomePublicResponse = z
  .object({
    logoUrl: z.string().nullable(),
    welcome: z
      .object({
        show: z.boolean(),
        style: z.enum(MOBILE_WELCOME_STYLES),
        title: z.string().min(1),
        description: z.string().min(1),
        showTag: z.boolean(),
        pictureUrl: z.string().nullable(),
      })
      .strict(),
    tiles: z.array(mobilePublicTile),
    navigation: z.array(mobilePublicNavItem),
    posts: z.array(mobilePublicPost),
  })
  .strict();
export type MobileHomePublicResponse = z.infer<typeof mobileHomePublicResponse>;

const publicForm = z.object({ id: uuid, slug: z.string() }).strict();

export const mobileScreenItem = z
  .object({
    id: z.string(),
    title: z.string(),
    subtitle: z.string().nullable(),
    icon: z.string(),
    descriptionHtml: z.string().nullable(),
    value: z.string().nullable(),
    subtext: z.string().nullable(),
    form: publicForm.nullable(),
  })
  .strict();
export type MobileScreenItem = z.infer<typeof mobileScreenItem>;

/** `GET /v1/public/app-home/screen?community=<uuid>&screen=<key>` */
export const mobileScreenPublicResponse = z
  .object({
    key: z.string(),
    kind: z.enum(["cards", "contact"]),
    title: z.string(),
    items: z.array(mobileScreenItem),
    form: publicForm.nullable(),
    emergencyPhone: z.string().nullable(),
  })
  .strict();
export type MobileScreenPublicResponse = z.infer<typeof mobileScreenPublicResponse>;
