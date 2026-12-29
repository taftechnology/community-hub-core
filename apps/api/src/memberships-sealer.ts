import type { KmsPort } from "@community-hub/crypto";
import type { MembershipSealer } from "@community-hub/membership";

import { createFormSealer } from "./forms-sealer.js";

/**
 * The membership module never holds a key. Its sealer port is the forms sealer's shape (the people
 * module's community key session, opened once per transaction), so one request makes one KMS
 * `Decrypt`.
 */
export function createMembershipsSealer(options: {
  kms: () => KmsPort;
  keyArn: string;
}): MembershipSealer {
  return createFormSealer(options);
}
