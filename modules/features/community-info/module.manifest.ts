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
    // Internal until A10c or lane C publishes a field; they reclassify what they serve.
    "community_profiles.site_title": "internal",
    "community_profiles.site_description": "internal",
    "community_profiles.denomination": "internal",
    "community_profiles.mission_statement": "internal",
    "community_profiles.description": "internal",
    "community_profiles.physical_address": "internal",
    "community_profiles.mailing_address": "internal",
    "community_profiles.phone": "internal",
    "community_profiles.emergency_phone": "internal",
    "community_profiles.fax": "internal",
    "community_profiles.general_email": "internal",
    "community_profiles.website": "internal",
    "community_profiles.time_zone": "internal",
    "community_profiles.logo_file_id": "internal",
    "community_profiles.logo_public_key": "internal",
    "community_profiles.version": "internal",
    "community_profiles.updated_at": "internal",
    "community_profiles.updated_by_user_id": "internal",
  },
});
