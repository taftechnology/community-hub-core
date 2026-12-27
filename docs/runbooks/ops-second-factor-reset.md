# Ops second-factor reset

This runbook describes how a `platform_security` operator resets a person's second factor from the ops console, how to check who is asking, and how the project owner reconciles a reset that stopped part-way. It also covers clearing an account the importer reported as in use, and issuing a set-up code. The design is in [ADR 0023](../adr/0023-staff-2fa-recovery.md), [ADR 0024](../adr/0024-staff-2fa-setup-code.md) and [ADR 0050](../adr/0050-set-up-codes-for-resets-and-invitees.md).

## Purpose and safety

The reset removes a person's authenticator app, tenant passkeys and backup codes, and signs them out of the admin. It marks the account, so no new factor can be set up without a set-up code, and shows you that code once. It also removes every `community_admin` role they hold. It does not touch an operator passkey, an operator grant or an operator session.

Resetting the wrong person's second factor lets someone else claim their account. So the identity check below is part of the reset, not a courtesy.

- **Only `platform_security` operators run it.** `platform_admin` and `platform_support` cannot.
- **You never see the person's name, organisations or roles.** The screen answers "done", with the set-up code, or a refusal.
- **Never put an address, name, organisation, code or hostname in a ticket reference, in evidence or in a message.** The ticket reference is the ticket system's own id, 3 to 32 letters, digits and dashes.
- **Evidence is statuses and counts only.**

## When to use it

Use the support reset when the person cannot be reset in the product:

- The person is a member of more than one organisation. An owner or admin who tries gets "Only Community Hub support can reset this person's two-factor."
- The person is the only owner of their organisation. No one else in the organisation can reset them.
- The organisation has no owner or admin who can act (for example, they are away, or they are the person who is locked out).
- The importer reported the account as in use. See "Clear an account the importer reported as in use" below.

Do not use it when an owner or admin of the person's organisation can reset them in Settings → Users & Roles. Ask them to do it.

## What you must never do

- Never ask the person for a code, a backup code, a set-up secret or a link, and never read one if it is sent to you.
- Never sign in as the person.
- Never take a phone number or address from the request as proof. Use the number on record.

## Check who is asking

Do this before you open the reset screen.

1. Call back the parish on the number on record. Do not use a number from the request or the ticket.
2. Where the organisation has another staff member, ask them to confirm the request. Use a channel other than the one the request arrived on.
3. If the person is the only owner and nobody else can confirm, rely on the call-back alone. If you cannot reach the parish on the number on record, stop. The organisation waits. Do not reset on a request you cannot verify.
4. Write the ticket system's id on the ticket and use only that id as the ticket reference.

## Cancel pending Community Admin invitations

Do this after the identity check and before you open the reset screen.

A `community_admin` invitation sent to the person before the reset is still valid after it, and the reset does not cancel invitations (ADR 0023). Accepting it also needs its own invitation code, and setting up a factor needs the set-up code, so an inbox alone does not accept it (ADR 0050). Revoke it anyway, as an extra precaution.

1. Ask the parish to revoke any pending invitation that would give the person `community_admin`, in every community of every organisation they belong to. Ask the person which organisations those are, and whether any other organisation may have invited them. Ask each such organisation to revoke any pending `community_admin` invitation to the person. Contact each organisation on its number on record, never a number the person gives you. This step reduces the risk and does not remove it, because the person may not know about every invitation.
2. Ask the parish, and each other organisation from step 1, not to send them a new `community_admin` invitation until the person has signed in and set up their new factor.
3. Note on the ticket that you asked. Do not write the person's address, organisations or communities on it.

## Steps on the ops screen

1. Sign in to the ops console with your passkey. The link **Second-factor reset** shows only when your role is `platform_security`.
2. Open **Second-factor reset**.
3. Enter the person's sign-in address and the ticket reference. The screen checks the shape of both before it asks for your passkey.
4. Choose **Reset two-factor**. The dialog restates the effect. Choose **Reset and check my passkey**.
5. Approve the passkey prompt. It is for you, for this request, and it is good for 5 minutes. A second tap or an old prompt is refused.
6. Read the answer.

| Answer on the screen                                                                                                                                              | What it means and what to do                                                          |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------- |
| Done. They have been signed out of the admin.                                                                                                                     | The reset finished and the set-up code is shown. See "The code" below.                |
| This person has a passkey on another site. Nothing was changed. Ask the project owner to clear it first.                                                          | See "A passkey on another site" below.                                                |
| No account uses that address.                                                                                                                                     | Check the address with the person. Do not guess other addresses.                      |
| This person is a Community Hub operator. Their recovery goes to the project owner.                                                                                | See "The person is an operator" below.                                                |
| That is your own account. Ask another platform_security operator.                                                                                                 | You cannot reset yourself. Ask another `platform_security` operator.                  |
| Use a ticket reference of 3 to 32 letters, digits or dashes.                                                                                                      | Fix the ticket reference.                                                             |
| Your passkey check failed or took too long. Try again.                                                                                                            | Start again from the confirm dialog.                                                  |
| Something went wrong. Nothing about this person changed, or their admin roles were removed but their two-factor was not reset. Check the runbook, then try again. | Ask the project owner to run the two queries below. Then try again.                   |
| We couldn't confirm the result. Check the runbook before trying again.                                                                                            | The reset may have finished. Do not try again yet. See "If the answer is lost" below. |

### The code

The screen shows the set-up code once.

1. Read it to the person on the call-back, while they are on the call. Never send it by email or chat, and never write it on the ticket.
2. Choose **Done, hide the code**. It cannot be shown again. Leaving the screen removes it too.

The code works once and expires in 7 days. If it is lost, issue another with **Issue set-up code** (below). Do not reset again to get one. An operator who can also read the person's inbox could use the code to claim the account, so the call-back check is part of the reset (ADR 0024 O4).

### A passkey on another site

The screen says: "This person has a passkey on another site. Nothing was changed. Ask the project owner to clear it first." The route answered `409 other_passkey_remains`.

1. This attempt changed nothing. No operator event was written, no role was removed, and their factors and sessions are as before. The screen's "Nothing was changed" is about this attempt only: if an earlier attempt for this person stopped part-way (query (b)), the roles it removed stay removed.
2. Stop, and send the ticket to the project owner. Do not run the reset again to force it.
3. The project owner runs [Revoke an operator](ops-operator.md#revoke-an-operator) for that person. Only the project owner runs it. It works for a person who holds no operator role, and it does not touch their parish access.
4. The project owner answers on the ticket. Then run the reset again.

The revoke deletes only passkeys made for the ops console's present address. If the screen still shows the same message after it, stop and tell the project owner. For a person with no operator role the revoke writes no operator event, so the ticket is the record.

The admin's own reset follows the same rule. An owner or admin who tries gets "Only Community Hub support can reset this person's two-factor. Contact support.", so they send the person to support.

## What the person does next

After "Done", tell the person, on the ticket:

1. They are signed out of the admin everywhere. They get an email that says Community Hub support reset their two-factor and that they need a set-up code. The email never contains it.
2. They sign in with an email code, then enter the set-up code you read to them. The admin then asks them to set up an authenticator app or a passkey, and shows ten backup codes once. They keep the codes.
3. If they held the `community_admin` role, it was removed in every community and organisation. They ask an owner, an admin or a Community Admin of their community to grant it again. Until then they cannot View a child's details. An owner or admin can grant it to themselves. The parish sends a new `community_admin` invitation only after the person has set up their new factor.
4. If they did not ask for the reset, they reply to the ticket.

If a reset stopped before it finished (query (b) below lists it), the person's `community_admin` role is gone and their two-factor is not reset. Explain that to the parish before you try again.

## Clear an account the importer reported as in use

The Laravel importer creates and marks every staff account it imports, so that nobody can set up a first factor on it without a set-up code. It never attaches an account that already has a factor. It reports each one by user id as "in use". This happens when someone signed in before the import, or when an invitee set up a factor before accepting an invitation elsewhere. The project owner passes you the ticket reference. The design is in [ADR 0024](../adr/0024-staff-2fa-setup-code.md).

Do this in one session with the person on the phone.

1. Check who is asking, as in "Check who is asking" above: the identity check and the call-back on the number on record.
2. Open **Second-factor reset**, enter the address and the ticket reference, and run the reset as above.
3. If the screen says they have a passkey on another site, this attempt changed nothing, but roles that an earlier stopped attempt removed stay removed. Follow "A passkey on another site" above.
4. After "Done", read the set-up code to the person while they are still on the call.
5. Tell the project owner, by ticket reference, that the account is cleared, so the import re-runs for it.

The reset removes the person's `community_admin` roles, as for any support reset. They ask an owner, an admin or a Community Admin to grant the role again after they have set up their factor.

## Issue a set-up code

A marked account has no second factor and cannot set one up until a set-up code is accepted. Both resets show the code themselves, so use this only when there is no code to hand: an account that was marked without one, or a code that was lost or expired. In the product an owner or admin issues the code. Use this screen for people the product cannot serve:

- a new or imported organisation's first owner, after `provision-owner` ran for them;
- a sole owner;
- a person who belongs to two organisations;
- a person you reset, whose code was lost or has expired.

Do not use it when an owner or admin of the person's organisation can issue the code in Settings → Users & Roles. Ask them to do it.

1. Check who is asking. Call the person back on the number on record, not a number from the request or the ticket, as in "Check who is asking" above. If you cannot verify the person, stop.
2. Write the ticket system's id on the ticket and use only that id as the ticket reference.
3. Sign in to the ops console with your passkey. The link **Issue set-up code** shows only when your role is `platform_security`.
4. Enter the person's sign-in address and the ticket reference. Choose **Issue set-up code**, confirm, and approve the passkey prompt.
5. The screen shows the code once. Read it to the person by phone, while they are on the call. Never send it by email, chat or the ticket, and never write it on the ticket.
6. Choose **Done, hide the code**. The code is gone from the screen and cannot be shown again.

The code works once and lasts 7 days. Issuing again replaces the earlier code and gives five new tries. The person gets a notice email that says a code was issued. It never contains the code. The person signs in with an email code, enters the set-up code, then sets up an authenticator app or a passkey.

| Answer on the screen                                                                                         | What it means and what to do                                                                         |
| ------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------- |
| This person does not need a set-up code. They are not waiting for one, or they already have a second factor. | The account is not marked, or it has a factor. Do not reset them to force it. Ask the project owner. |
| No account uses that address.                                                                                | Check the address with the person. Do not guess other addresses.                                     |
| This person is a Community Hub operator. Their recovery goes to the project owner.                           | See "The person is an operator" below.                                                               |
| That is your own account. Ask another platform_security operator to issue the code.                          | Ask another `platform_security` operator.                                                            |

The operator never signs in as the person. Issuing is recorded in the ops audit with the ticket reference. It writes no row in any organisation's audit log and does not remove `community_admin`.

An issuer who can also read the person's inbox can claim the account, so the call-back check is part of the issue, not a courtesy (ADR 0024 O4).

## The person is an operator

A person who holds an operator grant (active, or enrolled and not yet expired) is refused by both resets. The project owner does this, not the operator:

1. The project owner revokes the operator grant with the `ops-operator` one-off ([ops-operator](ops-operator.md), [ADR 0015](../adr/0015-interim-operator-recovery.md)).
2. The operator who has the ticket runs the reset again. It then runs like any other.

A refusal at the first step changes nothing. A refusal at the last step (an operator grant appeared in between) leaves the person's `community_admin` roles removed, and a retry does not put them back.

## Before the first production support reset

The support reset finds a person's `community_admin` grants through their organisation memberships. The membership foreign keys are `NOT VALID` (migration `0020`), so a grant from before that migration could have no membership, and the reset would miss it. There were none in any environment on 2026-11-19. The project owner confirms there are none in production before the first support reset there.

For every community listed by `select id, organisation_id from platform.communities`, run this in one transaction as the `migrator` role, with the community's two ids in place of the placeholders. Roll the transaction back at the end.

```sql
select set_config('app.org_id', '<organisation id>', true);
select set_config('app.community_id', '<community id>', true);
select crg.org_id, crg.community_id, crg.id as grant_id, crg.user_id
from app.community_role_grants crg
left join app.organisation_members om
  on om.org_id = crg.org_id
 and om.user_id = crg.user_id
where om.user_id is null;
```

The expected answer is no rows for every community. Keep only the row counts as evidence. If any row comes back, do not run a support reset in production. Tell the project owner. Never paste the ids into a ticket or a pull request.

## Reconciliation queries

A support reset runs in three steps (ADR 0023): the operator event is written, then the roles and the organisations' audit rows, then the factors and sessions. A step can fail after the one before it committed. These two queries find the attempts that stopped. The project owner runs them as the `migrator` role, which is the only role that can read `identity.support_reset_records`. Both read `identity` tables only and return an event id and a time. Neither returns an address or a person's id.

To find the ticket for an event id, read the `ticket_reference` column of `identity.operator_events` for that id.

### (a) Attempts that stopped at the roles step

```sql
select e.id::text as id, e.occurred_at
from identity.operator_events e
where e.action = 'second_factor_reset'
  and not exists (
    select 1
    from identity.support_reset_records r
    where r.operator_event_id = e.id
  )
order by e.occurred_at, e.id
```

A listed event is an attempt that stopped at the second step, the one that removes the roles and writes the audit rows. Nothing about the person changed. Do not replay it. The operator's retry made a new event. If the operator did not retry and the person is still locked out, ask the operator to run the reset again.

### (b) Attempts that stopped at the factors step

```sql
select e.id::text as id, e.occurred_at
from identity.operator_events e
join identity.support_reset_records r on r.operator_event_id = e.id
where e.action = 'second_factor_reset'
  and not exists (
    select 1
    from identity.second_factor_events s
    where s.operator_event_id = e.id
  )
  and not exists (
    select 1
    from identity.second_factor_events later
    where later.user_id = e.target_user_id
      and later.event = 'reset_by_support'
      and later.occurred_at > e.occurred_at
  )
order by e.occurred_at, e.id
```

A listed event is an attempt that stopped at the third step. The person's `community_admin` roles and the organisations' audit rows are done, but their factors and sessions are untouched, they are not marked and no code was made. They got no email. A passkey on another site that appeared during the reset stops it here too, and the next attempt then answers that. The operator runs the reset again, which makes a new event, unless the screen said "This person is a Community Hub operator. Their recovery goes to the project owner." A later reset of the same person that finished takes the earlier event off this list, because its own event pairs with the person's `reset_by_support` row. A later reset that finishes does not give the `community_admin` role back. After it, an owner, an admin or a Community Admin grants it again, as in "What the person does next" item 3.

A retry after a lost response, or after a stopped third step, writes another set of audit rows and, when it finishes, another `reset_by_support` row, another email and a new code that replaces the earlier one. Each row is true of the attempt that wrote it.

### An admin reset without its audit row

These two queries cover the support reset only. An admin reset (an owner or admin resetting a person in their own organisation) commits in `identity` first and writes its access audit rows second. If the second write fails, the route answers `500` with no code, and the reset and the mark stand. The code is deleted, so the owner or admin uses **Issue set-up code** on the person's row. The person still gets the reset email. The `reset_by_admin` row in `identity.second_factor_events` names both the resetter and the person. There is no query for it. Accepted (ADR 0023).

## If the answer is lost

If the screen says "We couldn't confirm the result. Check the runbook before trying again.", the reset may have finished. Do not try again yet.

1. Ask the project owner to run query (b), and query (a), and look for an event made at the time of your attempt (its `occurred_at`).
2. In query (a): it stopped at the second step. Nothing changed. Try again.
3. In query (b): it stopped at the third step. Explain the removed role to the parish, then try again. A later reset that finishes does not give the `community_admin` role back. After it, an owner, an admin or a Community Admin grants it again, as in "What the person does next" item 3.
4. In neither list, and an event exists for that time: it finished. Ask the person, on the ticket, whether they got the email and are signed out. Do not repeat the reset. The code went with the lost answer, so issue a new one ("Issue a set-up code").
5. No event for that time: it did not start. Try again.
