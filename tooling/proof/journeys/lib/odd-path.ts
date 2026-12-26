import type { JourneyContext } from "../../src/journey.js";

/** Sign-in's start: a low-cap route, served on the auth hostname only. */
export const PLAIN_PATH = "/v1/auth/email-otp/start";
/**
 * The gateway counts this as a staff write, and a URL parser reads it as {@link PLAIN_PATH}. The
 * service must answer it as an unknown route.
 */
export const ODD_PATH = "/v1/x/../auth/email-otp/start";

/**
 * Both posts carry `{}`: no address, so neither starts an email or counts a code. The plain path
 * is the control. Its 400 shows the route is there to be reached, so the 404 means something.
 */
export async function assertOddPathRefused(ctx: JourneyContext): Promise<void> {
  const origin = ctx.target.authOrigin(ctx.zone);
  for (const [name, path, wanted] of [
    ["sign-in's path", PLAIN_PATH, 400],
    ["a path that is not plain", ODD_PATH, 404],
  ] as const) {
    const status = await ctx.target.rawPostStatus(origin, path);
    if (status !== wanted) {
      throw new Error(`auth-owner: ${name} answered ${String(status)}, not ${String(wanted)}`);
    }
  }
}
