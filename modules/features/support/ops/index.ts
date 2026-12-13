// The operator's unscoped reads. This entry is imported by the ops API route file and nothing else
// (an import-boundary test pins it). The tenant-facing public entry does not export these.
export {
  INBOX_PAGE_SIZE,
  inboxFind,
  inboxList,
  locateRequest,
  type InboxPage,
  type InboxRow,
} from "../infrastructure/inbox.js";
