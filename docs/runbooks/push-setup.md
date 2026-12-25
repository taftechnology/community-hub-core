# Push notifications set-up

How an environment starts sending push notifications ([ADR 0048](../adr/0048-push-straight-to-apple-and-google.md), spec `docs/specs/2026-12-24-push-and-inbox.md`). The project owner runs every step. Until the last one, the app shows no notification switch, staff see "Notifications aren't switched on yet", and nothing is sent.

Core sends straight to Apple and Google. One secret, `<name>-push`, holds both keys. Never put a key in a variable file, a commit or a chat, and print lengths only.

## Before you start

- The app version that knows core's notifications, 1.3.0, is released ([`app-release.md`](app-release.md)). Older ones only know OneSignal, so nobody would get anything.
- For production: that version passed the proof in [`app-release.md`](app-release.md) on a real iPhone and a real Android phone, and the client terms name Apple and Google.
- An apply from this version has run, which creates the secret empty. It costs USD 0.40 a month.

## Steps, for each environment

Use separate keys for staging and production, so that either can be revoked alone.

1. **Apple's key.** In the Apple Developer account (Account Holder or Admin), open **Certificates, Identifiers & Profiles → Keys** and add a key with **Apple Push Notifications service**. Choose the **Production** environment and a **Topic Specific** key with the app's bundle id only. Choose Production for staging too: core only talks to Apple's production address, and TestFlight builds use it. Download the `.p8` file, which Apple gives once. Note the key id and the team id, 10 characters each.
2. **Google's key.** In the Google Cloud console, open the Firebase project of the Android app and check that the **Firebase Cloud Messaging API** is enabled. Make a custom role with one permission, `cloudmessaging.messages.create`, and a service account with only that role. Add a JSON key to it and download the file. Leave Google Analytics off.
3. **Put both in the secret,** in your own terminal. Staging's name is `ch-staging`. The two paths are the files you downloaded:

   ```bash
   read -r "APPLE_FILE?Path of the .p8 file: "
   ```

   ```bash
   read -r "GOOGLE_FILE?Path of Google's JSON file: "
   ```

   ```bash
   read -r "APPLE_TEAM?Apple team id: "
   ```

   ```bash
   read -r "APPLE_KEY?Apple key id: "
   ```

   ```bash
   jq -n --rawfile p8 "${APPLE_FILE}" --slurpfile g "${GOOGLE_FILE}" --arg team "${APPLE_TEAM}" --arg kid "${APPLE_KEY}" '{apple: {team_id: $team, key_id: $kid, private_key: $p8}, google: ($g[0] | {project_id, client_email, private_key})}' | aws secretsmanager put-secret-value --profile ${AWS_PROFILE} --region ap-southeast-2 --secret-id ch-staging-push --secret-string file:///dev/stdin --query 'length(VersionId)' --output text
   ```

   Check that a value exists without reading it. Expected: `1` or more.

   ```bash
   aws secretsmanager describe-secret --profile ${AWS_PROFILE} --region ap-southeast-2 --secret-id ch-staging-push --query 'length(VersionIdsToStages || `{}`)' --output text
   ```

   Then move both files into the password manager and delete the downloads.

4. **Switch it on.** In a pull request, set `enable_push = true` in the environment's variable file and change the test that says no variable file does. Merge, plan and apply. The plan changes the task definition and the service only. **Never apply this while the secret is empty: the service can't start.** The log must not show `push_keys_invalid`. If it does, the secret's value is wrong: repeat step 3 and start a new task.
5. **Name the project.** In the ops console, open the app under **Mobile apps**. Check its iPhone bundle id, and put the Google project id in the push app id. It must be the `project_id` in Google's file. Within a minute the app's settings show the switch for each community that has the app and `communications.push` in its plan.

## Check it with one phone of each kind

Use a test community that nobody else follows.

1. In a store-signed build (TestFlight, Google's internal testing), open the community and turn notifications on.
2. Publish a notice with **Notify people in the app** on. The question must say 1 phone, or 2 with both.
3. The notification arrives with the community's name and the title. A tap opens the notices of that community, and the app's inbox lists it.
4. The notice says "Sent to" that number of phones. The log shows no `push_key_refused` and no `push_pass_failed`.
5. Turn notifications off in the app and publish another notice. Nothing arrives.

If a phone "couldn't be reached", the usual reason is a build that isn't store-signed, a bundle id that differs, or an Android app from another Firebase project.

## Bulletins that were already scheduled

A bulletin saved while notifications couldn't be sent has its switch off. There is one other case. If notifications worked, were switched off and are switched on again, a bulletin scheduled before that with its switch on sends its notification when it publishes, with no new question. Tell the parishes before you switch back on.

## Change a key

Make the new key first. Repeat step 3 with it, then start a new task, with `CLUSTER` and `SERVICE` set to the environment's names:

```bash
aws ecs update-service --profile ${AWS_PROFILE} --region ap-southeast-2 --cluster ${CLUSTER} --service ${SERVICE} --force-new-deployment --query 'length(service.serviceName)' --output text
```

Send one notification as in the check above. Then revoke the old key at Apple or delete it at Google. If a key leaked, revoke it first: notifications wait up to 48 hours for the new one.

`push_key_refused` in the log names the platform whose key was refused. Its phones wait and are tried every 15 minutes.

## Switch it off

- **At once:** clear the push app id in the ops console. Sending stops within a minute and the app hides its switch. A notification part way through waits, and stops 48 hours after it was due.
- **For good:** also set `enable_push = false` and apply.

Phones that said yes stay saved, and a no still works.
