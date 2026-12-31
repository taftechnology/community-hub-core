import { defineModule } from "@community-hub/kernel/module";

export default defineModule({
  key: "website",
  version: 1,
  requires: ["core.access"],
  publishes: [],
  subscribes: [],
  ports: ["WebsiteProvider"],
  features: ["website.jellycube"],
  permissions: ["website.manage", "website.edit"],
  dataClasses: {
    "websites.org_id": "internal",
    "websites.community_id": "internal",
    "websites.site_id": "internal",
    "websites.address": "public",
    "websites.state": "internal",
    "websites.first_published_at": "internal",
    "websites.last_published_at": "internal",
    "websites.created_at": "internal",
    "websites.updated_at": "internal",
    "websites.checked_at": "internal",
  },
});
