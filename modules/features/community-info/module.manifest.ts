import { defineModule } from "@community-hub/kernel/module";

export default defineModule({
  key: "community-info",
  version: 1,
  requires: ["core.access", "core.files"],
  publishes: [],
  subscribes: [],
  ports: [],
  permissions: ["settings.manage"],
  dataClasses: {
    "community_profiles.org_id": "internal",
    "community_profiles.community_id": "internal",
    // The site title, site description and logo key are public: the App Registry's public directory serves them (A10b). The address, phone, emergency phone and email are public too: the Parish Hub app's contact screen serves them (A10c). The rest stay internal until a later chunk publishes a field.
    "community_profiles.site_title": "public",
    "community_profiles.site_description": "public",
    "community_profiles.denomination": "internal",
    "community_profiles.mission_statement": "internal",
    "community_profiles.description": "internal",
    "community_profiles.physical_address": "public",
    "community_profiles.mailing_address": "internal",
    "community_profiles.phone": "public",
    "community_profiles.emergency_phone": "public",
    "community_profiles.fax": "internal",
    "community_profiles.general_email": "public",
    "community_profiles.website": "internal",
    "community_profiles.time_zone": "internal",
    "community_profiles.logo_file_id": "internal",
    "community_profiles.logo_public_key": "public",
    "community_profiles.version": "internal",
    "community_profiles.updated_at": "internal",
    "community_profiles.updated_by_user_id": "internal",
  },
});
