// A child's per-field View and PDF open. This entry is imported by one API route file and nothing
// else (an import-boundary test pins it). The tenant-facing public entry does not export these.
export {
  CHILD_FIELDS,
  openChildField,
  openPdfIn,
  prepareChildView,
  type ChildField,
  type ChildViewAccess,
  type ChildViewInput,
  type ChildViewRefusal,
  type ChildViewResult,
  type OpenPdfDeps,
  type OpenPdfResult,
} from "../infrastructure/child-view.js";
