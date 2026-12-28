import type { KmsPort } from "@community-hub/crypto";
import type { VolunteersSealer } from "@community-hub/volunteers";

import { createFormSealer } from "./forms-sealer.js";

/**
 * The volunteers module never holds a key. Its sealer port is the forms sealer's shape (the people
 * module's community key session, opened once per transaction), so one request makes one KMS
 * `Decrypt`.
 */
export function createVolunteersSealer(options: {
  kms: () => KmsPort;
  keyArn: string;
}): VolunteersSealer {
  return createFormSealer(options);
}
