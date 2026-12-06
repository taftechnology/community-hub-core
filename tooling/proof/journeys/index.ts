import type { Journey } from "../src/journey.js";
import { authBackup } from "./auth-backup.js";
import { authInvitePasskey } from "./auth-invite-passkey.js";
import { authOwner } from "./auth-owner.js";
import { billing, billingReadonly } from "./billing.js";
import { billingCheckout } from "./billing-checkout.js";
import { engagementMassTimes } from "./engagement-mass-times.js";
import { peopleContacts } from "./people-contacts.js";
import { peopleFamily } from "./people-family.js";

/**
 * In the spec's order. `billing-readonly` and `billing-checkout` are opt-in: they run only when
 * named with `--only`, and the report says `skipped` otherwise.
 */
export const JOURNEYS: readonly Journey[] = [
  authOwner,
  authInvitePasskey,
  authBackup,
  peopleContacts,
  peopleFamily,
  engagementMassTimes,
  billing,
  billingReadonly,
  billingCheckout,
];
