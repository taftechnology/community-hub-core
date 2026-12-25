import type { Journey } from "../src/journey.js";
import { authBackup } from "./auth-backup.js";
import { authInvitePasskey } from "./auth-invite-passkey.js";
import { authOwner } from "./auth-owner.js";
import { billingReadonly } from "./billing.js";
import { billingCheckout } from "./billing-checkout.js";
import { engagementMassTimes } from "./engagement-mass-times.js";
import { engagementPublic } from "./engagement-public.js";
import { peopleContacts } from "./people-contacts.js";
import { peopleFamily } from "./people-family.js";
import { settings } from "./settings.js";

/**
 * In run order. The billing journeys come before the People and Mass Times journeys, because only
 * the subscription that `billing-checkout` starts makes Stripe's webhook assign the plan those
 * screens need. A journey that `needs` another is skipped if that one did not pass.
 */
export const JOURNEYS: readonly Journey[] = [
  authOwner,
  authInvitePasskey,
  authBackup,
  billingReadonly,
  billingCheckout,
  settings,
  peopleContacts,
  peopleFamily,
  engagementMassTimes,
  engagementPublic,
];
