// All fixed strings the ops console displays, matching docs/specs/2026-10-26-ops-console-ui.md.

// U6
export const SESSION_ENDED_MESSAGE = "Your session has ended. Sign in again.";

// U8
export const UNSUPPORTED_BROWSER_MESSAGE = "This browser is not supported.";

// U9
export const CEREMONY_CANCELLED_MESSAGE =
  "The passkey prompt was cancelled or timed out. Try again.";
export const CEREMONY_SAME_DEVICE_MESSAGE =
  "This device already has one of your passkeys. Use a different device or security key.";
export const CEREMONY_DEFAULT_MESSAGE = "This device could not complete the passkey step.";
export const GENERIC_ERROR_MESSAGE = "Something went wrong. Try again.";

// U10
export const SIGN_IN_BUTTON_LABEL = "Sign in with a passkey";
export const SIGN_IN_NOT_ACCEPTED_MESSAGE = "That passkey was not accepted.";
export const SIGN_IN_ENROL_LINK = "First time? Enrol with your codes";

// U11
export const ENROL_KEEP_OPEN_MESSAGE = "Keep this tab open and finish enrolment here.";
export const ENROL_CODE_SENT_MESSAGE = "If this address has an open grant, a code is on its way.";
export const ENROL_DIFFERENT_ADDRESS_LABEL = "Use a different address";
export const ENROL_ALREADY_ACTIVE_MESSAGE = "You already have two passkeys. Sign in.";
export const ENROL_WRONG_CODES_MESSAGE =
  "Those codes were not accepted. Each wrong try uses one of a small number of attempts.";
export const ENROL_SECOND_PASSKEY_MESSAGE =
  "Add a second passkey on a different device or security key.";
export const ENROL_COMPLETE_MESSAGE = "Enrolment complete. Sign in.";
export const ENROL_PASSKEY_NOT_SAVED_MESSAGE = "That passkey was not saved. Try again.";
export const ENROL_SESSION_ENDED_MESSAGE = "Your enrolment session ended. Start again.";
export const ENROL_SEND_CODE_BUTTON_LABEL = "Send code";
export const ENROL_VERIFY_BUTTON_LABEL = "Verify";
export const ENROL_CREATE_PASSKEY_BUTTON_LABEL = "Create passkey";
export const ENROL_STEP_1_HEADING = "Enrol";
export const ENROL_STEP_2_HEADING = "Enter your codes";
export const ENROL_STEP_3_HEADING = "Register your first passkey";
export const ENROL_STEP_4_HEADING = "Add a second passkey";
export const ENROL_EMAIL_LABEL = "Email";
export const ENROL_EMAIL_CODE_LABEL = "Email code";
export const ENROL_ENROLMENT_CODE_LABEL = "Enrolment code";

// U13
export const DIRECTORY_HEADING = "Directory";
export const DIRECTORY_TABLE_CAPTION = "Organisations";
export const DIRECTORY_COLUMN_ORGANISATION = "Organisation";
export const DIRECTORY_COLUMN_KIND = "Kind";
export const DIRECTORY_COLUMN_REGION = "Region";
export const DIRECTORY_COLUMN_COMMUNITIES = "Communities";
export const DIRECTORY_FORBIDDEN_MESSAGE = "Your role does not include the directory.";
export const DIRECTORY_TRUNCATED_MESSAGE = "Showing the first 500 organisations.";
export const DIRECTORY_EMPTY_MESSAGE = "No organisations yet.";
export const DIRECTORY_LOADING_MESSAGE = "Loading organisations…";
export const DIRECTORY_LOAD_ERROR_MESSAGE = "Could not load the directory.";
export const TRY_AGAIN_BUTTON_LABEL = "Try again";

// The "Before you start" checklist beside the second-factor reset and set-up code forms. The four
// steps repeat "Check who is asking" in docs/runbooks/ops-second-factor-reset.md.
export const BEFORE_YOU_START_HEADING = "Before you start";
export const BEFORE_YOU_START_STEPS = [
  "Call back on the number on record. Never use a number from the request or the ticket.",
  "Where there is another staff member, ask them to confirm, on a channel other than the one the request arrived on.",
  "If you cannot verify the request, stop.",
  "Use the ticket system's id as the ticket reference.",
] as const;
export const RESET_BEFORE_EXTRA_STEP =
  "Ask every organisation the person belongs to, on its number on record, to revoke any pending Community Admin invitation to them, and not to send a new one until they have set up their new factor. See the runbook.";
export const SETUP_BEFORE_EXTRA_STEP = "Read the code out on that call. Never email or message it.";
export const RESET_PANEL_TITLE = "Reset a person's two-factor";
export const SETUP_PANEL_TITLE = "Issue a set-up code";

// U16: the second-factor reset screen (spec "Support reset (ops console)")
export const RESET_HEADING = "Second-factor reset";
export const RESET_INTRO_MESSAGE =
  "Check who is asking by calling the parish back on the number on record, as the runbook says. Never ask for a code.";
export const RESET_EMAIL_LABEL = "Email address of the person";
export const RESET_TICKET_LABEL = "Ticket reference";
export const RESET_TICKET_HINT = "3 to 32 letters, digits or dashes";
export const RESET_BUTTON_LABEL = "Reset two-factor";
export const RESET_DIALOG_TITLE = "Reset two-factor for this person?";
export const RESET_DIALOG_DESCRIPTION =
  "Their authenticator app, admin passkeys and backup codes are removed. They are signed out of the admin and set up again at their next sign-in. Their community_admin roles are removed. You confirm with your own passkey next.";
export const RESET_DIALOG_CONFIRM_LABEL = "Reset and check my passkey";
export const RESET_DIALOG_CANCEL_LABEL = "Cancel";
export const RESET_DONE_MESSAGE = "Done. They have been signed out of the admin.";
export const RESET_NOT_FOUND_MESSAGE = "No account uses that address.";
export const RESET_OPERATOR_TARGET_MESSAGE =
  "This person is a Community Hub operator. Their recovery goes to the project owner.";
export const RESET_SELF_MESSAGE =
  "That is your own account. Ask another platform_security operator.";
export const RESET_TICKET_INVALID_MESSAGE =
  "Use a ticket reference of 3 to 32 letters, digits or dashes.";
export const RESET_EMAIL_INVALID_MESSAGE = "Enter the person's email address.";
export const RESET_PASSKEY_FAILED_MESSAGE =
  "Your passkey check failed or took too long. Try again.";
export const RESET_SERVER_ERROR_MESSAGE =
  "Something went wrong. Nothing about this person changed, or their admin roles were removed but their two-factor was not reset. Check the runbook, then try again.";
export const RESET_BAD_REQUEST_MESSAGE = "Check the address and try again.";
// The reset was sent and no answer came back, so it may or may not have been applied.
export const RESET_LOST_MESSAGE =
  "We couldn't confirm the result. Check the runbook before trying again.";
export const RESET_FORBIDDEN_MESSAGE = "Your role does not include the second-factor reset.";
// The "Mark for set-up code" option of the reset (spec D17).
export const RESET_MARK_LABEL = "Mark for set-up code";
export const RESET_MARK_HELP = "Use after clearing an account the importer reported as in use";
export const RESET_DIALOG_MARK_NOTE =
  "They are also marked for a set-up code: they need one from you before they can set up a new two-factor.";

// The issue set-up code screen (spec D16)
export const SETUP_HEADING = "Issue set-up code";
export const SETUP_INTRO_MESSAGE =
  "Check who is asking by calling the person back on the number on record, as the runbook says. The code is read out by phone and never sent by email.";
export const SETUP_EMAIL_LABEL = "Email address of the person";
export const SETUP_TICKET_LABEL = "Ticket reference";
export const SETUP_TICKET_HINT = "3 to 32 letters, digits or dashes";
export const SETUP_BUTTON_LABEL = "Issue set-up code";
export const SETUP_DIALOG_TITLE = "Issue a set-up code for this person?";
export const SETUP_DIALOG_DESCRIPTION =
  "A new set-up code is made for this person, and any earlier code stops working. The code is shown once and you read it to them by phone. You confirm with your own passkey next.";
export const SETUP_DIALOG_CONFIRM_LABEL = "Issue and check my passkey";
export const SETUP_DIALOG_CANCEL_LABEL = "Cancel";
export const SETUP_CODE_LABEL = "Set-up code";
export const SETUP_CODE_INSTRUCTION =
  "Read this code to the person on the phone number on record. It works once and expires in 7 days. It will not be shown again.";
export const SETUP_CODE_HIDE_LABEL = "Done, hide the code";
export const SETUP_BAD_REQUEST_MESSAGE =
  "Check the ticket reference and the address, and try again.";
export const SETUP_FORBIDDEN_MESSAGE = "Your role does not include issuing set-up codes.";
export const SETUP_NOT_REQUIRED_MESSAGE =
  "This person does not need a set-up code. They are not waiting for one, or they already have a second factor.";
export const SETUP_SELF_MESSAGE =
  "That is your own account. Ask another platform_security operator to issue the code.";

// The Operators screen (spec "ops-operators")
export const OPERATORS_HEADING = "Operators";
export const OPERATORS_INTRO_MESSAGE =
  "Everyone who can sign in here. Addresses are never shown: find a person by address, or use the ID.";
export const OPERATORS_TABLE_LABEL = "Operators";
export const OPERATORS_COLUMN_OPERATOR = "Operator";
export const OPERATORS_COLUMN_ROLES = "Roles";
export const OPERATORS_COLUMN_PASSKEYS = "Passkeys";
export const OPERATORS_COLUMN_LAST_SIGNED_IN = "Last signed in";
export const OPERATORS_COLUMN_GRANTED = "Granted";
export const OPERATORS_COLUMN_ACTIONS = "Actions";
export const OPERATORS_YOU_LABEL = "You";
export const OPERATORS_NEVER_SIGNED_IN = "Never";
export const OPERATORS_MATCH_LABEL = "Match";
export const OPERATORS_LOADING_MESSAGE = "Loading operators.";
export const OPERATORS_COPY_LABEL = "Copy ID";
export const OPERATORS_COPIED_MESSAGE = "ID copied.";
export const OPERATORS_ROLE_NAMES: Readonly<Record<string, string>> = {
  platform_admin: "Platform admin",
  platform_support: "Platform support",
  platform_security: "Platform security",
};
export const OPERATORS_STATUS_ACTIVE = "Active";
export const OPERATORS_STATUS_WAITING = "Waiting for enrolment";
export const OPERATORS_STATUS_CLOSED = "Enrolment window closed";
export const operatorsListHeading = (count: number): string => `Operators (${count})`;
export const OPERATORS_FIND_HEADING = "Find by email";
export const OPERATORS_FIND_DESCRIPTION =
  "Shows the operator's ID. The address isn't stored in the audit log.";
export const OPERATORS_FIND_LABEL = "Email address of the operator";
export const OPERATORS_FIND_BUTTON_LABEL = "Find";
export const OPERATORS_FIND_FOUND_MESSAGE = "Found. The matching row is marked.";
export const OPERATORS_FIND_NONE_MESSAGE = "No operator has this address.";
export const OPERATORS_GRANT_HEADING = "Grant operator";
export const OPERATORS_GRANT_DESCRIPTION =
  "They enrol with a code you give them. Every grant needs a ticket reference.";
export const OPERATORS_GRANT_EMAIL_LABEL = "Email address of the new operator";
export const OPERATORS_ROLES_LEGEND = "Roles";
export const OPERATORS_TICKET_LABEL = "Ticket reference";
export const OPERATORS_TICKET_HINT = "3 to 32 letters, digits or dashes";
export const OPERATORS_GRANT_BUTTON_LABEL = "Grant operator";
export const OPERATORS_ROLES_REQUIRED_MESSAGE = "Choose at least one role.";
export const OPERATORS_GRANT_DIALOG_TITLE = "Grant operator access?";
export const OPERATORS_GRANT_DIALOG_CONFIRM_LABEL = "Grant and check my passkey";
export const OPERATORS_DIALOG_CANCEL_LABEL = "Cancel";
export const OPERATORS_REVOKE_BUTTON_LABEL = "Revoke";
export const OPERATORS_REVOKE_HEADING = "Revoke operator access";
export const OPERATORS_REVOKE_SUBMIT_LABEL = "Revoke access";
export const OPERATORS_REVOKE_DIALOG_TITLE = "Revoke this operator's access?";
export const OPERATORS_REVOKE_DIALOG_DESCRIPTION =
  "Their roles end now. They are signed out of the ops console and their ops passkeys are deleted. You confirm with your own passkey next.";
export const OPERATORS_REVOKE_DIALOG_CONFIRM_LABEL = "Revoke and check my passkey";
export const OPERATORS_REVOKE_DONE_MESSAGE = "Done. Their access has ended.";
export const OPERATORS_RECOVER_BUTTON_LABEL = "Recover";
export const OPERATORS_RECOVER_HEADING = "Recover operator";
export const OPERATORS_RECOVER_SUBMIT_LABEL = "Recover operator";
export const OPERATORS_RECOVER_DIALOG_TITLE = "Recover this operator?";
export const OPERATORS_RECOVER_DIALOG_CONFIRM_LABEL = "Recover and check my passkey";
export const OPERATORS_ACTION_CANCEL_LABEL = "Cancel";
export const OPERATORS_CODE_HEADING = "Enrolment code";
export const OPERATORS_CODE_INSTRUCTION =
  "Give this code to the new operator by a private channel other than email: in person, by phone, or through a password manager share. It is shown once and works for 24 hours.";
export const OPERATORS_CODE_COPY_LABEL = "Copy code";
export const OPERATORS_CODE_COPIED_MESSAGE = "Code copied.";
export const OPERATORS_CODE_HIDE_LABEL = "Done, hide the code";
export const OPERATORS_PASSKEY_CANCELLED_MESSAGE = "Passkey check cancelled. Nothing was changed.";
export const OPERATORS_ADDRESS_INVALID_MESSAGE = "Enter the person's email address.";
export const OPERATORS_BAD_REQUEST_MESSAGE =
  "Check the ticket reference and the address, and try again.";
export const OPERATORS_FORBIDDEN_MESSAGE =
  "Your role does not allow this. Platform security access is given and removed only by a platform security operator.";
export const OPERATORS_SELF_MESSAGE = "That is your own account. Ask another operator to do this.";
export const OPERATORS_ALREADY_OPERATOR_MESSAGE =
  "This person already has that role. Choose another role, or recover with new roles.";
export const OPERATORS_ENROLMENT_OPEN_MESSAGE =
  "This person has an enrolment in progress. Let them finish it, or revoke and grant again.";
export const OPERATORS_LAST_HOLDER_MESSAGE =
  "This would leave the console without an active platform admin or platform security operator. Nothing was changed.";
export const OPERATORS_NOT_FOUND_MESSAGE =
  "That person is no longer an operator. Nothing was changed.";
export const OPERATORS_FAILED_MESSAGE =
  "Something went wrong. Check the table before trying again.";
export const OPERATORS_LOST_MESSAGE =
  "We couldn't confirm the result. Check the table, and the runbook, before trying again.";

// U14
export const SIGN_OUT_BUTTON_LABEL = "Sign out";
export const SIGN_OUT_NETWORK_ERROR_MESSAGE =
  "Could not confirm sign-out. Close the browser to end the session.";

// U15
export const CRASH_MESSAGE = "Something went wrong. Reload the page.";

// Behaviour 1
export const CHECKING_SESSION_MESSAGE = "Checking your session…";

// Communities, organisations and community types (spec "ops-communities")

// The directory
export const DIRECTORY_COLUMN_TYPE = "Type";
export const DIRECTORY_COLUMN_STATUS = "Status";
export const DIRECTORY_NEW_COMMUNITY_LABEL = "New community";
export const DIRECTORY_TYPE_FILTER_LABEL = "Type";
export const DIRECTORY_TYPE_FILTER_ALL = "All types";
export const DIRECTORY_STATUS_FILTER_LABEL = "Status";
export const DIRECTORY_STATUS_FILTER_ALL = "All communities";
export const DIRECTORY_STATUS_FILTER_SUSPENDED = "Suspended only";
export const DIRECTORY_NO_MATCH_MESSAGE = "No communities match the filters.";
export const DIRECTORY_NO_NAME_MESSAGE = "No name yet";
export const DIRECTORY_SUSPENDED_LABEL = "Suspended";
export const DIRECTORY_SEARCH_LABEL = "Search";
export const DIRECTORY_SEARCH_PLACEHOLDER = "Search by organisation or community name or slug";
export const DIRECTORY_INTRO_MESSAGE =
  "Every organisation and community in the Australian region. Names and slugs only: the ops console never shows people's details.";
export const DIRECTORY_ACTIVE_LABEL = "Active";
export const directoryListHeading = (count: number): string => `Organisations (${count})`;
export const DIRECTORY_STAT_ORGANISATIONS_LABEL = "Organisations";
export const DIRECTORY_STAT_COMMUNITIES_LABEL = "Communities";
export const DIRECTORY_STAT_SUSPENDED_LABEL = "Suspended communities";
export const DIRECTORY_STAT_TRUNCATED_HINT = "of the first 500";
export const KIND_SINGLE_LABEL = "Single community";
export const KIND_SEVERAL_LABEL = "Several communities";
export const SUSPENSION_REASON_LABELS: Record<string, string> = {
  non_payment: "Non-payment",
  client_request: "Client request",
  abuse: "Abuse",
  other: "Other",
};

// Fields and notices that the community screens share
export const TICKET_LABEL = "Ticket reference";
export const TICKET_HINT = "3 to 32 letters, digits or dashes";
export const TICKET_INVALID_MESSAGE =
  "Use a ticket reference of 3 to 32 letters, digits or dashes.";
export const PASSKEY_FAILED_MESSAGE = "Your passkey check failed or took too long. Try again.";
export const FORBIDDEN_MESSAGE = "Your role does not include this action.";
export const UNAVAILABLE_MESSAGE = "Community Hub could not do this just now. Try again.";
export const BAD_REQUEST_MESSAGE = "Check the form and try again.";
export const LOST_ANSWER_MESSAGE =
  "We couldn't confirm the result. Load the page again to see what happened before you try again.";
export const NO_NAME_YET_HINT = "No name yet";
export const SLUG_WARNING = "A slug cannot be changed later.";
export const LOADING_MESSAGE = "Loading…";
export const COMMUNITY_TYPES_LOAD_ERROR_MESSAGE = "Could not load the community types.";
export const NO_COMMUNITY_TYPES_MESSAGE = "No community types. Add one first.";

// The New community screen
export const NEW_COMMUNITY_HEADING = "New community";
export const NEW_COMMUNITY_ORGANISATION_LABEL = "Organisation";
export const NEW_COMMUNITY_NEW_ORGANISATION_OPTION = "New organisation";
export const NEW_COMMUNITY_ORGANISATIONS_ERROR_MESSAGE =
  "Could not load the existing organisations. You can still create a new organisation.";
export const NEW_COMMUNITY_ORG_NAME_LABEL = "Organisation name";
export const NEW_COMMUNITY_ORG_SLUG_LABEL = "Organisation slug";
export const NEW_COMMUNITY_SEVERAL_LABEL = "This organisation will have several communities";
export const NEW_COMMUNITY_NAME_LABEL = "Community name";
export const NEW_COMMUNITY_SLUG_LABEL = "Community slug";
export const NEW_COMMUNITY_TYPE_LABEL = "Type";
export const NEW_COMMUNITY_PACK_LABEL = "Pack (set by the type)";
export const NEW_COMMUNITY_EMAIL_LABEL = "First owner's email address";
export const NEW_COMMUNITY_EMAIL_HINT = "Only used to attach the owner. It is never shown again.";
export const NEW_COMMUNITY_SUBMIT_LABEL = "Create community";
export const NEW_COMMUNITY_CREATED_NEW_MESSAGE =
  "Created. The owner's account needs a set-up code before they can sign in.";
export const NEW_COMMUNITY_CREATED_EXISTING_MESSAGE = "Community created.";
export const NEW_COMMUNITY_SETUP_LINK = "Go to the set-up code screen";
export const NEW_COMMUNITY_SETUP_LINK_HINT = "A platform_security operator issues the code.";
export const NEW_COMMUNITY_VIEW_ORGANISATION_LINK = "View the organisation";
export const NEW_COMMUNITY_NAME_REQUIRED_MESSAGE = "Enter a name.";
export const NEW_COMMUNITY_SLUG_REQUIRED_MESSAGE = "Enter a slug.";
export const NEW_COMMUNITY_EMAIL_INVALID_MESSAGE = "Enter the owner's email address.";
export const NEW_COMMUNITY_TYPE_REQUIRED_MESSAGE = "Choose a type.";
export const NEW_COMMUNITY_SLUG_TAKEN_MESSAGE =
  "That slug is already used on the platform. Choose a different one.";
export const NEW_COMMUNITY_SLUG_INVALID_MESSAGE =
  "A slug is at least 3 characters of lower-case letters, digits and dashes, and not a reserved word.";
export const NEW_COMMUNITY_NAME_INVALID_MESSAGE = "A name is 1 to 120 characters.";
export const NEW_COMMUNITY_TYPE_UNKNOWN_MESSAGE = "That type is not on the list. Choose another.";
export const NEW_COMMUNITY_NOT_FOUND_MESSAGE = "That organisation no longer exists.";
export const NEW_COMMUNITY_OWNER_UNAVAILABLE_MESSAGE =
  "The organisation and community were created, but no owner could be attached to that address. Ask a platform_security operator to check the address with the runbook. Then send the form again with a usable address.";
export const NEW_COMMUNITY_INCOMPLETE_MESSAGE =
  "A later step failed. Send the same form again to finish it.";
export const NEW_COMMUNITY_LOST_MESSAGE =
  "We couldn't confirm the result. Send the same form again. A repeat is safe.";

// The organisation screen
export const ORGANISATION_NOT_FOUND_MESSAGE = "This organisation was not found.";
export const ORGANISATION_LOAD_ERROR_MESSAGE = "Could not load this organisation.";
export const ORGANISATION_HEADING = "Organisation";
export const ORGANISATION_BACK_LINK = "Back to the directory";
export const ORGANISATION_TERM_ID = "Organisation ID";
export const ORGANISATION_TERM_SLUG = "Slug";
export const ORGANISATION_TERM_KIND = "Kind";
export const ORGANISATION_TERM_REGION = "Region";
export const ORGANISATION_COMMUNITIES_HEADING = "Communities";
export const organisationCommunitiesHeading = (count: number): string => `Communities (${count})`;
export const ORGANISATION_DETAILS_HEADING = "Details";
export const ORGANISATION_COPY_SLUG_LABEL = "Copy slug";
export const ORGANISATION_SLUG_COPIED_MESSAGE = "Slug copied.";
export const ORGANISATION_EDIT_HEADING = "Edit";
export const ORGANISATION_NAME_LABEL = "Organisation name";
export const ORGANISATION_SAVE_LABEL = "Save organisation";
export const COMMUNITY_NAME_LABEL = "Community name";
export const COMMUNITY_TYPE_LABEL = "Type";
export const COMMUNITY_PACK_LABEL = "Pack";
export const COMMUNITY_TYPE_PACK_NOTE = "Changing the type does not change the pack.";
export const COMMUNITY_SAVE_LABEL = "Save community";
export const COMMUNITY_SLUG_NOTE = "The slug cannot be changed.";
export const SAVED_MESSAGE = "Saved.";
export const NOTHING_TO_SAVE_MESSAGE = "Nothing has changed.";
export const NAME_INVALID_MESSAGE = "A name is 1 to 120 characters.";
export const TYPE_UNKNOWN_MESSAGE = "That type is not on the list.";
export const PACK_UNKNOWN_MESSAGE = "That pack is not known.";
export const SAVE_NOT_FOUND_MESSAGE = "That record no longer exists. Load the page again.";

// Suspend and unsuspend
export const SUSPEND_BUTTON_LABEL = "Suspend";
export const UNSUSPEND_BUTTON_LABEL = "Unsuspend";
export const SUSPEND_REASON_LABEL = "Reason";
export const SUSPEND_REVIEW_LABEL = "Suspend…";
export const UNSUSPEND_REVIEW_LABEL = "Unsuspend…";
export const LIFECYCLE_CANCEL_LABEL = "Cancel";
export const SUSPEND_DIALOG_TITLE = "Suspend this community?";
export const SUSPEND_DIALOG_CONFIRM_LABEL = "Suspend and check my passkey";
export const UNSUSPEND_DIALOG_TITLE = "Unsuspend this community?";
export const UNSUSPEND_DIALOG_CONFIRM_LABEL = "Unsuspend and check my passkey";
export const DIALOG_CANCEL_LABEL = "Cancel";
export const STRIPE_SUSPEND_SENTENCE =
  "Stripe will not raise new charges while it is suspended. Invoices already open are still collected. Invoices raised while suspended are kept as drafts for you to decide on.";
export const SUSPENDED_SINCE_LABEL = "Suspended";
export const SUSPENDED_REASON_LABEL = "Reason";
export const SUSPENDED_DONE_MESSAGE = "Suspended.";
export const SUSPENDED_PAUSED_MESSAGE = "Suspended. Stripe collection is paused.";
export const UNSUSPENDED_DONE_MESSAGE = "Unsuspended.";
export const UNSUSPENDED_RESUMED_MESSAGE = "Unsuspended. Stripe collection has resumed.";
export const BILLING_FAILED_NOTE =
  "Stripe collection could not be updated. Use Reconcile billing on this page.";
export const AUDIT_FAILED_NOTE =
  "The organisation's own audit log was not updated. The operator record stands.";
export const ALREADY_SUSPENDED_MESSAGE = "This community is already suspended.";
export const NOT_SUSPENDED_MESSAGE = "This community is not suspended.";
export const LIFECYCLE_NOT_FOUND_MESSAGE = "This community no longer exists.";

// Billing collection
export const BILLING_HEADING = "Stripe collection";
export const BILLING_EXPECTED_LABEL = "Expected";
export const BILLING_ACTUAL_LABEL = "Actual";
export const BILLING_STATE_LABELS: Record<string, string> = {
  paused: "Paused",
  active: "Active",
  unknown: "Could not be read",
};
export const BILLING_MISMATCH_MESSAGE = "Billing does not match the communities' state";
export const RECONCILE_BUTTON_LABEL = "Reconcile billing";
export const RECONCILE_DIALOG_TITLE = "Reconcile billing for this organisation?";
export const RECONCILE_DIALOG_DESCRIPTION =
  "Stripe collection is set to match the communities: paused only when every community is suspended. You confirm with your own passkey next.";
export const RECONCILE_DIALOG_CONFIRM_LABEL = "Reconcile and check my passkey";
export const RECONCILE_PAUSED_MESSAGE = "Done. Stripe collection is paused.";
export const RECONCILE_RESUMED_MESSAGE = "Done. Stripe collection has resumed.";
export const RECONCILE_UNCHANGED_MESSAGE = "Nothing needed to change.";
export const RECONCILE_FAILED_MESSAGE =
  "Stripe collection could not be updated. Check Stripe, then try again.";

// Community types
export const COMMUNITY_TYPES_HEADING = "Community types";
export const COMMUNITY_TYPES_TABLE_CAPTION = "Community types";
export const COMMUNITY_TYPES_COLUMN_KEY = "Key";
export const COMMUNITY_TYPES_COLUMN_LABEL = "Label";
export const COMMUNITY_TYPES_COLUMN_PACK = "Default pack";
export const COMMUNITY_TYPES_COLUMN_COUNT = "Communities";
export const COMMUNITY_TYPES_ADD_HEADING = "Add a type";
export const COMMUNITY_TYPES_ADD_DESCRIPTION = "Platform admin only.";
export const COMMUNITY_TYPES_INTRO_MESSAGE =
  "A community type sets which vertical pack a new community starts with. Types can be added but not renamed here.";
export const communityTypesListHeading = (count: number): string => `Types (${count})`;
export const COMMUNITY_TYPES_KEY_LABEL = "Key";
export const COMMUNITY_TYPES_KEY_HINT =
  "Lower-case letters, digits and dashes, starting with a letter";
export const COMMUNITY_TYPES_LABEL_LABEL = "Label";
export const COMMUNITY_TYPES_PACK_LABEL = "Default pack";
export const COMMUNITY_TYPES_ADD_LABEL = "Add type";
export const COMMUNITY_TYPES_ADDED_MESSAGE = "Type added.";
export const COMMUNITY_TYPES_KEY_INVALID_MESSAGE =
  "A key starts with a letter and has 2 to 32 lower-case letters, digits or dashes.";
export const COMMUNITY_TYPES_LABEL_INVALID_MESSAGE = "A label is 1 to 60 characters.";
export const COMMUNITY_TYPES_PACK_UNKNOWN_MESSAGE = "That pack is not known.";
export const COMMUNITY_TYPES_KEY_TAKEN_MESSAGE = "That key is already used by another type.";

// Navigation
export const NAV_DIRECTORY_LABEL = "Directory";

// What the operator sees before a suspend or unsuspend (spec "Suspend and unsuspend").
export function suspendDialogDescription(community: string, withStripe: boolean): string {
  const base = `Staff of ${community} will be able to sign in and look, but not change anything. Its public website and app content stay up.`;
  return withStripe ? `${base} ${STRIPE_SUSPEND_SENTENCE}` : base;
}

export function unsuspendDialogDescription(community: string, withStripe: boolean): string {
  const base = `Staff of ${community} will be able to make changes again.`;
  return withStripe
    ? `${base} Stripe collection resumes. Invoices raised while it was suspended stay as drafts in Stripe: finalise or delete them in the Stripe Dashboard.`
    : base;
}

// The Audit page (spec "ops-operators")
export const AUDIT_HEADING = "Audit";
export const AUDIT_INTRO_MESSAGE =
  "What operators did, newest first. It shows the last 30 days; Load more goes further back. IDs only, never addresses.";
export const auditEventsHeading = (count?: number): string =>
  count === undefined ? "Events" : `Events (${count})`;
export const AUDIT_TABLE_LABEL = "Operator events";
export const AUDIT_COLUMN_WHEN = "When";
export const AUDIT_COLUMN_ACTION = "Action";
export const AUDIT_COLUMN_ACTOR = "Actor";
export const AUDIT_COLUMN_SUBJECT = "Subject";
export const AUDIT_COLUMN_ROLE = "Role";
export const AUDIT_COLUMN_TICKET = "Ticket";
export const AUDIT_COLUMN_REQUEST = "Request";
export const AUDIT_NOT_FROM_CONSOLE = "Not from the console";
export const AUDIT_NONE = "None";
export const AUDIT_FILTER_FORM_LABEL = "Filter the audit";
export const AUDIT_FILTER_ID_LABEL = "Operator or person ID";
export const AUDIT_FILTER_ID_HINT = "Matches the actor, the subject and the target.";
export const AUDIT_FILTER_ID_INVALID_MESSAGE =
  "Enter a full ID, for example from the Operators page.";
export const AUDIT_ROUTINE_LABEL = "Include routine sign-ins and sign-outs";
export const AUDIT_APPLY_LABEL = "Apply filters";
export const AUDIT_LOAD_MORE_LABEL = "Load more";
export const AUDIT_LOADING_MESSAGE = "Loading events.";
export const AUDIT_EMPTY_MESSAGE = "No events match these filters.";

// Plans and prices, GST settings and an organisation's billing (spec "ops-plan-prices")
export const PRICES_HEADING = "Plans and prices";
export const PRICES_INTRO_MESSAGE =
  "What clients are charged for each plan and for the setup fee. Amounts are set here, and Stripe holds the Price a client pays. Existing clients stay on their own Price.";
export const PRICES_TABLE_LABEL = "Prices by plan";
export const PRICES_COLUMN_PLAN = "Plan";
export const PRICES_COLUMN_AMOUNT = "Amount";
export const PRICES_COLUMN_LOOKUP = "Lookup key";
export const PRICES_COLUMN_SINCE = "Since";
export const PRICES_COLUMN_OLDER = "On an older Price";
export const PRICES_COLUMN_ACTIONS = "Actions";
export const PRICES_COLUMN_HISTORY = "History";
export const PRICES_NO_HISTORY_MESSAGE = "No history yet.";
export function historyViewText(plan: string): { visible: string; hidden: string } {
  return { visible: "View", hidden: ` history for ${plan}` };
}
// What each history row says about how the price came to be recorded.
const PRICE_REASON_TEXT: Record<string, string> = {
  tagged: "First recorded",
  created: "Price created",
  changed: "Price changed",
  synced: "Recorded from Stripe",
};
export function priceReasonText(reason: string): string {
  return PRICE_REASON_TEXT[reason] ?? reason;
}
export const PRICES_LOADING_MESSAGE = "Loading prices.";
export const PRICES_LOAD_ERROR_MESSAGE = "Could not load the prices.";
// Built from a constant so the source guard against logging calls does not misread the sentence.
const CONSOLE_WORD = "console";
export const PRICES_NOT_SET_MESSAGE = `Not set in the ${CONSOLE_WORD}. Tag current Prices.`;
export const PRICES_NOT_TAGGED_BANNER =
  "Prices are not tagged yet. Tag current Prices before changing a price.";
export const PRICES_NOT_APPLICABLE = "Not applicable";
export const PRICE_PLAN_NAMES: Record<string, string> = {
  starter: "Starter",
  growth: "Growth",
  setup_fee: "Setup fee",
};
export const PRICES_NO_LOOKUP_KEY = "None";
// The Actions cell of a plan with no Stripe lookup key: the command is shown as code.
export const PRICES_NO_LOOKUP_KEY_COMMAND = "billing-admin plan";
export const PRICES_NO_LOOKUP_KEY_BEFORE = "No Stripe lookup key. Set it with ";
export const PRICES_NO_LOOKUP_KEY_AFTER = ".";
export const PRICES_NO_LOOKUP_KEY_TEXT = `${PRICES_NO_LOOKUP_KEY_BEFORE}${PRICES_NO_LOOKUP_KEY_COMMAND}${PRICES_NO_LOOKUP_KEY_AFTER}`;
export function olderPriceText(count: number): string {
  return count === 1 ? "1 subscription" : `${count} subscriptions`;
}
export function unknownPriceText(count: number): string {
  return `${count} not yet known`;
}

export const TAG_PRICES_LABEL = "Tag current Prices";
export const CREATE_PRICE_LABEL = "Create a price";
export const CHANGE_PRICE_LABEL = "Change price";
export const SYNC_BUTTON_LABEL = "Sync from Stripe";
export const RECORD_BUTTON_LABEL = "Record";

export const BILLING_DIALOG_CANCEL_LABEL = "Cancel";
export const BILLING_DIALOG_BACK_LABEL = "Back";
export const BILLING_DIALOG_REVIEW_LABEL = "Review";
export const BILLING_DIALOG_PASSKEY_LABEL = "Confirm and check my passkey";

export const TAG_DIALOG_TITLE = "Tag current Prices?";
export const TAG_DIALOG_DESCRIPTION =
  "For each plan, this marks the active Price in Stripe and records it here as the first price. A Price that is already marked is skipped, so running it twice changes nothing. You confirm with your own passkey next.";
export const TAG_DONE_MESSAGE = "Done. Current Prices are tagged.";
export const TAG_STATUS_WORDS: Record<string, string> = {
  tagged: "tagged",
  unchanged: "already tagged",
  no_active_price: "Stripe has no active Price for it",
  no_lookup_key: "it has no Stripe lookup key. Set it with billing-admin plan.",
  unsupported_price: "Stripe's Price is not one the console can manage",
  price_busy: "another change is running, try again in a minute",
  stripe_failed: "Stripe did not accept the change",
  stripe_unknown: "Stripe did not answer, run Sync to check",
};
export function tagResultLine(plan: string, status: string): string {
  return `${plan}: ${TAG_STATUS_WORDS[status] ?? status}`;
}

export const AMOUNT_LABEL = "New amount in AUD";
export const AMOUNT_HINT = "Dollars and cents, for example 220.50. Do not include GST.";
export const AMOUNT_INVALID_MESSAGE =
  "Enter dollars and cents with no more than two decimal places, for example 220.50.";
export const AMOUNT_RANGE_MESSAGE = "Enter an amount from AUD 0.01 to AUD 100,000.00.";
export function changeDialogTitle(plan: string): string {
  return `Change the ${plan} price`;
}
export const CHANGE_DIALOG_DESCRIPTION =
  "The new Price is used for new sign-ups. Existing clients stay on their current Price.";
export function createDialogTitle(plan: string): string {
  return `Create a price for ${plan}`;
}
export const CREATE_DIALOG_DESCRIPTION =
  "Stripe has no Price for this plan yet. This creates it, and its Product if needed.";
export function reviewDialogTitle(plan: string): string {
  return `Confirm the ${plan} amount`;
}
export function reviewSentence(planAmount: string): string {
  return `The price will be ${planAmount}.`;
}
export function reviewWordsSentence(words: string): string {
  return `In words: ${words}.`;
}
export const PRICE_CHANGED_MESSAGE =
  "Done. New sign-ups pay the new price. Existing clients stay on their current Price.";
export const PRICE_CREATED_MESSAGE = "Done. The price is created.";

export const SYNC_HEADING = "Stripe compared with this console";
export const SYNC_MATCH_MESSAGE = "Matches Stripe.";
export const SYNC_NO_STRIPE_MESSAGE = "Stripe has no active Price for this lookup key.";
export const SYNC_NO_LOOKUP_KEY_MESSAGE = "No lookup key";
export const SYNC_UNSUPPORTED_MESSAGE =
  "Stripe's Price is not a plain monthly or one-off AUD amount, so it cannot be recorded here.";
export const SYNC_LOADING_MESSAGE = "Reading Stripe.";
export function syncDifferenceText(stripeAmount: string, consoleAmount: string | null): string {
  return consoleAmount === null
    ? `Stripe shows ${stripeAmount}; the console has nothing recorded.`
    : `Stripe shows ${stripeAmount}; the console last set ${consoleAmount}.`;
}
export const SYNC_UNREADABLE_AMOUNT = "a price with no fixed amount";
export const RECORD_DIALOG_TITLE = "Record Stripe's price?";
export const RECORD_DIALOG_DESCRIPTION =
  "This adds Stripe's current Price to the console's history, and marks it in Stripe if it is not marked yet. You confirm with your own passkey next.";
export const RECORD_DONE_MESSAGE = "Done. The console now records Stripe's price.";
export const RECORD_CURRENT_MESSAGE = "The console already records that price.";

export const GST_HEADING = "GST settings";
export const GST_DESCRIPTION =
  "Applies to new subscriptions. Existing ones keep their rate until you apply it on each organisation's page.";
export const GST_LOADING_MESSAGE = "Loading GST settings.";
export const GST_LOAD_ERROR_MESSAGE = "Could not load the GST settings.";
export const GST_NOT_SET_MESSAGE = "No GST settings yet.";
export const GST_RATE_LABEL = "GST rate";
export const GST_PRICES_LABEL = "Prices";
export const GST_SINCE_LABEL = "Since";
export const GST_EXCLUSIVE_WORDS = "Exclude GST. GST is added on top.";
export const GST_INCLUSIVE_WORDS = "Include GST.";
export const GST_CHANGE_LABEL = "Change GST settings";
export const GST_DIALOG_TITLE = "Change the GST settings";
export const GST_DIALOG_DESCRIPTION =
  "Existing subscriptions keep their rate until you apply the current GST settings on each organisation's page. You confirm with your own passkey next.";
export const GST_RATE_FIELD_LABEL = "GST rate in percent";
export const GST_RATE_FIELD_HINT = "From 0 to 50, for example 10 or 7.5.";
export const GST_RATE_INVALID_MESSAGE =
  "Enter a rate from 0 to 50 with no more than two decimal places.";
export const GST_BASIS_FIELD_LABEL = "Prices";
export const GST_BASIS_EXCLUSIVE_OPTION = "Do not include GST (added on top)";
export const GST_BASIS_INCLUSIVE_OPTION = "Include GST";
export const GST_CHANGED_MESSAGE =
  "Done. GST settings changed. Existing subscriptions keep their rate until you apply it on each organisation's page.";

export const ORG_BILLING_HEADING = "Plan, price and setup fee";
export const ORG_BILLING_LOADING_MESSAGE = "Loading billing.";
export const ORG_BILLING_LOAD_ERROR_MESSAGE = "Could not load the billing details.";
export const NO_BILLING_RECORD_MESSAGE = "No billing record";
export const ORG_BILLING_STATE_LABEL = "Billing state";
export const ORG_BILLING_MODE_LABEL = "Billing mode";
export const ORG_BILLING_PLAN_LABEL = "Plan";
export const ORG_BILLING_QUANTITY_LABEL = "Quantity";
export const ORG_BILLING_PRICE_LABEL = "Price";
export const ORG_BILLING_GST_LABEL = "GST rate";
export const ORG_BILLING_SETUP_LABEL = "Setup fee";
export const ORG_BILLING_NOT_RECORDED = "Not recorded";
export const ORG_BILLING_NONE = "None";
export const ORG_BILLING_STATE_WORDS: Record<string, string> = {
  invoiced: "Invoiced, not collected through Stripe",
  none: "No subscription yet",
  ok: "Paying",
  retrying: "Payment failed, Stripe is retrying",
  grace: "Payment overdue, in the grace period",
  read_only: "Read only until it is paid",
};
export const ORG_BILLING_MODE_WORDS: Record<string, string> = {
  self_serve: "Self-serve",
  invoiced: "Invoiced",
};
export const ORG_BILLING_GST_CURRENT = "The current GST settings";
export const ORG_BILLING_GST_OLD = "Not the current GST settings";
export const ORG_BILLING_SETUP_NOT_PAID = "Not paid";
export function setupPaidText(date: string): string {
  return `Paid on ${date}`;
}
export const APPLY_GST_LABEL = "Apply current GST settings";
export const APPLY_GST_DIALOG_TITLE = "Apply the current GST settings?";
export const APPLY_GST_DIALOG_DESCRIPTION =
  "This moves this organisation's subscription to the current GST rate. You confirm with your own passkey next.";
export const APPLY_GST_DONE_MESSAGE =
  "Done. This organisation's subscription uses the current GST settings.";
export const SETUP_PAID_LABEL = "Mark setup fee paid";
export const SETUP_PAID_DIALOG_TITLE = "Mark the setup fee paid?";
export const SETUP_PAID_DIALOG_DESCRIPTION =
  "Use this when the client paid the setup fee outside Stripe. It records today as the payment date and cannot be undone here. You confirm with your own passkey next.";
export const SETUP_PAID_DONE_MESSAGE = "Done. The setup fee is marked paid.";

// What each answer word of the billing routes says
export const BILLING_ERROR_MESSAGES: Record<string, string> = {
  price_busy: "Another change to this price is running. Try again in a minute.",
  price_changed: "Someone changed this price. Reload.",
  stripe_ahead: "Stripe has a price the console has not recorded. Run Sync first.",
  same_amount: "That is already the current price. Enter a different amount.",
  recorded_in_stripe_only: "Stripe has the new price. Run Sync to record it.",
  stripe_failed: "Stripe did not accept the change. Nothing was changed.",
  stripe_unknown:
    "Stripe did not answer, so the change may or may not have been made. Run Sync from Stripe to check before you try again.",
  not_tagged: "Prices are not tagged yet. Tag current Prices before changing a price.",
  price_exists: "Stripe already has a price for this plan. Tag current Prices instead.",
  unsupported_price:
    "Stripe's Price for this plan is not one the console can manage. Change it in the Stripe Dashboard.",
  already_paid: "The setup fee is already marked paid.",
  no_active_price: "Stripe has no active Price for this plan.",
  no_lookup_key:
    "This plan has no Stripe lookup key yet. Set it with billing-admin plan, then try again.",
  settings_missing: "There are no GST settings yet. Change the GST settings first.",
  not_linked: "This organisation has no Stripe subscription to change.",
  not_found: "No billing record was found.",
  unavailable: "Community Hub could not do this just now. Try again.",
  // The Modules panel
  organisation_not_found: "This organisation was not found.",
  community_not_found: "This community was not found in this organisation.",
  unknown_key: "That module is not one Community Hub knows.",
  not_entitled: "This organisation does not have that module, so it cannot be allocated.",
  unknown_plan: "That plan does not exist.",
  unknown_add_on: "That add-on does not exist.",
  expiry_out_of_range:
    "The end date must be from tomorrow to three years from today, in Sydney time.",
  plan_set_by_billing: "Stripe billing sets this organisation's plan. Change it there.",
  incomplete:
    "The change was made, but a community's record of it did not save. Run the same change again to finish.",
};

// Support requests (spec 2026-12-12-ops-support-requests, "Ops console: Support inbox" and
// "Ops console: Support request").
export const SUPPORT_NAV_LABEL = "Support requests";
export const SUPPORT_HEADING = "Support requests";
export const SUPPORT_REQUEST_HEADING = "Support request";
export const SUPPORT_DETAILS_HEADING = "Request";
export const SUPPORT_BACK_LABEL = "Back to Support requests";
export const SUPPORT_STATUS_FILTER_LABEL = "Status";
export const SUPPORT_FILTER_OPEN_LABEL = "Waiting on support";
export const SUPPORT_FILTER_ANSWERED_LABEL = "Answered";
export const SUPPORT_FILTER_CLOSED_LABEL = "Closed";
export const SUPPORT_FILTER_ALL_LABEL = "All";
export const SUPPORT_INBOX_NOTICE =
  "The inbox never shows a subject or a message. Open a request and show it with your passkey to read it.";
// The card title: the tab shown and how many rows the screen has loaded for it.
export const supportListHeading = (
  tab: "open" | "answered" | "closed" | "all",
  count?: number,
): string => {
  const name =
    tab === "open"
      ? SUPPORT_FILTER_OPEN_LABEL
      : tab === "answered"
        ? SUPPORT_FILTER_ANSWERED_LABEL
        : tab === "closed"
          ? SUPPORT_FILTER_CLOSED_LABEL
          : "All requests";
  return count === undefined ? name : `${name} (${count})`;
};
export const supportSearchHeading = (count: number): string => `Search results (${count})`;
export const SUPPORT_FIND_LABEL = "Find by reference";
export const SUPPORT_FIND_HINT =
  "For example SR-7KQ4-M2XD-9H3W. Spaces, dashes and case do not matter.";
export const SUPPORT_FIND_BUTTON_LABEL = "Find";
export const SUPPORT_FIND_CLEAR_LABEL = "Clear search";
export const SUPPORT_FIND_NONE_MESSAGE = "No request has that reference.";
export const SUPPORT_FIND_FORM_LABEL = "Find a request";
export const SUPPORT_TABLE_LABEL = "Support requests";
export const SUPPORT_COLUMN_REFERENCE = "Reference";
export const SUPPORT_COLUMN_ORGANISATION = "Organisation";
export const SUPPORT_COLUMN_COMMUNITY = "Community";
export const SUPPORT_COLUMN_CATEGORY = "Category";
export const SUPPORT_COLUMN_STATUS = "Status";
export const SUPPORT_COLUMN_SENT = "Sent";
export const SUPPORT_COLUMN_UPDATE = "Last update";
export const SUPPORT_EMPTY_MESSAGE = "No support requests here.";
export const SUPPORT_LOADING_MESSAGE = "Loading support requests…";
export const SUPPORT_RETRY_LABEL = "Retry";
export const SUPPORT_LOAD_MORE_LABEL = "Load more";
export const SUPPORT_STATUS_LABELS = {
  open: "Waiting on support",
  answered: "Answered",
  closed: "Closed",
} as const;
export const SUPPORT_CATEGORY_LABELS = {
  question: "A question about using Community Hub",
  problem: "Something isn't working",
  access: "Sign-in, users and roles",
  billing: "Billing and plan",
  other: "Something else",
} as const;

export const SUPPORT_OPEN_NOTICE =
  "Opening this request shows what the staff member wrote. If it contains a child's details or anyone else's personal details, remove that text first.";
export const SUPPORT_SHOW_REQUEST_LABEL = "Show request";
export const SUPPORT_SUBJECT_HEADING = "Subject";
export const SUPPORT_THREAD_HEADING = "Messages";
export const SUPPORT_AUTHOR_STAFF = "Staff member";
export const SUPPORT_AUTHOR_SUPPORT = "Community Hub support";
export const SUPPORT_REMOVED_BY_STAFF = "Text removed by the staff member";
export const SUPPORT_REMOVED_BY_SUPPORT = "Text removed by Community Hub support";
export const SUPPORT_REMOVE_TEXT_LABEL = "Remove text";
export const SUPPORT_REMOVE_SUBJECT_ARIA = "Remove the subject text";
export const SUPPORT_REMOVE_DIALOG_TITLE = "Remove this text?";
export const SUPPORT_REMOVE_DIALOG_DESCRIPTION =
  "The text is deleted for everyone and can't be brought back. The staff member sees that support removed it.";
export const SUPPORT_REMOVE_KEEP_LABEL = "Keep text";
export const SUPPORT_ANSWER_HEADING = "Answer";
export const SUPPORT_ANSWER_LABEL = "Message";
export const SUPPORT_ANSWER_HELP =
  "Don't include anyone's personal details. Staff see this as Community Hub support.";
export const SUPPORT_ANSWER_SEND_LABEL = "Send answer";
export const SUPPORT_ANSWER_EMPTY_MESSAGE = "Write a message to send.";
export const SUPPORT_ANSWER_TOO_LONG_MESSAGE = "Keep the message to 5,000 characters or fewer.";
export const SUPPORT_CLOSE_BUTTON_LABEL = "Close request";
export const SUPPORT_CLOSE_DIALOG_TITLE = "Close this request?";
export const SUPPORT_CLOSE_DIALOG_DESCRIPTION =
  "The staff member can't reply to a closed request. They can send a new one.";
export const SUPPORT_CLOSE_KEEP_LABEL = "Keep open";
export const SUPPORT_CLOSED_NOTICE = "This request is closed.";
export const SUPPORT_PASSKEY_FAILED_MESSAGE = "That passkey check didn't work. Try again.";
export const SUPPORT_NOT_FOUND_MESSAGE = "We couldn't find that request.";
export const SUPPORT_NOT_OPENED_MESSAGE = "Open the request before removing its text.";
export const SUPPORT_REQUEST_CLOSED_MESSAGE = "This request was closed. Reload to see it.";

// The shell: sidebar, header and the menu on narrow screens (spec 2026-12-13-ops-console-restyle).
export const SIDEBAR_LABEL = "Operations";
export const SIDEBAR_SITE_TITLE = "Community Hub operations";
export const SIGNED_OUT_SITE_TITLE = "Community Hub operations";
export const MENU_BUTTON_LABEL = "Menu";
// The header badge names the roles as "Platform admin, support, security": the first in full, the
// rest without this shared word.
export const ROLE_BADGE_PREFIX = "Platform ";

// Giving screens in the ops app.
export const GIVING_RECEIPT_HEADING = "Giving receipt wording";
export const GIVING_RECEIPT_NAV_LABEL = "Receipt wording";
export const GIVING_RECEIPT_INTRO =
  "The wording a gift receipt starts with when a community has not written its own. Changing it does not change a receipt that was already sent.";
export const GIVING_RECEIPT_LOADING_MESSAGE = "Loading the receipt wording.";
export const GIVING_RECEIPT_LOAD_ERROR_MESSAGE = "Could not load the receipt wording.";
export const GIVING_RECEIPT_NONE_MESSAGE = "No default wording has been set yet.";
export const GIVING_RECEIPT_CHANGE_LABEL = "Change the wording";
export const GIVING_RECEIPT_DIALOG_TITLE = "Change the default receipt wording";
export const GIVING_RECEIPT_DIALOG_DESCRIPTION =
  "This is the wording for every community that uses the default. You confirm with your own passkey next.";
export const GIVING_RECEIPT_FIELD_LABEL = "Receipt wording";
export const GIVING_RECEIPT_FIELD_HINT = "Up to 2,000 characters.";
export const GIVING_RECEIPT_INVALID_MESSAGE =
  "Enter the wording, in no more than 2,000 characters.";
export const GIVING_RECEIPT_CHANGED_MESSAGE = "Done. The default receipt wording changed.";
export const GIVING_RECEIPT_UPDATED_LABEL = "Last changed";
export const GIVING_WORDING_INVALID_MESSAGE =
  "The wording was refused. Check its length and try again.";
export const GIVING_NO_ACCOUNT_MESSAGE =
  "This community has no payments account yet, so there is nothing to confirm.";

export const GIVING_EMAILS_HEADING = "Stripe emails";
export const GIVING_EMAILS_DESCRIPTION =
  "A community can take gifts only once Stripe's own emails to its donors are switched off in Stripe, so donors get one receipt, from the community.";
export const GIVING_EMAILS_CONFIRM_LABEL = "Confirm Stripe emails are off";
export const GIVING_EMAILS_DIALOG_TITLE = "Confirm Stripe emails are off?";
export const GIVING_EMAILS_DIALOG_DESCRIPTION =
  "Confirm only after you have switched off Stripe's emails for this community's payments account in Stripe. You confirm with your own passkey next.";
export const GIVING_EMAILS_DONE_MESSAGE =
  "Done. The community can now be told its payments are ready.";

// Modules per community (spec 2026-12-14-ops-modules, "Behaviour")
export const MODULES_HEADING = "Modules";
export const MODULES_LOADING_MESSAGE = "Loading modules.";
export const MODULES_LOAD_ERROR_MESSAGE = "Could not load the modules.";
export const MODULES_SAVED_MESSAGE = "Saved. Communities see the change within a minute.";
export const MODULES_PLAN_HEADING = "Plan";
export const MODULES_PLAN_LABEL = "Plan";
export const MODULES_NO_PLAN = "No plan";
export const MODULES_SET_BY_BILLING = "Set by Stripe billing";
export const MODULES_SET_PLAN_LABEL = "Set plan";
export const MODULES_SET_PLAN_TITLE = "Set the plan?";
export const MODULES_SET_PLAN_DESCRIPTION =
  "Modules the new plan adds are allocated to every community. Modules it takes away are removed from every community. Other choices stay as they are.";
export const MODULES_ADD_ONS_HEADING = "Add-ons";
export const MODULES_NO_ADD_ONS = "There are no add-ons to choose from.";
export const MODULES_NONE_ON = "None";
export const MODULES_SAVE_ADD_ONS_LABEL = "Save add-ons";
export const MODULES_SAVE_ADD_ONS_TITLE = "Save the add-ons?";
export const MODULES_SAVE_ADD_ONS_DESCRIPTION =
  "This sets the full list of add-ons for the organisation. Modules that are added or lost change in every community.";
export const MODULES_EXCEPTIONS_HEADING = "Contract exceptions";
export const MODULES_NO_EXCEPTIONS = "No contract exceptions.";
export const MODULES_GRANT_LABEL = "Grant an exception";
export const MODULES_GRANT_TITLE = "Grant a contract exception?";
export const MODULES_GRANT_DESCRIPTION =
  "The organisation gets this module until the end of the day you choose. Every community gets it too.";
export const MODULES_GRANT_KEY_LABEL = "Module";
export const MODULES_GRANT_KEY_PLACEHOLDER = "Choose a module";
export const MODULES_GRANT_DATE_LABEL = "Last day";
export const MODULES_GRANT_DATE_HELP = "From tomorrow to three years from today, in Sydney time.";
export const MODULES_GRANT_NOTE_LABEL = "Note";
export const MODULES_GRANT_NOTE_HELP = "Not stored. The ticket reference is the record.";
export const MODULES_GRANT_INVALID_MESSAGE = "Choose a module and a last day.";
export const MODULES_REVOKE_LABEL = "Revoke";
export const MODULES_REVOKE_TITLE = "Revoke this exception?";
export const MODULES_REVOKE_DESCRIPTION =
  "The module is removed from every community unless the plan or an add-on still holds it.";
export const MODULES_ALLOCATION_HEADING = "Modules by community";
export const MODULES_NO_COMMUNITIES = "This organisation has no communities yet.";
export const MODULES_NOTHING_TO_ALLOCATE =
  "No plan, add-ons or exceptions yet, so no modules can be allocated.";
export const MODULES_COMMUNITY_COLUMN = "Community";
export const MODULES_TABLE_LABEL = "Modules by community";
export const MODULES_SCROLL_LABEL = "Modules by community, scrolls sideways";
export const MODULES_STATE_ON = "On";
export const MODULES_STATE_SWITCHED_OFF = "Switched off by the parish";
export const MODULES_STATE_NOT_ALLOCATED = "Not allocated";
export const MODULES_ALLOCATE_BUTTON = "Allocate";
export const MODULES_REMOVE_BUTTON = "Remove";
export const MODULES_REMOVE_DESCRIPTION =
  "The community's people stop seeing this module. Nothing is deleted. Turning it back on brings everything back.";
export const MODULES_ALLOCATE_DESCRIPTION =
  "The community's people see this module again. If the parish switched it off, it stays switched off.";
export const MODULES_ALL_LABEL = "Give every community all its modules";
export const MODULES_ALL_TITLE = "Give every community all its modules?";
export const MODULES_ALL_DESCRIPTION =
  "Every community gets every module this organisation has. Modules a parish switched off stay switched off.";
export const MODULES_EMPTY_COMMUNITY_WARNING =
  "This community has no modules. Use Give every community all its modules.";
export const modulesAllocateTitle = (module: string, community: string) =>
  `Allocate ${module} to ${community}?`;
export const modulesRemoveTitle = (module: string, community: string) =>
  `Remove ${module} from ${community}?`;
export const modulesCellLabel = (verb: string, module: string, community: string) =>
  `${verb} ${module} for ${community}`;
export const modulesExceptionUntil = (date: string) => `Holds until the end of ${date}`;

// Admin sessions (ADR 0034): an operator opens a community's admin from the organisation page.
export const OPEN_ADMIN_BUTTON_LABEL = "Open admin";
export const OPEN_ADMIN_DIALOG_TITLE = "Open this community's admin?";
export function openAdminDialogDescription(label: string): string {
  return `Opens the admin for ${label} in a new tab as Community Hub support. You can work only on the screens that hold no personal details, and every action is recorded.`;
}
export const OPEN_ADMIN_CONFIRM_LABEL = "Open admin and check my passkey";
export const OPEN_ADMIN_DONE_MESSAGE = "The admin opened in a new tab.";
export const OPEN_ADMIN_NO_ORIGIN_MESSAGE =
  "This console does not know where the admin is. Open it from the staging or production address.";
export const OPEN_ADMIN_BLOCKED_MESSAGE =
  "Your browser blocked the new tab. Allow pop-ups for this console and try again.";
export const OPEN_ADMIN_CLOSED_MESSAGE =
  "This community is suspended, so its admin cannot be opened.";
export const OPEN_ADMIN_FAILED_MESSAGE =
  "The admin session was not opened and nothing was handed off. Try again.";
export const ADMIN_SESSIONS_HEADING = "Your open admin sessions";
export const ADMIN_SESSION_END_LABEL = "End";
export const ADMIN_SESSION_ENDED_MESSAGE = "The admin session ended.";
export const ADMIN_SESSION_GONE_MESSAGE = "That admin session had already ended.";
export const ADMIN_SESSION_END_INCOMPLETE_MESSAGE =
  "The admin session ended, but its record could not be completed. Tell the project owner.";
