# Ops support requests

This runbook describes how an operator reads and answers a support request a community's staff sent from Help & Support, what to do on finding a child's details, and how the project owner turns the feature on in production. The design is in [ADR 0032](../adr/0032-support-requests-operator-read.md), building on [ADR 0031](../adr/0031-support-requests.md). The screens are in [`docs/ops-console.md`](../ops-console.md) (area 5b).

## Purpose and safety

A support request is a staff member's own message to Community Hub support. You may read the one you open, and nothing else in that community. Staff may have typed a child's details or another person's details despite the warning, so read with care.

- **Never copy text out of a request.** Do not paste it into a ticket, a chat, an email, a log or an AI tool. Write the reference (`SR-XXXX-XXXX-XXXX`) and nothing else on the ticket.
- **Never put personal details in an answer.** Staff see your answer as "Community Hub support". They never see your name.
- **Never read it for any other reason** than handling that request.
- Every open is recorded in the ops audit and in the community's own audit log, with your operator user id.

## Who can act

| Action                              | `platform_support` | `platform_admin`  | `platform_security` |
| ----------------------------------- | ------------------ | ----------------- | ------------------- |
| See the inbox and Find by reference | yes                | yes               | no                  |
| Open, answer, close, remove text    | yes, with passkey  | yes, with passkey | no                  |

The **Support requests** link shows only for those two roles, and only while the feature is on. If it is missing and your role is right, the feature is off in that environment.

## List and find

1. Sign in to the ops console with your passkey and open **Support requests**.
2. The list shows **Waiting on support** by default. Switch to **Answered**, **Closed** or **All**. Newest update first, 25 a page, **Load more** for the next.
3. To find one, type its reference into **Find by reference**. Spaces, dashes and case do not matter. A reference is unique only inside one organisation, so more than one match can appear. Pick by the organisation name.
4. The list and Find show no subject, message, sender name or address. They need no passkey.

## Open a request

1. Select the row. The page shows the reference, organisation, community, category, status and dates.
2. Read the notice. Choose **Show request** and approve your passkey prompt. It is for you and for this action only.
3. The subject and thread appear. They exist only in this page. Leaving or reloading it hides them again, and opening again needs another passkey check.
4. A request that is not found, or is in another organisation than the one in the address, shows "We couldn't find that request."

### On seeing a child's details, or anyone's personal details

Do this before anything else.

1. Use **Remove text** on the subject and on each message that holds the details. Confirm, then approve your passkey prompt. The text is deleted for everyone and cannot be brought back.
2. Answer the request. Say that you removed text because it held personal details. Do not repeat or describe them. Ask the staff member to send what they need without the details.
3. Write the reference on the ticket with the note "text removed, personal details". Nothing about the child.
4. If the details are about a child, tell the project owner the same day, with the reference only.

## Answer

1. Open the request (above). The **Message** field shows for an open or answered request.
2. Write the answer. Up to 5,000 characters. Do not include anyone's personal details.
3. Choose **Send answer** and approve your passkey prompt.
4. The message joins the thread and the status becomes **Answered**. The staff member gets an email with the reference only and no text. If the email fails the answer stands, and the staff member still sees it under Help & Support.
5. A staff follow-up sets the request back to **Open**, and it returns to **Waiting on support**.

## Close

1. Open the request. Choose **Close request**, confirm, and approve your passkey prompt.
2. A closed request takes no message from you or from the staff member. They can send a new one. Remove text stays available on a closed request.
3. If the answer says "This request was closed. Reload to see it.", the staff member closed it first. Reload.

## Remove text

Use it for personal details, as above, or when a staff member asks you to remove their text.

1. Open the request.
2. Choose **Remove text** beside the subject or a message, confirm, and approve your passkey prompt.
3. The thread shows "Text removed by Community Hub support" with the date. The staff member sees the same. Removing text that is already removed does nothing.

Remove text deletes the stored text at once. Copies already in the database's internal history and in the Sydney backups age out with them; they are not read by any screen.

## What staff see

Under **Help & Support** the staff member sees the status (Open, Answered or Closed), your answers labelled "Community Hub support", and "Text removed by Community Hub support" where you removed text. They never see your name, address or id. They can reply to an answered request, close their request, and remove their own text, including while their community is suspended or read-only for billing.

## If something goes wrong

- **"That passkey check didn't work. Try again."** The prompt was old or used already. Choose the action again and approve the new prompt.
- **A 404 on a request you can see in the list.** Reload the list. The link may name another organisation than the request's own.
- **Something went wrong.** Try again. The text you typed stays. If it repeats, tell the project owner with the reference and the time. Never paste the text.

## Turning it on in production

Production stays off until the milestone proof has passed on staging. The proof checks: a request is sent, it shows in the inbox, an operator opens it with a passkey, answers it, the staff side shows the answer, text is removed on both sides, the request is closed, and the answer email arrives with the reference only. All of it passed on 2026-12-26 (`day-one-proof`), so the steps below are open to the project owner.

After it passes:

1. Open a pull request that adds one line to `infra/regions/au/env/prod.tfvars`: `support_requests_enabled = true`. The chunk owner merges it once checks pass.
2. The project owner runs the production apply, as they run every production apply ([`apply-staging-au.md`](apply-staging-au.md) is the staging procedure; production is not applied from it). Agents never apply to production.
3. Check that the **Support requests** link shows for a `platform_support` operator and that Help & Support shows in the admin.

To turn it off again, set the value back to `false` in the same file and apply. Rows written while it was on stay in the database. The earlier code cannot read an answered request or removed text, so do not revert the code after use. Fix forward.
