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

// U14
export const SIGN_OUT_BUTTON_LABEL = "Sign out";
export const SIGN_OUT_NETWORK_ERROR_MESSAGE =
  "Could not confirm sign-out. Close the browser to end the session.";

// U15
export const CRASH_MESSAGE = "Something went wrong. Reload the page.";

// Behaviour 1
export const CHECKING_SESSION_MESSAGE = "Checking your session…";
