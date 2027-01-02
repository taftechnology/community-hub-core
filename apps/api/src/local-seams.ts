// The entry a different composition root imports (`@community-hub/api/local-seams`). The image
// does not use it: the production entry point is `index.ts`, started with no overrides.
export {
  bindServices,
  buildRoutes,
  type BillingDeps,
  type BoundServices,
  type ServiceOverrides,
} from "./index.js";
export { startServer, type SignalSource } from "./server.js";
export type { GateRoute } from "./gate.js";
export type { ServiceEnv } from "./env.js";
export { isProofInboxDomain, readServiceEnv } from "./env.js";
export { SEED_CATALOGUE_ITEMS, TEST_MODE_PLACEHOLDER_AMOUNTS_CENTS } from "./billing-admin.js";
export {
  runProvisionOwner,
  type ProvisionOwnerDeps,
  type ProvisionOwnerResult,
} from "./provision-owner.js";
export { loadOpsStatic } from "./ops-static.js";
export { volunteerReminderText } from "./mail/ses-volunteer-reminder.js";
export { runOpsOperator } from "./ops-operator.js";
// For the local stack only (tooling/local-stack's bucket stand-in, `pnpm dev:local`). The image never
// imports this file, so the in-memory object store stays out of production.
export { FakeObjectStore } from "@community-hub/files/test-support";
