// The paths of every screen under the shell, in one list. `shell.tsx` builds the router from it and
// `return-path.ts` checks a remembered path against it, so the two cannot drift apart. A segment
// starting with `:` is a parameter and holds a UUID. `/sign-in` is outside the shell and not here.
export const SHELL_PATHS = [
  "/",
  "/profile",
  "/help",
  "/help/:id",
  "/settings/general",
  "/settings/users",
  "/settings/security",
  "/settings/modules",
  "/settings/mobile-app",
  "/contacts",
  "/groups",
  "/groups/:id",
  "/family-records",
  "/membership",
  "/records",
  "/volunteers",
  "/certifications",
  "/enquiries",
  "/forms",
  "/communication/broadcasts",
  "/engagement/service-times",
  "/engagement/bulletins",
  "/engagement/events",
  "/engagement/notices",
  "/giving/campaigns",
  "/giving/donations",
  "/giving/finance",
  "/giving/settings",
  "/shop/orders",
  "/shop/orders/:id",
  "/shop/products",
  "/website",
] as const;

export type ShellPath = (typeof SHELL_PATHS)[number];
