import { readAppContact, readCommunityFacts } from "@community-hub/community-info";
import type {
  MobileHomePublicResponse,
  MobileScreenPublicResponse,
} from "@community-hub/contracts/mobile-home";
import { readPublicHomeIn, readPublicScreenIn } from "@community-hub/mobile-home";

import type { Checkout } from "../checkout.js";
import { planHolds } from "../community-plan.js";
import type { GateRoute } from "../gate.js";
import {
  servePublicRead,
  type MobileHomePublicDeps,
  type PublicReadResult,
} from "../mobile-home-public-routes.js";
import type { PushSettings } from "../push/push-settings.js";
import { PUSH_PLAN_KEYS } from "../push-sender.js";
import { REVIEW_APP_KEY } from "./auth-routes.js";
import {
  compatRoutes,
  legacyError,
  legacyJson,
  refusalAnswer,
  serviceUnavailable,
  tooMany,
  notAvailable,
  type CompatDeps,
  type CompatSpec,
} from "./router.js";

// The home, the custom screens and the community facts, in Laravel's shapes (spec
// 2026-12-17-mobile-compat-router, "Mapping the home"). Each read is A10c's own public read, through
// the shared `servePublicRead`: `mobile.listing`, read mode, the read limit. Nothing here reads a
// table itself, except the two Community Info readers the module exports.

const CACHE = { "cache-control": "public, max-age=60" } as const;

/** What a read that found nothing or failed answers, before any card or form is looked at. */
export function readRefusal(result: Exclude<PublicReadResult<unknown>, { kind: "ok" }>): Response {
  switch (result.kind) {
    case "not_found":
      return notAvailable();
    case "rate_limited":
      return tooMany();
    default:
      return serviceUnavailable();
  }
}

type TileKind = MobileHomePublicResponse["tiles"][number]["kind"];

/** The app routes a built-in tile by id, so its type is "cards"; any other tile's type is its kind. */
function tileType(kind: TileKind): string {
  return kind === "builtin" ? "cards" : kind;
}

export function mapHome(home: MobileHomePublicResponse) {
  return {
    logo: home.logoUrl,
    welcome_title: home.welcome.title,
    welcome_description: home.welcome.description,
    show_welcome: home.welcome.show,
    show_welcome_tag: home.welcome.showTag,
    welcome_image: home.welcome.style === "picture" ? home.welcome.pictureUrl : null,
    navigation: home.navigation.map((item) => ({
      id: item.key,
      label: item.label,
      icon: item.icon,
      action: item.action,
      enabled: item.enabled,
    })),
    cards: home.tiles.map((tile) => ({
      id: tile.key,
      title: tile.title,
      subtitle: tile.subtitle,
      icon: tile.icon,
      type: tileType(tile.kind),
      link: tile.link,
      enabled: tile.enabled,
      is_custom: tile.kind !== "builtin",
      content: null,
    })),
    posts: home.posts.map((post) => ({
      id: post.id,
      title: post.title,
      text: post.text,
      image: post.pictureUrl,
      timestamp: post.createdAt,
    })),
    push_notifications: false,
  };
}

export function mapScreen(screen: MobileScreenPublicResponse) {
  return {
    cards: screen.items.map((item) => ({
      id: item.id,
      title: item.title,
      subtitle: item.subtitle,
      icon: item.icon,
      value: item.value,
      subtext: item.subtext,
      description: item.descriptionHtml,
    })),
    form_id: screen.form?.slug ?? null,
    emergency_ext: screen.emergencyPhone,
  };
}

/** What the app's `phone_notifications` flag asks: the keys, the registry and the plan. */
export type PhoneFlagDeps = Pick<PushSettings, "apps"> & {
  readonly checkout: Checkout<unknown>;
  readonly now: () => Date;
};

export function homeSpecs(deps: MobileHomePublicDeps, push: PhoneFlagDeps): CompatSpec[] {
  const settings: CompatSpec["run"] = async ({ community, address }) => {
    // Fail closed: with no https base address a picture would be sent as a relative address.
    if (!deps.publicBaseUrl.startsWith("https://")) {
      return serviceUnavailable();
    }
    const result = await servePublicRead(deps, {
      communityId: community.id,
      address,
      work: async (tx, scope) => ({
        scope,
        home: await readPublicHomeIn(tx, scope, {
          publicBaseUrl: deps.publicBaseUrl,
          ...(deps.note === undefined ? {} : { note: deps.note }),
        }),
      }),
    });
    if (result.kind !== "ok") {
      return readRefusal(result);
    }
    // True only when a phone registered through this app could be sent to now. A read that fails
    // throws, and the router answers 503. The released app tells core from the old site by this
    // field, so every 200 answer carries it, false included: never leave it out.
    const { scope, home } = result.body;
    const apps = await push.apps(community.id);
    const phoneNotifications =
      apps.some((app) => app.key === REVIEW_APP_KEY) &&
      (await planHolds(push, scope, PUSH_PLAN_KEYS));
    return legacyJson(
      200,
      { success: true, data: { ...mapHome(home), phone_notifications: phoneNotifications } },
      CACHE,
    );
  };

  const customCard: CompatSpec["run"] = async ({ community, address, params }) => {
    const key = params["id"] ?? "";
    const result = await servePublicRead<{ screen: MobileScreenPublicResponse | null }>(deps, {
      communityId: community.id,
      address,
      work: async (tx, scope) => ({
        screen: await readPublicScreenIn(
          tx,
          scope,
          key,
          deps.note === undefined ? {} : { note: deps.note },
        ),
      }),
    });
    if (result.kind !== "ok") {
      return readRefusal(result);
    }
    return result.body.screen === null
      ? legacyError(404, "Card not found")
      : legacyJson(200, { success: true, data: mapScreen(result.body.screen) }, CACHE);
  };

  const info: CompatSpec["run"] = async ({ community, address }) => {
    const result = await servePublicRead<{
      name: string;
      address: string;
    }>(deps, {
      communityId: community.id,
      address,
      work: async (tx, scope) => {
        const facts = await readCommunityFacts(tx, scope);
        const contact = await readAppContact(tx, scope);
        return {
          name: facts.siteTitle ?? "Community Hub",
          address: contact.physicalAddress ?? "",
        };
      },
    });
    // `website` is internal in core (community_profiles.website): it is not sent to an
    // unauthenticated caller, and the installed app does not read it.
    return result.kind === "ok"
      ? legacyJson(
          200,
          {
            success: true,
            name: result.body.name,
            full_name: result.body.name,
            address: result.body.address,
            website: "",
          },
          CACHE,
        )
      : readRefusal(result);
  };

  return [
    { method: "GET", path: "/mobile-app/settings", run: settings },
    { method: "GET", path: "/mobile-app/custom-card/{id}", run: customCard },
    { method: "GET", path: "/community/info", run: info },
  ];
}

export function compatHomeRoutes(
  deps: CompatDeps,
  home: MobileHomePublicDeps,
  push: PhoneFlagDeps,
): GateRoute[] {
  return compatRoutes(deps, homeSpecs(home, push));
}

export { refusalAnswer };
