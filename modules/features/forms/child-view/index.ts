// A child's per-field View. This entry is imported by one API route file and nothing else (an
// import-boundary test pins it). The tenant-facing public entry does not export these.
export {
  CHILD_ATTACHMENT_PURPOSE,
  CHILD_ATTACHMENT_SQL,
  openChildAttachment,
  openChildField,
  prepareChildAttachment,
  prepareChildView,
  recordChildAttachmentDenial,
  recordChildViewFactorRefusal,
  type ChildAttachment,
  type ChildAttachmentResult,
  type ChildViewAccess,
  type ChildViewInput,
  type ChildViewRefusal,
  type ChildViewResult,
} from "../infrastructure/child-view.js";
