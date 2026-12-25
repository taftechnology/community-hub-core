import type { AppPasskeyEnv } from "./env.js";
import type { GateRoute } from "./gate.js";

// The two files iOS and Android read to let the app use passkeys for the zone's apex (ADR 0045).
// They hold public app identifiers only, and are served on the directory host alone.
export const APPLE_APP_SITE_ASSOCIATION = "/.well-known/apple-app-site-association";
export const ASSET_LINKS = "/.well-known/assetlinks.json";

const CACHE_CONTROL = "public, max-age=3600";

export type AppLinkRouteDeps = {
  readonly appPasskey: AppPasskeyEnv | undefined;
};

export function appLinkRoutes(deps: AppLinkRouteDeps): GateRoute[] {
  const route = (pattern: string, body: (settings: AppPasskeyEnv) => unknown): GateRoute => ({
    method: "GET",
    pattern,
    surface: "tenant",
    billing: "exempt",
    directoryOnly: true,
    handle: () =>
      deps.appPasskey === undefined
        ? new Response(null, { status: 404, headers: { "cache-control": "no-store" } })
        : Response.json(body(deps.appPasskey), {
            headers: { "cache-control": CACHE_CONTROL },
          }),
  });

  return [
    route(APPLE_APP_SITE_ASSOCIATION, (settings) => ({
      webcredentials: { apps: [settings.iosAppId] },
    })),
    route(ASSET_LINKS, (settings) => [
      {
        relation: [
          "delegate_permission/common.handle_all_urls",
          "delegate_permission/common.get_login_creds",
        ],
        target: {
          namespace: "android_app",
          package_name: settings.androidPackage,
          sha256_cert_fingerprints: settings.androidCertSha256,
        },
      },
    ]),
  ];
}
