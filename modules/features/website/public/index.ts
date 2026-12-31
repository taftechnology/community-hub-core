import { defineAuditAction, defineAuditPurpose } from "@community-hub/kernel/module";

defineAuditAction("website.permission.denied");
defineAuditPurpose("website.permission.denied");

export { default as websiteModule } from "../module.manifest.js";
export type {
  ProviderAnswer,
  ProviderSite,
  ProviderState,
  WebsiteProvider,
} from "../domain/provider.js";
export { WEBSITE_STATES, type WebsiteState } from "../domain/states.js";
export {
  createWebsiteService,
  type WebsiteService,
  type WebsiteServiceDeps,
} from "../infrastructure/service.js";
export type { WebsiteRecord, WebsiteScope } from "../infrastructure/websites.js";
