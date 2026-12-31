import { defineAuditAction, defineAuditPurpose } from "@community-hub/kernel/module";

defineAuditAction("website.permission.denied");
defineAuditPurpose("website.permission.denied");
// Written for an operator of the Community Hub team, in the community's own record.
defineAuditAction("website.site.assigned");
defineAuditPurpose("website.site.assigned");
defineAuditAction("website.site.unassigned");
defineAuditPurpose("website.site.unassigned");

export { default as websiteModule } from "../module.manifest.js";
export type {
  ListedSite,
  ProviderAnswer,
  ProviderRefusal,
  ProviderSite,
  ProviderState,
  WebsiteProvider,
} from "../domain/provider.js";
export { WEBSITE_STATES, type WebsiteState } from "../domain/states.js";
export {
  createWebsiteService,
  type WebsiteChange,
  type WebsiteChangeError,
  type WebsiteService,
  type WebsiteServiceDeps,
} from "../infrastructure/service.js";
export type { WebsiteRecord, WebsiteScope } from "../infrastructure/websites.js";
