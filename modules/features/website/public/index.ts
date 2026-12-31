import { defineAuditAction, defineAuditPurpose } from "@community-hub/kernel/module";

defineAuditAction("website.permission.denied");
defineAuditPurpose("website.permission.denied");
defineAuditAction("website.site.created");
defineAuditPurpose("website.site.created");
defineAuditAction("website.site.removed");
defineAuditPurpose("website.site.removed");

export { default as websiteModule } from "../module.manifest.js";
export { WebsiteError, type WebsiteErrorCode } from "../domain/error.js";
export { isWebsiteLabel } from "../domain/label.js";
export type {
  AddressCheck,
  ProviderAnswer,
  ProviderProgress,
  ProviderRefusal,
  ProviderSite,
  ProviderState,
  WebsiteProvider,
} from "../domain/provider.js";
export {
  WEBSITE_PROBLEMS,
  WEBSITE_STATES,
  type WebsiteProblem,
  type WebsiteState,
} from "../domain/states.js";
export {
  createWebsiteService,
  type WebsiteEvent,
  type WebsiteService,
  type WebsiteServiceDeps,
  type WebsiteView,
} from "../infrastructure/service.js";
export type { WebsiteRecord, WebsiteScope } from "../infrastructure/websites.js";
