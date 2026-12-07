import type { AllowRule } from "../../src/screens.js";

/**
 * Signing out makes the admin load `/sign-in` afresh (apps/admin/src/sign-out.ts). The hosted admin
 * has no rewrite for that path and answers its document request 403, and the browser logs one
 * console error for it. These two entries allow exactly that: a GET of the `/sign-in` document that
 * answered 403, and the console error naming status 403 at that path. Any other status, method or
 * resource type at the same path still counts as a problem.
 */
export const SIGN_OUT_403: { request: AllowRule; console: AllowRule } = {
  request: { path: "/sign-in", status: 403, method: "GET", resourceType: "document" },
  console: { path: "/sign-in", status: 403 },
};
