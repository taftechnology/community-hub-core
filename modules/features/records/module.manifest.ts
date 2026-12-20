import { defineModule } from "@community-hub/kernel/module";

// The architecture's `records` module: records, certificates and certificate requests. This chunk
// (A10d3c) adds only certificate requests; parish records and certificates join it later (B10).
export default defineModule({
  key: "records",
  version: 1,
  requires: ["core.access", "core.files", "core.people"],
  publishes: [],
  subscribes: [],
  ports: [],
  features: [],
  permissions: ["certifications.manage"],
  dataClasses: {
    "certificate_requests.org_id": "internal",
    "certificate_requests.community_id": "internal",
    "certificate_requests.id": "internal",
    "certificate_requests.reference_no": "internal",
    "certificate_requests.contact_id": "internal",
    "certificate_requests.user_id": "internal",
    "certificate_requests.is_child": "internal",
    // A certificate is a religious record (architecture §12.1): the type and the person are
    // restricted. A child's three fields are one object under the request's own key.
    "certificate_requests.document_type": "restricted",
    "certificate_requests.details": "restricted",
    "certificate_requests.child_details": "restricted",
    "certificate_requests.delivery_method": "internal",
    "certificate_requests.status": "internal",
    "certificate_requests.estimated_days": "internal",
    // The id is internal; the PDF it names is restricted (a sacramental certificate).
    "certificate_requests.file_id": "internal",
    "certificate_requests.created_at": "internal",
    "certificate_requests.updated_at": "internal",
    "certificate_request_keys.org_id": "internal",
    "certificate_request_keys.community_id": "internal",
    "certificate_request_keys.id": "internal",
    "certificate_request_keys.request_id": "internal",
    "certificate_request_keys.wrapped": "internal",
    "certificate_request_keys.key_version": "internal",
    "certificate_request_keys.parent_key_id": "internal",
  },
});
