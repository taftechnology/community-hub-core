import type { Journey } from "../src/journey.js";
import { appMember } from "./app-member.js";
import { authBackup } from "./auth-backup.js";
import { authInvitePasskey } from "./auth-invite-passkey.js";
import { authOwner } from "./auth-owner.js";
import { authReset } from "./auth-reset.js";
import { billingReadonly } from "./billing.js";
import { billingCheckout } from "./billing-checkout.js";
import { engagementMassTimes } from "./engagement-mass-times.js";
import { engagementPublic } from "./engagement-public.js";
import { formsPublic } from "./forms-public.js";
import { giving } from "./giving.js";
import { listEmail } from "./list-email.js";
import { membership } from "./membership.js";
import { office } from "./office.js";
import { payments } from "./payments.js";
import { peopleChildren } from "./people-children.js";
import { peopleContacts } from "./people-contacts.js";
import { peopleFamily } from "./people-family.js";
import { pictures } from "./pictures.js";
import { settings } from "./settings.js";
import { shop } from "./shop.js";

/**
 * In run order. The billing journeys come before every journey that needs a plan, because only
 * the subscription that `billing-checkout` starts makes Stripe's webhook assign the plan their
 * screens need. A journey that `needs` another is skipped if that one did not pass.
 *
 * `office` comes early because its reminders go to everyone who can manage the screens, and each
 * later journey adds a Community Admin. The journeys that send the most email then come before
 * core's daily hold at 100.
 */
export const JOURNEYS: readonly Journey[] = [
  authOwner,
  authInvitePasskey,
  authBackup,
  authReset,
  billingReadonly,
  billingCheckout,
  office,
  listEmail,
  membership,
  shop,
  giving,
  payments,
  settings,
  peopleContacts,
  peopleFamily,
  peopleChildren,
  pictures,
  engagementMassTimes,
  engagementPublic,
  formsPublic,
  appMember,
];
