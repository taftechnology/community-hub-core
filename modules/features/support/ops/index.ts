// The operator's unscoped reads and the operator's own functions. This entry is imported by the ops
// API route file and nothing else (an import-boundary test pins it). The tenant-facing public entry
// does not export these.
export {
  INBOX_PAGE_SIZE,
  inboxCounts,
  inboxFind,
  inboxList,
  locateRequest,
  type InboxCounts,
  type InboxPage,
  type InboxRow,
} from "../infrastructure/inbox.js";
export {
  operatorAddMessage,
  operatorCloseRequest,
  operatorGetRequest,
  operatorRemoveText,
  type OperatorContext,
  type OperatorRequestDetail,
} from "../infrastructure/requests.js";
