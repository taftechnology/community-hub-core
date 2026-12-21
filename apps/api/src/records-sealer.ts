import type { KmsPort } from "@community-hub/crypto";
import type { RecordsSealer } from "@community-hub/records";

import { createFormSealer } from "./forms-sealer.js";

/**
 * The records module never holds a key. Its sealer port is the forms sealer's shape (the people
 * module's community key session, opened once per transaction), so one request makes one KMS
 * `Decrypt`. A certificate request's own key is made and opened through the same session, as a
 * form submission's is (ADR 0042 point 2).
 */
export function createRecordsSealer(options: {
  kms: () => KmsPort;
  keyArn: string;
}): RecordsSealer {
  return createFormSealer(options);
}
