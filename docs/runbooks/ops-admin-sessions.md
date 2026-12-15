# Runbook: admin sessions

[ADR 0034](../adr/0034-admin-sessions.md). An operator works inside one community's admin to do what the community asked.

## Before you start

- **Ticket.** You need a ticket for the community's request: their support request reference, or the ticket in our helpdesk. The ticket reference is 3 to 32 letters, digits or hyphens.
- **What you can do.** A session can use Module toggles, Service times, Bulletins, Notice Board, Events (without RSVPs) and Giving campaigns.
- **What you can't do.** It can't open contacts, families, groups, RSVPs, donors, users and roles, billing, or Giving settings. If the request needs one of those, tell the community it waits for a later release, or talk them through it.

## Open a session

1. In the ops console, open the organisation and find the community.
2. Choose **Open admin**, enter the ticket reference and confirm with your passkey.
3. The admin opens in a new tab, with the support banner. The link works once, within 60 seconds. If it expires, open it again from the console.

## While you work

- **Audit.** Everything you change is recorded in the community's audit log under your id.
- **Children's details.** Bulletins, notices and events must not hold children's details. If you find a child's details in one:
  - don't copy or repeat them;
  - tell the community through the ticket so their staff can remove them.

## End the session

- Choose **End session** in the banner, or **End** in the console's open-sessions list.
- Signing out of the ops console also ends it. It ends by itself after eight hours at most.
- Note in the ticket what you did.
