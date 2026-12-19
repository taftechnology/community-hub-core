# App Store review account

This runbook sets, changes and turns off the review account that Apple and Google use to sign in to the Parish Hub app. The design is in the [mobile compatibility router spec](../specs/2026-12-17-mobile-compat-router.md) and [ADR 0041](../adr/0041-community-hostnames.md).

## What it is

One row in `identity.review_accounts` for the app (`parish-hub-au`). It binds one address to one demo community with a fixed six-digit code. When the reviewer signs in with that address on the demo community's host, the service stores the fixed code and sends no email. The reviewer then enters the fixed code in the app. The normal tries, hourly cap and lockout apply, and every start writes `identity.review_account.used` in the demo community's log, with ids only.

The address works only in the demo community. In any other community it is an ordinary address. The row holds a blind index of the address and an HMAC of the code, never a clear value.

## The demo community

The review account must point at a demo community that holds synthetic data only. Never point it at a real parish. The command refuses unless the community's id and slug name the same community, so a mistyped id cannot point it at one.

To make the demo community, create an organisation and a community with the usual operator steps (the Ops console, "Communities"), give it the plan that carries `mobile.listing` and `module.forms`, set its Site Title, and add synthetic events, notices, a bulletin and a Mass Times page. Keep the slug short and plain, for example `app-review-demo`, and write it in the store review notes as the parish to pick. The community's id and slug are not secret. The address and the code are.

## Who runs it

The project owner alone runs this. An agent does not. The command runs as a one-off override of the service task definition (`/app/review-account.js`), like [`member-account-close.md`](member-account-close.md). It adds no HTTP route and needs no change to IAM roles.

## Set or change the account

Choose the review address (a mailbox the owner controls, or any address: no email is ever sent to it) and a six-digit code. Put them in your shell without echoing them, then run the task with the container `command` set to `["node","/app/review-account.js"]`. Use the task security group, subnet and public address assignment from [`apply-staging-au.md`](apply-staging-au.md).

    read -rs REVIEW_EMAIL; read -rs REVIEW_CODE
    TASK_ARN=$(aws ecs run-task \
      --profile ${AWS_PROFILE} \
      --cluster ${CLUSTER} \
      --task-definition ${SERVICE_TASK_DEFINITION} \
      --launch-type FARGATE \
      --network-configuration "awsvpcConfiguration={subnets=[${SUBNET}],securityGroups=[${TASK_SECURITY_GROUP}],assignPublicIp=ENABLED}" \
      --overrides "{\"containerOverrides\":[{\"name\":\"service\",\"command\":[\"node\",\"/app/review-account.js\"],\"environment\":[{\"name\":\"REVIEW_ACTION\",\"value\":\"set\"},{\"name\":\"REVIEW_APP_KEY\",\"value\":\"parish-hub-au\"},{\"name\":\"REVIEW_COMMUNITY_ID\",\"value\":\"${DEMO_COMMUNITY_ID}\"},{\"name\":\"REVIEW_COMMUNITY_SLUG\",\"value\":\"${DEMO_COMMUNITY_SLUG}\"},{\"name\":\"REVIEW_EMAIL\",\"value\":\"${REVIEW_EMAIL}\"},{\"name\":\"REVIEW_CODE\",\"value\":\"${REVIEW_CODE}\"}]}]}" \
      --query 'tasks[0].taskArn' --output text)
    unset REVIEW_EMAIL REVIEW_CODE

The address and the code are task environment values: they appear in the ECS task description for as long as the stopped task is kept. Do not paste them into a ticket, a chat or the repo. Give them to the stores in the review notes field only.

Wait for the task to stop, then read the exit code and the one line it wrote, as in [`member-account-close.md`](member-account-close.md). Running it again replaces the address and the code and turns the account back on.

## Turn it off

Run the same task with `REVIEW_ACTION` set to `disable` and no address or code. It keeps the row, turns it off, and the address becomes an ordinary address again. Turn it off when the review is over.

## Results

| Exit | Stdout     | Stderr               | Meaning and what to do                                                                                                                                                    |
| ---- | ---------- | -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 0    | `set`      | empty                | The account is set for the demo community and written to its log.                                                                                                         |
| 0    | `disabled` | empty                | The account is off and written to the demo community's log.                                                                                                               |
| 1    | empty      | `env`                | A value is missing or malformed: the action, the app key, the community id, the slug, or for `set` the address or a code that is not six digits. Fix and run again.       |
| 1    | empty      | `refused`            | The slug names no community, the id and the slug name different communities, the address is not valid, or `disable` found no account. Check them against the Ops console. |
| 1    | empty      | `kms`                | The envelope-key call failed. Check the key grant and status in `ap-southeast-2`, then run again.                                                                         |
| 1    | empty      | `connect`            | The database connection failed. Check the task security group and subnet.                                                                                                 |
| 1    | empty      | `connect <SQLSTATE>` | The database returned that error code. Check database health and credentials, then run again.                                                                             |
| 1    | empty      | `fail`               | Anything else. The word is the only evidence. Check the service logs, fix the cause and run again. A repeated run is safe.                                                |

## Check it

On the demo community's host, `POST /api/mobile/auth/send-otp` with the review address answers 200 as for any address, and no email arrives. `POST /api/mobile/auth/verify-otp` with the address and the fixed code answers 200 with the user "App Reviewer". Never record the address or the code as evidence. Record the fixed words above only.

If the reviewer deletes the account in the app, no confirmation is sent, and the next sign-in makes the "App Reviewer" contact again.
