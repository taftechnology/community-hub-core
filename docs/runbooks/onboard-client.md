# Onboard a new client

This runbook describes how a `platform_admin` operator creates a client's organisation, first community and first owner in the ops console, and how a `platform_security` operator gives the owner their set-up code. The design is in [ADR 0027](../adr/0027-ops-console-first-owner.md) and [ADR 0024](../adr/0024-staff-2fa-setup-code.md).

It replaces the `provision-owner` one-off for a client. The one-off stays for a new environment before any operator exists ([`apply-staging-au.md`](apply-staging-au.md), **Provision the first owner**).

## Before you start

- You need a `platform_admin` role for the create, and a `platform_security` role, held by you or by a colleague, for the set-up code.
- Have the client's organisation name, community name, community type and the owner's sign-in address.
- Write the ticket system's id on the ticket. Use only that id as the ticket reference. Never put an address, a name or a slug in a ticket reference.
- Slugs are permanent. A community slug cannot be changed once it exists. Agree both slugs with the client first.

## Create

1. Sign in to the ops console with your passkey. Choose **New community** on the directory.
2. Leave **Organisation** on new, or pick the client's existing organisation to add a community to it.
3. For a new organisation, enter its name and slug. Tick "This organisation will have several communities" only for a diocese or a group of parishes.
4. Enter the community name and slug, and pick the type. The vertical pack shows beside it.
5. For a new organisation, choose how the client will pay. **By card**: their staff can look but not change anything until the owner chooses a plan and pays. **By invoice**: they can work at once, and you set their plan yourself. An existing organisation isn't asked.
6. For a new organisation, enter the owner's sign-in address. An existing organisation takes no owner here.
7. Enter the ticket reference and choose **Create community**. Approve the passkey prompt.

| Answer                                                                                       | What it means and what to do                                                       |
| -------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| Created. The owner's account needs a set-up code.                                            | Done. Go to **Call back and issue the set-up code**.                               |
| Community created.                                                                           | Done, for an existing organisation.                                                |
| That slug is already used on the platform.                                                   | Choose another. Slugs are unique across the whole platform.                        |
| The organisation and community were created, but no owner could be attached to that address. | See **If the owner is unavailable**.                                               |
| A later step failed. Send the same form again to finish it.                                  | A later step failed. Send the same form again. Do not change a name, slug or type. |
| We couldn't confirm the result.                                                              | A repeat of the same form is safe. Send it again.                                  |

The address is never shown back. Do not write it on the ticket.

## Call back and issue the set-up code

A new owner's account is marked: it cannot set up a second factor until a set-up code is accepted. A `platform_security` operator issues it.

1. Call the client back on the number on record, never a number from the request. Confirm who they are and that they expect to be the owner.
2. Open **Issue set-up code** (the form also links to it), enter the owner's address and the ticket reference, and follow **Issue a set-up code** in [`ops-second-factor-reset.md`](ops-second-factor-reset.md).
3. Read the code to the owner by phone. They sign in with an email code, enter the set-up code, and set up their authenticator app or passkey.

## If the owner is unavailable

The answer `owner_unavailable` means the address already has a second factor, or the organisation already has a different owner. The organisation and community were created, but no owner is attached. You cannot learn which.

1. Do not guess other addresses.
2. Ask a `platform_security` operator to check the address, using [`ops-second-factor-reset.md`](ops-second-factor-reset.md). They tell you only whether it can be used.
3. Send the form again with a usable address. The organisation and community resume, because the retry matches them by slug and ignores the address. A resumed create must match the organisation's kind. If someone added a second community in the meantime, the organisation is now "several communities": tick that box when you send the form again, or the answer is `slug_taken`.
4. If the address has a second factor and the client still wants it, a `platform_security` operator clears it first, under the identity check in that runbook.

## If the answer is `incomplete`

The rows were not all written. Send the same form again. The retry finds the organisation and community by slug and runs the steps that are left. A different name, type or organisation for an existing slug is refused as a taken slug.

## After onboarding

- Check the new community on the directory. A name shows beside the slug.
- For a client who pays by invoice, set the plan and any add-ons in the organisation page's **Modules** panel, with the ticket reference. Its communities get the plan's modules within a minute.
- For a client who pays by card, the plan comes from Stripe. The owner chooses it in the parish admin, under Settings, General. Before they pay, set any special price, and mark the setup fee paid or waive it, in the **Plan, price and setup fee** panel. A special price is for one plan, and isn't used if they buy the other.
- To change how a client pays, use **Change how they pay** in the same panel, with the ticket reference. It needs permission to edit billing. Changing to card stops their staff making changes straight away, until they pay, so agree the time with the client first. Changing to invoice is refused while they have a live card subscription: cancel it in Stripe first.
- A client created before 30 December 2026 may show "By invoice (not set yet)". They pay by invoice until someone changes it.
- To rename an organisation or community, change its type or pack, or add a community type, use the organisation page or **Community types**. The slug stays.
- To stop a community's staff editing, see [`suspend-community.md`](suspend-community.md).
