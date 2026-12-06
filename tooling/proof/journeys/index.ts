import type { Journey } from "../src/journey.js";
import { authBackup } from "./auth-backup.js";
import { authInvitePasskey } from "./auth-invite-passkey.js";
import { authOwner } from "./auth-owner.js";

/** In the spec's order. Journeys 4 to 7 are added by the next task. */
export const JOURNEYS: readonly Journey[] = [authOwner, authInvitePasskey, authBackup];
