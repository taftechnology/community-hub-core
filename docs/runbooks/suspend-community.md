# Suspend a community

This runbook describes how a `platform_admin` operator suspends and unsuspends a community from the ops console, and what to do when Stripe collection does not match. The design is in [ADR 0027](../adr/0027-ops-console-first-owner.md).

## What a suspension does

- The community's staff can read but not write. A write answers `423`. A community that is also read-only for billing answers `402`.
- Its public content stays up.
- Stripe collection pauses only when every community of the organisation is suspended. Then the subscription's collection is set to `keep_as_draft`: invoices raised while paused stay as drafts.
- It does not close the community and does not change its slug, its data or its owner.

Close is not built. Do not use a suspension as a close.

## When to suspend

Only `platform_admin` can. Pick the reason that fits:

| Reason           | Use it when                                         |
| ---------------- | --------------------------------------------------- |
| `Non-payment`    | The client has not paid after the grace period.     |
| `Client request` | The client asked for the community to stop editing. |
| `Abuse`          | The community breaks the terms of use.              |
| `Other`          | None of these fit. Say why on the ticket.           |

Write the ticket system's id on the ticket. Use only that id as the ticket reference. Never put an address, a name or a slug in the reference.

## Suspend

1. Sign in to the ops console with your passkey.
2. Open the organisation from the directory and find the community.
3. Choose **Suspend…**, pick the reason and enter the ticket reference.
4. Read the dialog. It says whether Stripe collection will pause. Choose **Suspend and check my passkey** and approve the prompt.
5. Read the answer:

| Answer                                    | What it means and what to do                                                                                      |
| ----------------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| Suspended.                                | Done. Collection did not change, because another community is not suspended or there is no live subscription.     |
| Suspended. Stripe collection is paused.   | Done.                                                                                                             |
| Stripe billing may not have been updated. | The suspension stands. Check the organisation page, and use **Reconcile billing** (below) if it shows a mismatch. |
| This community is already suspended.      | Nothing was written. Reload the page. Someone else suspended it first.                                            |

## Unsuspend

1. Open the community and choose **Unsuspend…**. Enter the ticket reference.
2. Choose **Unsuspend and check my passkey** and approve the prompt.
3. If every community of the organisation was suspended, Stripe collection resumes.
4. Invoices raised while collection was paused stay as drafts in Stripe. Open the Stripe Dashboard and finalise or delete each one. The console does not touch them. Decide with the ticket owner: finalise what the client owes, and delete what the suspension made wrong.

## Reconcile billing

Use it when the organisation page shows a **Stripe collection** line where expected and actual differ, or a billing mismatch, for example after "Stripe billing may not have been updated".

1. Open the organisation and check the line. Expected `paused` means every community is suspended. Expected `active` means at least one is not.
2. Choose **Reconcile billing**, enter the ticket reference, and choose **Reconcile and check my passkey**.
3. "Done. Stripe collection is paused." or "Done. Stripe collection has resumed." means actual now matches expected. "Done. The number of communities billed has been updated." means only the number billed was wrong.
4. If Stripe still fails, check the Stripe Dashboard status, then try again. The line shows `unknown` when Stripe cannot be read. An organisation with no live self-serve subscription shows no line: there is nothing to reconcile.

## If you see a 409

A `409` on suspend or unsuspend means the community is already in that state. It is checked before anything is written, so nothing changed. Reload the page and read the state.

If another operator acted between the check and the write, the answer is also `409`, but the operator event stays and records your attempt, and nothing else changed. A `409` from the check before the event writes nothing.

## If the audit row fails

If the answer says the organisation's own audit log could not be written, the suspension stands. The operator event and the suspension history are the record. Tell the project owner by ticket reference.
