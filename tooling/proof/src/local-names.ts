/** One or more DNS labels, then `.localhost`. Bare `localhost`, lookalikes and other zones are not. */
const LOCAL_NAME = /^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+localhost$/;

/** True only for a name the local rehearsal serves: it ends in `.localhost`, label by label. */
export function isLocalName(name: string): boolean {
  return LOCAL_NAME.test(name);
}

/**
 * The zone the local rehearsal runs in. It has two labels before `.localhost` so that the inbox
 * domain (`inbox.` + this) passes the API's `PROOF_INBOX_DOMAIN` pattern, as on staging. A test
 * pins that it is the same zone the local stack's environment uses.
 */
export const LOCAL_ZONE = "proof.localhost";
