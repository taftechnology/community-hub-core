import { defineAuditAction, defineAuditPurpose } from "@community-hub/kernel/module";

defineAuditAction("support.request.created");
defineAuditPurpose("support.request.created");
defineAuditAction("support.request.message_added");
defineAuditPurpose("support.request.message_added");
defineAuditAction("support.request.closed");
defineAuditPurpose("support.request.closed");
defineAuditAction("support.permission.denied");
defineAuditPurpose("support.permission.denied");
