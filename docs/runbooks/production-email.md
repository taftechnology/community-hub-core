# Production email

How production starts sending email (ADR 0013, ADR 0046, ADR 0047). The project owner runs every step. Until step 7, production sends no broadcasts, announcements or newsletter confirmations, and the newsletter form answers that it's unavailable.

Print lengths and words only, never an account id, a zone id or a token.

## Before you start

- The production service is running, and its database is migrated.
- Client terms say that a parish must have permission to email its contacts.

## Steps

1. **Turn the mail resources on.** In a pull request, set `enable_ses = true` in `infra/regions/au/env/prod.tfvars`, and change the test that pins it to `false`. Merge, plan and apply. The plan adds the mail identity, its DNS records in the new zone, the configuration set, permission to send and to read the account's limits (`ses:GetAccount`), and two alarms. It must not add a proof inbox.
2. **Copy the mail records to the live DNS.** AWS checks the live domain. Until the cutover the new zone isn't attached to it (ADR 0041), so copy each record under `mail.` (three DKIM records, the bounce domain's MX and SPF, and DMARC) from the new zone to the domain's current DNS. Change no other record.
3. **Check them.** Both answers must be `SUCCESS`:

   ```bash
   aws sesv2 get-email-identity --profile ${AWS_PROFILE} --region ap-southeast-2 --email-identity "mail.${ZONE_NAME}" --query '[DkimAttributes.Status, MailFromAttributes.MailFromDomainStatus]' --output text
   ```

4. **Ask AWS for production sending.** In the SES console for Sydney, choose **Request production access**. Say that parishes email their own contacts, that every email has one-click unsubscribe, and that alarms watch bounces and complaints. Wait for approval. Before it, SES refuses every address that isn't verified, and a broadcast would count everyone as failed.
5. **Set the rate.** Read the account's limit:

   ```bash
   aws sesv2 get-account --profile ${AWS_PROFILE} --region ap-southeast-2 --query '[ProductionAccessEnabled, SendQuota.MaxSendRate, SendQuota.Max24HourSend]' --output text
   ```

   The first word must be `True`. Set `bulk_mail_per_second` in `prod.tfvars` to at most a quarter of the second number. The rate is for each task, and two run during a deploy, so sign-in codes always have room in each second. It doesn't protect the third number, the daily limit: see step 6.

6. **Check the daily limit.** Every email shares the account's daily limit. The service keeps half of it for sign-in codes and other single emails: at half, broadcasts, announcements, newsletter confirmations and [yearly statements](yearly-statements.md) wait. A message still waiting 48 hours after its time stops. So compare half of the daily limit with the emails you expect on the busiest day, such as Easter, and ask AWS for more if it's close. There is no cap for each community, so one large parish can use most of that half.
7. **Switch on.** In the same pull request set `broadcast_mail_enabled = true` and update its test. Merge, plan and apply. Send one broadcast in a test community to your own address, then use its unsubscribe link. The log must not show `send_brake_on`. If it does with an error class, the service can't read the limits, and nothing on a list is sent.
8. **Record reminders.** Staff get an email before a parish record is due only when `record_reminders_enabled = true` is in `prod.tfvars`. Turn it on the same way, when the project owner decides, and change the test that says the file doesn't mention it.
9. **Volunteer check reminders.** Staff get an email about volunteer checks that are running out only when `volunteer_reminders_enabled = true` is in `prod.tfvars`. Turn it on the same way, and change its test.
10. **Membership emails.** Members get the welcome, renewal and expired emails only when `membership_emails_enabled = true` is in `prod.tfvars`. Before that, a lawyer confirms the three emails under the Spam Act. Then turn it on the same way, and change its test. Receipts for online payments don't use this switch.
11. **Shop emails.** The buyer's receipt, the emails about an order's status and the alert to staff go only when `shop_emails_enabled = true` is in `prod.tfvars`. Turn it on the same way, and change its test, before `shop_payments_enabled` or in the same apply: while it is off, a buyer who has paid gets no receipt. Before parishes sell, an accountant confirms GST and the receipt's wording, and a lawyer confirms what a parish shop must show under the Australian Consumer Law.

## If an alarm goes off

The bounce alarm is at 2% and the complaint alarm at 0.1%, the levels AWS advises. AWS can pause the whole account, and that stops sign-in codes too.

1. Stop broadcasts: set `broadcast_mail_enabled = false` and apply. Sending stops after the email in hand, queued messages wait, and newsletter sign-ups are refused. A message more than 48 hours past its time won't be sent later.
2. Find which community sent just before the alarm, and ask them where the addresses came from.
3. Turn it on again when the rate has fallen below the alarm.

## Undo

Set `broadcast_mail_enabled = false` and apply. History and unsubscribe links keep working. Don't set `enable_ses = false` once production sends mail: that also removes sign-in codes.
