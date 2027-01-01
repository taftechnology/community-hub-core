# Runbook: apply staging-au

The human applies. An agent does not. Production is not applied from this runbook.

Any rebase onto origin/main happens before the first apply. After that apply there is no rebase, no amend, and no force-push. main is brought in with a merge commit. The pull request is merged with a merge commit, never squashed. The pull request body says this departs from AGENTS.md section 5, because a rebase would replace the SHAs recorded below.

## Human prerequisites

1. Every apply uses the ch-admin profile, an IAM Identity Center administrator, never the root user.
2. communityhub-staging.net is registered and its hosted zone exists. The zone id lives only in the gitignored tfvars file. Do not commit it.
3. Choose the alarm email. It goes in the same gitignored file. This runbook does not record it.
4. infra/bootstrap is already applied. The state bucket and lock exist, and state is migrated to S3. Do not run the Bootstrap section again. A re-run fails with BucketAlreadyExists.

## Local tfvars

Create infra/regions/au/env/staging.local.tfvars. It is gitignored. It holds aws_account_id, staging_zone_id, and alert_email. Pass it after env/staging.tfvars so it wins. The committed staging file keeps the synthetic account id 123456789012.

## Before each apply

1. git status is clean.
2. git rev-parse HEAD equals the SHA named for that apply, and that SHA is on origin.
3. terraform init uses -lockfile=readonly.

### Apply order for `Two-factor for staff`

The service image from before `Two-factor for staff` refuses to start when `ADMIN_ORIGIN` is set and `BILLING_SECRET_ARN` is not (`apps/api/src/env.ts`). The Terraform change in `infra/modules/aws-ingress/main.tf` passes `ADMIN_ORIGIN` without the billing condition. So the new image goes first, and the Terraform change after it, wherever the change is applied:

1. Deploy the new image. `service_image` names a digest from a `main` commit that contains `Two-factor for staff`, confirmed as in **SES sign-in proof → Prerequisites**, and the running task reports that digest (**SES sign-in proof → Running-task check**).
2. Apply the Terraform change that passes `ADMIN_ORIGIN` without the billing condition. Staging stays parked after `Two-factor for staff` merges, so it takes the change at the next apply that starts a task (Apply 1 of a proof run), and that apply sets `service_image` in the same plan. In an environment with no billing secret, never apply the change while `service_image` names an image from before `Two-factor for staff`.
3. To roll back, revert the Terraform change and apply it first, then roll the image back.

### Apply order for `Staff 2FA set-up code`

A task from before `Staff 2FA set-up code` has no gate: it does not read the set-up code mark, so a marked account could set up a first factor with the inbox alone. So nothing may set a mark until every API task runs the build that contains `Staff 2FA set-up code`. That covers `provision-owner`, a support reset, an admin's reset and the importer. It covers invitations too (below).

1. Deploy the new image, and confirm that the running tasks all report its digest (**SES sign-in proof → Running-task check**). During a rolling deploy, wait until no task from the old image is left.
2. Only then run `provision-owner`, a reset of either kind or an import, or let anyone invite. Apply the migration that adds the mark columns first, as for any expand-only migration.
3. To roll back the image, stop marking first. A marked account on a reverted build is back in the window ADR 0022 point 7 accepted.

Since `Set-up code for resets and invitees` ([ADR 0050](../adr/0050-set-up-codes-for-resets-and-invitees.md)) the same rule covers resets, invitations and roles: no admin reset, support reset or invitation, and no role given in Users & Roles, until every API task runs the build that contains it. A task from before it resets without a mark, accepts an invitation without its code, and gives an app-only member a role directly. Apply the migration that adds the invitation code columns first. On a reverted build, accepting needs only the emailed link again, and people already marked stay gated.

### Apply order for `Settings the public and app routes need`

The gateway's CORS lets any `https://` site call the tenant API, and the service refuses writes from other sites. A task from before `Settings the public and app routes need` doesn't refuse them. So wherever a task is running, the new image goes first and the Terraform change after it. To roll back, revert the Terraform change and apply it first, then roll the image back. Neither staging nor production runs a task today (2026-12-23), so the change can go first there, as long as the next task runs an image that contains it.

### Rolling back past `Records`

The service from before `Records` still reads a custom role that holds `records.manage`, but can't edit it. So before rolling back, take that permission off every custom role in Users & Roles. Then roll the image back. The tables and files stay, unused, and no reminder goes out. The database needs no change.

### Rolling back past `Volunteers`

Do the same with `volunteers.manage`: take it off every custom role in Users & Roles, then roll the image back. The tables and files stay, unused, and no volunteer email goes out. The database needs no change: the two contact-deletion functions of migration `0073` work with the older service.

### Rolling back past `Membership`

The older service ignores what Stripe sends about membership payments, so money could be taken with nothing recorded. Do these in order, with the current version still running:

1. The project owner applies `membership_payments_enabled = false`. Nobody can start a new payment.
2. Cancel every repeating membership payment on the members' pages, and check that none still says "Being cancelled".
3. Wait 3 days for payments already started, and clear "Needs attention".
4. Take `membership.manage` off every custom role in Users & Roles. Delete or stop any scheduled message to "Active members", which the older service doesn't know.
5. Roll the image back.

If online payment was never on, only steps 4 and 5 are needed. The tables stay, unused, and no member email goes out. The database needs no change: the two contact-deletion functions of migration `0075` work with the older service.

### Rolling back past `Commerce`

The older service can't place a shop order, so money could be taken with no order. Do these in order, with the current version still running:

1. The project owner applies `shop_payments_enabled = false`. Nobody can start a new purchase.
2. Wait a day for payments already started, and clear "Check the payment" on the Orders page.
3. Take `commerce.manage` off every custom role in Users & Roles.
4. Roll the image back.

If buying was never on, only steps 3 and 4 are needed. The tables stay, unused, and no shop email goes out. The database needs no change: the two contact-deletion functions of migration `0078` work with the older service.

## Bootstrap

This is a one-time step and it is already complete.

infra/bootstrap declares backend "s3" {} and creates the bucket. The named SHA is the first-apply commit. From infra/bootstrap, write a gitignored backend_override.tf:

    terraform { backend "local" {} }

Then:

    terraform init -lockfile=readonly
    terraform apply -var-file=env/staging.tfvars

Delete backend_override.tf. Then:

    terraform init -backend-config=backend/staging.hcl -lockfile=readonly -migrate-state

terraform state list must show the state bucket and the state KMS key from the bucket. Only then delete the local terraform.tfstate and terraform.tfstate.backup. Confirm git status is clean. If apply returns BucketAlreadyExists, stop and report. Do not pick another bucket name.

## First AU apply

From infra/regions/au, on the commit this runbook names under "First apply". enable_database is still the default true. enable_budgets is still the default false. service_image is null. desired_count is 0. Run the before-each-apply checks. Then:

    terraform init -backend-config=backend/staging.hcl -lockfile=readonly
    terraform apply -var-file=env/staging.tfvars -var-file=env/staging.local.tfvars

## After the first apply

Activate the environment cost-allocation tag in Billing. The check is that the cost-allocation tags page shows environment as Active. A budget whose tag filter is not yet active is created and counts USD 0. It does not fail. If the tag is not Active, stop. Do not park.

## Proofs

Recorded against the first-apply commit. Redact the account id, the hosted zone id, the alarm email, and any key ARN.

1. SNS subscription confirmed.
2. Custom domain while Cloud Map has no instances: HTTP status and integration error.
3. Task group, RDS group, and VPC link group, compared with the declared set. With no image the task group has egress TCP 443 to 0.0.0.0/0 and egress TCP 5432 to the RDS group, and no inbound rule. The RDS group has inbound TCP 5432 from the task group only. The VPC link group has egress TCP 8080 to the task group and no inbound rule.
4. Throttle. 300 requests in about one second to GET / on a tenant hostname. Record 429 and 503. Immediately, 300 requests to POST / on that hostname. Record 429 and 503. A 429 on POST / after the burst means one shared bucket. Record the tool, the counts, and the timestamps. No body, no query string, no personal data.
5. describe-db-instances: region ap-southeast-2, StorageEncrypted true, KmsKeyId matches the storage key, PubliclyAccessible false, backup retention 0, ManageMasterUserPassword true. describe-db-parameters on that instance's parameter group: rds.force_ssl = 1. Write "matches". Do not write the key ARN.
6. A second terraform plan shows no changes.

### First apply

- ea4d796693969b5a84ec026237e95a0f5acc79b4: partial. Metric filter failed (log group not yet created) and the auth and webhooks custom domains failed (certificate not yet ISSUED); the following plan showed 12 add, 3 change, 1 destroy, including a Cloud Map replacement and a parameter-group diff. Fixed on main by PR #28 and merged into this branch.
- 63bbf7c2891c898ce25f7d1bbee2dee3c95b20ff: completing apply. Apply complete: 13 added, 0 changed, 2 destroyed (Cloud Map service replaced to set failure_threshold 1; SNS subscription replaced because the placeholder address was corrected).

### Evidence

Evidence (against 63bbf7c, 2026-10-06 UTC)

1. SNS email subscription: confirmed. A second subscription from the replaced placeholder address remains PendingConfirmation; AWS cannot delete a pending subscription and removes it automatically.
2. Custom domain with no Cloud Map instances, 17:58:10Z: GET https://au.api.communityhub-staging.net/health returned HTTP 500. Access log: integrationStatus 500, integrationErrorMessage "No target endpoints found for integration arn:aws:servicediscovery:ap-southeast-2:<account>:service/<service-id>", routeKey $default.
3. Security-group rules, live, compared with declared, exact match:
   - ch-staging-rds inbound tcp 5432 from ch-staging-task
   - ch-staging-task egress tcp 443 to 0.0.0.0/0
   - ch-staging-task egress tcp 5432 to ch-staging-rds
   - ch-staging-vpc-link egress tcp 8080 to ch-staging-task
   - No other inbound or egress rules on the three groups.
4. Throttle, curl 8.7.1 via xargs, no body, no query string, no personal data.
   - Run A, 18:01:17Z to 18:01:21Z: 300 x GET / -> 3 x 429, 297 x 500; then 300 x POST / -> 196 x 429, 104 x 500. Shows write routes are throttled harder than the default route.
   - Run B, 18:49:13Z to 18:49:16Z: 600 x GET / (300 concurrent) -> 242 x 429, 358 x 500; immediately 10 x POST / -> 10 x 500.
   - Conclusion: the stage default route and the write routes do not share one bucket; each route has its own. Run A alone could not decide this, because the write route's own lower limit produces 429s either way.
5. Database: availability zone ap-southeast-2b; StorageEncrypted true; KmsKeyId matches the storage key (ARN not recorded); PubliclyAccessible false; BackupRetentionPeriod 0; master password managed by RDS. rds.force_ssl = 1 (source system, the PostgreSQL 17 default, equal to the declared value); parameter group ch-staging-postgres in-sync.
6. terraform plan after the completing apply: "No changes", exit code 0.

Notes for first-running-task:

- An empty or unhealthy Cloud Map returns 500, not 503; 5xx counts during rolling deploys will include these.
- Throttle buckets are per route.

## Park

Commit enable_database = false and enable_budgets = true in infra/regions/au/env/staging.tfvars first. That commit is the park SHA. Run the before-each-apply checks against it. Then, from infra/regions/au:

    terraform init -backend-config=backend/staging.hcl -lockfile=readonly
    terraform apply -var-file=env/staging.tfvars -var-file=env/staging.local.tfvars

Record that SHA. Then terraform plan shows no changes. The plan still contains the topic, the subscription, the hostname alarm, and the staging budget. Record that the budget exists and that its tag filter is user:environment$staging.

A stopped database is still not parking. A VPC link with no traffic for 60 days becomes `INACTIVE`.

Unpark happened in `first-running-task` and again in `staging-proof-run`. Staging is parked again. Do not unpark from this sentence. A later unpark follows **Staging proof run** below (pre-checks, apply 1, apply 2, proofs, then re-park) and needs a fresh image scan with no CRITICAL finding before any apply.

### Park apply

Commit: e16695548da171acd8135293db7365d391bc7698

### Park evidence

Apply complete: 1 added, 0 changed, 8 destroyed. The follow-up plan showed no changes, exit 0. The SNS topic, email subscription, hostname alarm, and budget remain. Budget ch-staging-cost, limit USD 50, filter user:environment$staging. Staging now costs about USD 6.30/month while parked.

## Change a database role

An operator runs the database ops task. A person does not open a master session. The database is on and `service_image` is set, because otherwise the task definition does not exist. The task uses the task security group, the staging public subnet, and a public address. The command is `["node", "/app/db-bootstrap.js"]`. Stdout is only the integer from `SHOW max_connections`. This procedure does not record a password, a connection string, or a secret ARN. There is no rotation function. The same task is how a later password change is applied.

## Apply product migrations

The database accepts connections only from the task security group, so a person cannot run the migrations from a laptop. The command is `/app/db-migrate.js` in the service image. It runs as a one-off ops task, as `db-bootstrap.js` does. A human runs it. An agent does not. This section adds no bastion, no public database, no NAT gateway, and no ECS Exec.

### Prerequisites

- Staging is unparked in a chunk whose approved spec says so.
- The `db-bootstrap` one-off has exited 0 on this database. The command refuses to run before that and prints `not_bootstrapped`.
- The image is the digest from the `publish` job summary, built from the `main` that contains this command. The ops task definition points at that image.

### Run

Run the existing ops task definition with a command override. `entryPoint` is not set. Use the task security group, the staging public subnet, and a public address. The override sets only `command`. In zsh write `${VAR}:text`, not `$VAR:text`.

    TASK_ARN=$(aws ecs run-task \
      --profile ${AWS_PROFILE} \
      --cluster ${CLUSTER} \
      --task-definition ${OPS_TASK_DEFINITION} \
      --launch-type FARGATE \
      --network-configuration "awsvpcConfiguration={subnets=[${SUBNET}],securityGroups=[${TASK_SECURITY_GROUP}],assignPublicIp=ENABLED}" \
      --overrides '{"containerOverrides":[{"name":"db-ops","command":["node","/app/db-migrate.js"]}]}' \
      --query 'tasks[0].taskArn' --output text)
    aws ecs wait tasks-stopped --profile ${AWS_PROFILE} --cluster ${CLUSTER} --tasks ${TASK_ARN}
    aws ecs describe-tasks --profile ${AWS_PROFILE} --cluster ${CLUSTER} --tasks ${TASK_ARN} \
      --query 'tasks[0].[containers[0].exitCode,stoppedReason]' --output text
    LOG_STREAM="db-ops/db-ops/${TASK_ARN##*/}"
    aws logs get-log-events --profile ${AWS_PROFILE} --log-group-name ${LOG_GROUP} \
      --log-stream-name ${LOG_STREAM} --query 'events[].message' --output text | tr '\t' '\n'

The describe step prints the exit code and the stopped reason on one line, separated by a tab. `${LOG_GROUP}` is the service log group. The stream name is the `awslogs-stream-prefix` (`db-ops`), the container name (`db-ops`) and the task id, which is the last path segment of the task ARN. Both names come from the `db_ops` task definition. `get-log-events` with `--output text` prints the messages joined by tabs on one line, and `tr` puts one message on each line. The task writes only the lines below. It never writes a host, a port, a database name, a user, a password, SQL text, or a driver message.

### Results

| Exit | Stdout                                                           | Stderr               | Meaning and what to do                                                                                                                                                                                                                                                                                                                                                                                                 |
| ---- | ---------------------------------------------------------------- | -------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 0    | `applied <tag>` per migration, then `done applied=<n> total=<m>` | empty                | Those migrations are now applied.                                                                                                                                                                                                                                                                                                                                                                                      |
| 0    | `done applied=0 total=<m>`                                       | empty                | Nothing to apply. The database already has every migration in this image.                                                                                                                                                                                                                                                                                                                                              |
| 1    | empty                                                            | `env`                | An environment variable is missing or malformed, or the image's CA bundle could not be read. Check the ops task definition.                                                                                                                                                                                                                                                                                            |
| 1    | empty                                                            | `connect`            | The master connection failed with no database error: a network, DNS or TLS problem. Check the task security group and the subnet.                                                                                                                                                                                                                                                                                      |
| 1    | empty                                                            | `connect 28P01`      | The master password was refused.                                                                                                                                                                                                                                                                                                                                                                                       |
| 1    | empty                                                            | `connect <SQLSTATE>` | The master connection or a role login failed with that database error code.                                                                                                                                                                                                                                                                                                                                            |
| 1    | empty                                                            | `not_bootstrapped`   | A role is missing, or a role login was refused. A wrong role password gives the same word. Run `db-bootstrap`, then run this again.                                                                                                                                                                                                                                                                                    |
| 1    | empty                                                            | `migrate <SQLSTATE>` | A migration or the runner's own SQL failed with that database error code. Nothing from this run is applied.                                                                                                                                                                                                                                                                                                            |
| 1    | empty                                                            | `migrate`            | One of the runner's own checks failed: a changed migration file, a journal entry older than an applied one, a lost session, or a connection dropped mid-run. There is no code and no message. For a check, the image is older or different from the database. Run it again if the connection dropped.                                                                                                                  |
| none | no log stream                                                    | none                 | The task never started. The exit code prints `None` and the stopped reason names the cause, for example an image pull or a secret injection failure. No command ran and nothing was applied. Fix the cause the reason names (the image reference, access to the registry, or access to a secret), then run the command again. The stopped reason can name a registry or a secret, so do not copy it into the evidence. |

A failed run applies nothing from that run. The pending set is one transaction. Migrations committed by an earlier run stay. The failing migration is not named. The code is the only evidence of which statement failed. Fix the cause and run the command again.

### Waiting

A second run waits for the first to release the migration lock, with no bound. If the first task hangs, stop it. Stopping it closes its connection and releases the lock. If the stopped task was itself waiting for the lock, its server session can linger until it reaches the front of the queue, because Postgres does not notice a dead client while the backend waits on a lock. A re-run is safe.

### Re-park

If the cause cannot be fixed inside the unpark window, re-park. That destroys a staging database that holds no data. There is no down-migration and none is added.

### Evidence

The journal table records each file's `when` value, not the time it ran. The ECS task's stop time and the log stream are the record of a run. Copy the exit code and the lines into the evidence of the chunk that ran it.

## Provision the first owner

For a client, use the ops console instead: see [`onboard-client.md`](onboard-client.md). This section stays for a new environment before any operator exists, and as a fallback.

The operator administration tool ([`ops-operator.md`](ops-operator.md)) shares the one fixed secret name (`${PROVISION_SECRET_NAME}`) with this provision tool; the two tools refuse each other's payloads and are never run at the same time.

The organisation slug, the community slug, and the owner email reach the task only inside a short-lived Secrets Manager secret under the one fixed name `${PROVISION_SECRET_NAME}`. The task reads it once, by ARN, passed as the `PROVISION_SECRET_ARN` environment override. A human runs every step. An agent does not. This runs as a one-off override of the service task definition, not the `db_ops` task definition; it adds no HTTP route and no change to the `db_ops` task role. This section is written and reviewed in this chunk; its first live execution on `staging-au` is deferred to the email chunk's own staging run, the same way **Apply product migrations** shipped its command before a later chunk exercised it (spec Definition of done).

Shell variables and placeholders only, as in the rest of this file: never paste an account id, an ARN, a hostname, the resolved secret name, or the email into the file or the evidence. The slug and email values are prompted for at run time so they never land in shell history as typed command text. In zsh write `${VAR}:text`, not `$VAR:text`.

### Prerequisites

- The Terraform change for this chunk (the `ReadProvisionSecret` IAM statement and the secrets-key key-policy pattern) is applied. This can happen while staging stays parked.
- A live run of this section happens only as part of the email chunk's own staging proof run, after `db-bootstrap` and `db-migrate` have both already exited 0 on that database. This command assumes a working service, a working database, and the product schema already exist; it is not a bootstrap step itself.
- This chunk (`first-owner`) does not unpark staging itself.
- Only one run of this section happens at a time. The design uses one fixed secret name, reusable only because **Delete and verify** destroys it every run; two concurrent runs would race on that one name.

### Create

The operator is prompted for each value, so none is typed as a command-line argument or left in shell history. The three values are assembled into JSON with `jq` and piped straight into `create-secret`; nothing is echoed, printed, or left in a variable that is later printed. The create output is discarded. End by unsetting the three prompted variables.

This secret is never Terraform-managed, and **Delete and verify** below fully destroys it with `--force-delete-without-recovery`, so by the time this step runs again the secret genuinely does not exist. `put-secret-value` only writes a new version to an _already-existing_ secret and would fail with `ResourceNotFoundException`; `create-secret` is the correct call every time this step runs. (Proof 7b's rotation uses `put-secret-value` because that secret is Terraform-managed and already exists — a different situation, not a precedent for this one.)

`create-secret` must name the customer-managed secrets key with `--kms-key-id ${SECRETS_KEY_ARN}`. Without it the secret is encrypted under the account's AWS-managed key, and the task 5 key-policy grant — which covers only this one secret name on the customer-managed key — would cover nothing. Hold `${SECRETS_KEY_ARN}` from a read-only describe or Terraform output, the same source proof 7a uses; it is never recorded.

Type the prompt and the commands that use the variable directly into one terminal; do not use an editor's Run button while a prompt is waiting, because the button's command text becomes the answer.

    read -rs "ORG_SLUG?Organisation slug: "

    print

    read -rs "COMMUNITY_SLUG?Community slug: "

    print

    read -rs "OWNER_EMAIL?Owner email: "

    print

    jq -n --arg o "${ORG_SLUG}" --arg c "${COMMUNITY_SLUG}" --arg e "${OWNER_EMAIL}" \
      '{organisationSlug: $o, communitySlug: $c, email: $e}' \
      | aws secretsmanager create-secret --profile ${AWS_PROFILE} \
        --name ${PROVISION_SECRET_NAME} --kms-key-id ${SECRETS_KEY_ARN} \
        --secret-string file:///dev/stdin >/dev/null

    unset ORG_SLUG COMMUNITY_SLUG OWNER_EMAIL

`${PROVISION_SECRET_NAME}` is the one fixed name the task 5 Terraform grants on (`${name}-provision-owner`); its resolved value is never written here. The secret value carries the email, so it is `confidential`; it is deleted in **Delete and verify** immediately after the run.

### Run

Hold `${PROVISION_SECRET_ARN}` from a read-only describe of the secret, the same way the proof run holds `${IDENTITY_SECRET_ARN}` and the other ARNs. It is never recorded.

    PROVISION_SECRET_ARN=$(aws secretsmanager describe-secret --profile ${AWS_PROFILE} \
      --secret-id ${PROVISION_SECRET_NAME} --query 'ARN' --output text)

Run the service task definition as a one-off, same network pattern as **Apply product migrations** (task security group, staging public subnet, public address). `entryPoint` is not set. The override sets `command` to `["node","/app/provision-owner.js"]` and one environment entry, `PROVISION_SECRET_ARN`, to the ARN held above — the only input the script reads.

    TASK_ARN=$(aws ecs run-task \
      --profile ${AWS_PROFILE} \
      --cluster ${CLUSTER} \
      --task-definition ${SERVICE_TASK_DEFINITION} \
      --launch-type FARGATE \
      --network-configuration "awsvpcConfiguration={subnets=[${SUBNET}],securityGroups=[${TASK_SECURITY_GROUP}],assignPublicIp=ENABLED}" \
      --overrides "{\"containerOverrides\":[{\"name\":\"service\",\"command\":[\"node\",\"/app/provision-owner.js\"],\"environment\":[{\"name\":\"PROVISION_SECRET_ARN\",\"value\":\"${PROVISION_SECRET_ARN}\"}]}]}" \
      --query 'tasks[0].taskArn' --output text)

Then, as after every service-container one-off in this file, wait for it to stop, read the exit code and stopped reason, and read the one log stream. The container name and the `awslogs-stream-prefix` are both `service`, so the stream is `service/service/` followed by the task id.

    aws ecs wait tasks-stopped --profile ${AWS_PROFILE} --cluster ${CLUSTER} --tasks ${TASK_ARN}

    aws ecs describe-tasks --profile ${AWS_PROFILE} --cluster ${CLUSTER} --tasks ${TASK_ARN} --query 'tasks[0].[containers[0].exitCode,stoppedReason]' --output text

    aws logs get-log-events --profile ${AWS_PROFILE} --log-group-name ${LOG_GROUP} --log-stream-name "service/service/${TASK_ARN##*/}" --query 'events[].message' --output text | tr '\t' '\n'

The describe step prints the exit code and the stopped reason on one line, separated by a tab. The task writes only the one line in **Results**. It never writes the slugs, the email, the resolved ids, the secret value, a host, a port, SQL text, or a driver message. Read the stopped reason; do not paste it when it can name a registry or a secret.

### Results

**Create** always runs before **Run**, so by the time any outcome below is read the secret already exists — on success, on any failure word, and even when the task never started. Every row therefore ends at **Delete and verify**.

| Exit | Stdout                 | Stderr               | Meaning and what to do                                                                                                                                                                                                                                                                                                                                      |
| ---- | ---------------------- | -------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 0    | `created`              | empty                | No owner existed. The organisation and community were created if both were absent; the identity user was created if it did not already exist; the owner grants were created. Go to **Delete and verify**.                                                                                                                                                   |
| 0    | `already_bootstrapped` | empty                | An owner already existed for this organisation/community and it is the same user as the named email. Nothing was created or changed. Go to **Delete and verify**.                                                                                                                                                                                           |
| 1    | empty                  | `env`                | `PROVISION_SECRET_ARN` is missing, malformed, or does not name the one fixed secret. Check the environment override and the secret name. Nothing was created. Go to **Delete and verify**.                                                                                                                                                                  |
| 1    | empty                  | `secret`             | The secret could not be read, or its JSON is missing `organisationSlug`, `communitySlug`, or `email`. Delete and verify, then Create again. Nothing was created.                                                                                                                                                                                            |
| 1    | empty                  | `organisation`       | The slug pair is inconsistent: one of the two exists without the other, or the community belongs to a different organisation than the one named. Fix the slugs and run again. Nothing was created. Go to **Delete and verify**.                                                                                                                             |
| 1    | empty                  | `owner`              | An owner already exists and it is not the user for the named email. Nothing was created — in particular no new identity user. Do not retry with another email; this command never reassigns, demotes, or adds owners. Go to **Delete and verify**.                                                                                                          |
| 1    | empty                  | `kms`                | The envelope-key `GenerateDataKey` or `Decrypt` call failed. Check the envelope-key grant, then run again. Go to **Delete and verify**.                                                                                                                                                                                                                     |
| 1    | empty                  | `connect`            | The database connection failed with no database error: a network, DNS, or TLS problem. Check the task security group and the subnet. Go to **Delete and verify**.                                                                                                                                                                                           |
| 1    | empty                  | `connect <SQLSTATE>` | The database connection failed with that database error code. Nothing was created. Go to **Delete and verify**.                                                                                                                                                                                                                                             |
| 1    | empty                  | `fail`               | Anything else. The code is the only evidence; there is no message. The organisation and community may already exist if this run got that far; re-run with the same slugs, as the resolve-or-create step is idempotent. Go to **Delete and verify**.                                                                                                         |
| none | no log stream          | none                 | The task never started. The exit code prints `None` and the stopped reason names the cause (an image pull or a secret injection failure). No command ran and nothing was provisioned. Fix the cause the reason names, then run again. Go to **Delete and verify**. The stopped reason can name a registry or a secret, so do not copy it into the evidence. |

### Delete and verify

Delete the secret immediately after the run, without a recovery window, so the one fixed name is free for the next run. Then confirm it is gone.

    aws secretsmanager delete-secret --profile ${AWS_PROFILE} \
      --secret-id ${PROVISION_SECRET_NAME} --force-delete-without-recovery

    aws secretsmanager describe-secret --profile ${AWS_PROFILE} \
      --secret-id ${PROVISION_SECRET_NAME}

The `describe-secret` call is expected to fail with a not-found error — that failure is the confirmation the secret is gone, so this is the one step in this file whose "success" is an AWS error, not a clean result. Record that it failed as expected; do not record the error body. Then `unset PROVISION_SECRET_ARN`.

## SES sign-in proof

This section is the live path run by the `ses-sign-in-proof` chunk. Apply 0 ran on the `email-provider` chunk and is recorded under Evidence below.

The human owner runs every apply, recipient verification, and ECS run-task. The owner's assistant is read-only: it describes resources, queries CloudWatch Logs, and calls the staging hostnames over HTTP. An agent does not apply. Stop after any failed proof, or after a second failure on the same step (AGENTS.md section 12). Then re-park before further attempts. The 48-hour hard stop is measured from apply 1 completion; the owner runs the re-park at that hard stop even if proofs remain.

Shell variables and placeholders only. Never paste an account id, ARN, hostname, email address, OTP code, registry host, secret name, or key id into evidence. Say "the api hostname", "the auth hostname", and "the sender address". Values that come from AWS at run time are held in shell variables and never recorded. In zsh write `${VAR}:text`, not `$VAR:text`. Do not put an inline `#` comment inside a command string. One pasteable command per indented block. Evidence rules: counts, statuses, and lengths only.

General rules:

- A Spot interruption is not a failure. Wait for the replacement task and rerun that step once. A rerun of P1 counts toward its cap.
- Stream-scoped `get-log-events` calls for one-offs are exempt from `--start-time`, because each stream is unique to its task. Every `filter-log-events` call carries `--start-time`.

### Prerequisites (before Apply 1)

Apply 1 needs a service image published from a `main` commit that contains the `email-provider` merge (`81f4960` or a later `main` commit that contains it; so the image includes `apps/api/src/mail/ses-otp-mail.ts` and the mail wiring). The newest image from before that merge does not contain this chunk's code; an unpark against it would run a service that ignores the mail settings. Images are tagged with the full 40-character SHA.

Hold `${DEPLOY_SHA}` as that `main` commit (`81f4960` or later). Confirm the image with the pasteable blocks below. Record conclusion, digest length, and CRITICAL count only — never a registry host. **Stop if** publish failed, the scan is not `COMPLETE`, or `CRITICAL` is above 0.

    git fetch origin

    DEPLOY_SHA=$(git rev-parse origin/main)

    git merge-base --is-ancestor 81f4960 ${DEPLOY_SHA} && print ok

Expected: `ok`. Anything else is a stop.

    RUN_ID=$(gh run list --branch main --commit ${DEPLOY_SHA} --workflow ci.yml --json databaseId --jq '.[0].databaseId')

    gh run view ${RUN_ID} --json jobs --jq '.jobs[] | select(.name=="publish") | .conclusion'

Expected: `success`.

    DIGEST=$(aws ecr describe-images --profile ${AWS_PROFILE} --region ap-southeast-2 --repository-name ch-staging/service --image-ids imageTag=${DEPLOY_SHA} --query 'imageDetails[0].imageDigest' --output text)

    print ${#DIGEST}

Expected: `71`.

    aws ecr describe-image-scan-findings --profile ${AWS_PROFILE} --region ap-southeast-2 --repository-name ch-staging/service --image-id imageTag=${DEPLOY_SHA} --query '[imageScanStatus.status, imageScanFindings.findingSeverityCounts.CRITICAL]' --output text

Expected: `COMPLETE` and `None` or `0`.

Read-only pre-checks (before Apply 1; any failure is a stop before spend):

Pre-check 1. Confirm the SES domain identity and DKIM status show `SUCCESS`:

    aws sesv2 get-email-identity --profile ${AWS_PROFILE} --region ap-southeast-2 --email-identity "mail.${ZONE_NAME}" --query 'DkimAttributes.Status' --output text

Expected: `SUCCESS`.

Pre-check 2. Confirm SES account production access is off:

    aws sesv2 get-account --profile ${AWS_PROFILE} --region ap-southeast-2 --query 'ProductionAccessEnabled' --output text

Expected: `False`. Stop if `True`.

Pre-check 3. Confirm the owner address is verified. The owner checks, in his own shell at a silent prompt, that the lowercase owner address shows `VerificationStatus` `SUCCESS`, then unsets it. Record the status only:

    read -rs "OWNER_EMAIL?Lowercase owner email: "

    print

    aws sesv2 get-email-identity --profile ${AWS_PROFILE} --region ap-southeast-2 --email-identity "${OWNER_EMAIL}" --query 'VerificationStatus' --output text

    unset OWNER_EMAIL

Expected: `SUCCESS`.

### Shell variables

Hold these in the shell. Never record their values.

| Variable                     | Meaning                                                                                          |
| ---------------------------- | ------------------------------------------------------------------------------------------------ |
| `${AWS_PROFILE}`             | Apply and one-off profile (default `ch-admin`)                                                   |
| `${ZONE_NAME}`               | Apex hosted zone name from `staging_zone_id` (`communityhub-staging.net`)                        |
| `${AUTH_HOST}`               | Auth hostname (`auth.au.${ZONE_NAME}`)                                                           |
| `${API_HOST}`                | Tenant API hostname (`au.api.${ZONE_NAME}`)                                                      |
| `${DB_INSTANCE_ID}`          | RDS database instance identifier (`ch-staging-postgres`)                                         |
| `${CLUSTER}`                 | ECS cluster name for staging (`ch-staging`)                                                      |
| `${SERVICE}`                 | ECS service name for staging (`ch-staging`)                                                      |
| `${SERVICE_TASK_DEFINITION}` | Service task definition family (`ch-staging`)                                                    |
| `${OPS_TASK_DEFINITION}`     | Ops task definition family (`ch-staging-db-ops`)                                                 |
| `${SUBNET}`                  | Staging public subnet id (from Terraform / describe; never recorded)                             |
| `${TASK_SECURITY_GROUP}`     | Task security group id (from Terraform / describe; never recorded)                               |
| `${LOG_GROUP}`               | Service log group `/community-hub/ch-staging/service` (streams use prefixes `service`, `db-ops`) |
| `${API_ACCESS_LOG_GROUP}`    | API access log group `/community-hub/ch-staging/api-access`                                      |
| `${PLAN_FILE}`               | Saved plan file path outside the repository (never committed; deleted after apply)               |
| `${WINDOW_START_MS}`         | Proof window start in epoch milliseconds (set before P1; never recorded)                         |
| `${WINDOW_END_MS}`           | Proof window end in epoch milliseconds (set in P5; never recorded)                               |

### Apply 0 — SES identity and policy (parked)

Apply 0 runs while staging is parked (`enable_database = false`, `desired_count = 0`, `service_image = null`). The plan creates the SES domain identity, Easy DKIM records, custom MAIL FROM attributes and DNS records, DMARC TXT record, configuration set, and the task-role send policy.

Run before-each-apply checks against the SHA named for that apply on origin.

Initialize Terraform with the staging backend:

    terraform init -backend-config=backend/staging.hcl -lockfile=readonly

Plan to the saved file outside the repository:

    terraform plan -no-color -var-file=env/staging.tfvars -var-file=env/staging.local.tfvars -out=${PLAN_FILE} -input=false | grep --line-buffered '^Plan:'

Expected plan summary: exactly 10 to add, 0 to change, 0 to destroy. List addresses and actions from the plan file:

    terraform show -json ${PLAN_FILE} | jq -r '.resource_changes[] | select(.change.actions != ["no-op"]) | "\(.change.actions | join(" ")) \(.address)"'

Expected addresses:

- `aws_sesv2_email_identity.mail[0]` (create)
- `aws_sesv2_email_identity_mail_from_attributes.mail[0]` (create)
- `aws_sesv2_configuration_set.mail[0]` (create)
- `aws_route53_record.ses_dkim[0]` (create)
- `aws_route53_record.ses_dkim[1]` (create)
- `aws_route53_record.ses_dkim[2]` (create)
- `aws_route53_record.ses_mail_from_mx[0]` (create)
- `aws_route53_record.ses_mail_from_txt[0]` (create)
- `aws_route53_record.ses_dmarc_txt[0]` (create)
- `aws_iam_role_policy.ses_send[0]` (create)

Apply that file:

    terraform apply -input=false ${PLAN_FILE} | grep --line-buffered -E ': (Creating|Still creating|Creation complete|Modifying|Still modifying|Modification complete|Destroying|Still destroying|Destruction complete)|Apply complete' | sed -l -E 's/ \[id=[^]]+\]//'

Delete the plan file:

    rm -f ${PLAN_FILE}

### Sandbox recipient verification and DKIM

While in the SES sandbox, SES delivers only to verified recipient addresses. The owner verifies the recipient address(es) used for the live proof. The address is held in a shell variable and never written down.

Prompt for the sandbox recipient address. Type the prompt and the commands that use the variable directly into one terminal; do not use an editor's Run button while a prompt is waiting, because the button's command text becomes the answer:

    read -rs "RECIPIENT_EMAIL?Sandbox recipient email: "

    print

Request verification for that email identity:

    aws sesv2 create-email-identity --profile ${AWS_PROFILE} --region ap-southeast-2 --email-identity "${RECIPIENT_EMAIL}"

Open the verification email sent to that inbox by Amazon SES and click the confirmation link.

Confirm verification status shows `SUCCESS`:

    aws sesv2 get-email-identity --profile ${AWS_PROFILE} --region ap-southeast-2 --email-identity "${RECIPIENT_EMAIL}" --query 'VerificationStatus' --output text

Unset the recipient address variable:

    unset RECIPIENT_EMAIL

Wait for the domain Easy DKIM to show verified:

    aws sesv2 get-email-identity --profile ${AWS_PROFILE} --region ap-southeast-2 --email-identity "mail.${ZONE_NAME}" --query 'DkimAttributes.Status' --output text

Expected: `SUCCESS`. Repeat until `SUCCESS` before proceeding to Apply 1.

### Apply 1 — Unpark and cost clock

The branch moves to the unpark commit (`enable_database = true`, `desired_count = 1` in `infra/regions/au/env/staging.tfvars`). The owner sets `service_image` in the gitignored `infra/regions/au/env/staging.local.tfvars`.

Run before-each-apply checks against the SHA named for that apply on origin.

From `infra/regions/au`, write the image line into the gitignored local var file without echoing it. The line is never printed or committed:

    REGISTRY=$(aws sts get-caller-identity --profile ${AWS_PROFILE} --query Account --output text).dkr.ecr.ap-southeast-2.amazonaws.com

    print -r -- "service_image = \"${REGISTRY}/ch-staging/service@${DIGEST}\"" >> env/staging.local.tfvars

    grep -c '^service_image' env/staging.local.tfvars

Expected: `1`. Stop if 2 or more; the owner removes the duplicate line by hand in an editor.

    unset REGISTRY

Initialize Terraform with the staging backend:

    terraform init -backend-config=backend/staging.hcl -lockfile=readonly

Plan to the saved file outside the repository:

    terraform plan -no-color -var-file=env/staging.tfvars -var-file=env/staging.local.tfvars -out=${PLAN_FILE} -input=false | grep --line-buffered '^Plan:'

Expected plan summary: exactly 18 to add, 0 to change, 0 to destroy. List addresses and actions:

    terraform show -json ${PLAN_FILE} | jq -r '.resource_changes[] | select(.change.actions != ["no-op"]) | "\(.change.actions | join(" ")) \(.address)"'

Expected addresses:

- `module.rds[0].aws_cloudwatch_metric_alarm.cpu_credit_balance` (create)
- `module.rds[0].aws_cloudwatch_metric_alarm.database_connections` (create)
- `module.rds[0].aws_cloudwatch_metric_alarm.free_storage_space` (create)
- `module.rds[0].aws_cloudwatch_metric_alarm.freeable_memory` (create)
- `module.rds[0].aws_db_instance.this` (create)
- `module.rds[0].aws_db_parameter_group.this` (create)
- `module.rds[0].aws_db_subnet_group.this` (create)
- `module.rds[0].terraform_data.prod_protection` (create)
- `aws_ecs_task_definition.db_ops[0]` (create)
- `aws_iam_role.db_ops_execution[0]` (create)
- `aws_iam_role.db_ops_task[0]` (create)
- `aws_iam_role_policy.db_ops_execution[0]` (create)
- `module.ingress.aws_ecs_cluster.this[0]` (create)
- `module.ingress.aws_ecs_cluster_capacity_providers.this[0]` (create)
- `module.ingress.aws_ecs_service.this[0]` (create)
- `module.ingress.aws_ecs_task_definition.this[0]` (create)
- `module.ingress.aws_iam_role_policy.pull[0]` (create)
- `module.ingress.aws_vpc_security_group_ingress_rule.task_api[0]` (create)

Any other address is a stop before apply.

Apply that file:

    terraform apply -input=false ${PLAN_FILE} | grep --line-buffered -E ': (Creating|Still creating|Creation complete|Modifying|Still modifying|Modification complete|Destroying|Still destroying|Destruction complete)|Apply complete' | sed -l -E 's/ \[id=[^]]+\]//'

Record the UTC completion time under **Cost clock** below. The 24-hour target and 48-hour hard stop start at this instant. Rate: USD 0.0468 per hour.

Delete the plan file:

    rm -f ${PLAN_FILE}

Wait until the RDS instance is available:

    aws rds describe-db-instances --profile ${AWS_PROFILE} --db-instance-identifier ${DB_INSTANCE_ID} --query 'DBInstances[0].DBInstanceStatus' --output text

### One-offs

Run the one-off tasks in order on the freshly unparked database. These commands connect directly to RDS and require only the database instance to be available.

Run `db-bootstrap`:

    TASK_ARN=$(aws ecs run-task --profile ${AWS_PROFILE} --cluster ${CLUSTER} --task-definition ${OPS_TASK_DEFINITION} --launch-type FARGATE --network-configuration "awsvpcConfiguration={subnets=[${SUBNET}],securityGroups=[${TASK_SECURITY_GROUP}],assignPublicIp=ENABLED}" --overrides '{"containerOverrides":[{"name":"db-ops","command":["node","/app/db-bootstrap.js"]}]}' --query 'tasks[0].taskArn' --output text)

Wait for `db-bootstrap` to stop and read the exit code:

    aws ecs wait tasks-stopped --profile ${AWS_PROFILE} --cluster ${CLUSTER} --tasks ${TASK_ARN}

    aws ecs describe-tasks --profile ${AWS_PROFILE} --cluster ${CLUSTER} --tasks ${TASK_ARN} --query 'tasks[0].[containers[0].exitCode,stoppedReason]' --output text

    aws logs get-log-events --profile ${AWS_PROFILE} --log-group-name ${LOG_GROUP} --log-stream-name "db-ops/db-ops/${TASK_ARN##*/}" --query 'events[].message' --output text | tr '\t' '\n'

Expected: exit 0, stdout exactly one integer (`max_connections`), stderr empty.

Run `db-migrate`:

    TASK_ARN=$(aws ecs run-task --profile ${AWS_PROFILE} --cluster ${CLUSTER} --task-definition ${OPS_TASK_DEFINITION} --launch-type FARGATE --network-configuration "awsvpcConfiguration={subnets=[${SUBNET}],securityGroups=[${TASK_SECURITY_GROUP}],assignPublicIp=ENABLED}" --overrides '{"containerOverrides":[{"name":"db-ops","command":["node","/app/db-migrate.js"]}]}' --query 'tasks[0].taskArn' --output text)

Wait for `db-migrate` to stop and read the exit code:

    aws ecs wait tasks-stopped --profile ${AWS_PROFILE} --cluster ${CLUSTER} --tasks ${TASK_ARN}

    aws ecs describe-tasks --profile ${AWS_PROFILE} --cluster ${CLUSTER} --tasks ${TASK_ARN} --query 'tasks[0].[containers[0].exitCode,stoppedReason]' --output text

    aws logs get-log-events --profile ${AWS_PROFILE} --log-group-name ${LOG_GROUP} --log-stream-name "db-ops/db-ops/${TASK_ARN##*/}" --query 'events[].message' --output text | tr '\t' '\n'

Expected: exit 0, stdout ten `applied <tag>` lines for 0000–0009 in journal order, then `done applied=10 total=10`, with stderr empty.

Provision the first owner following the **Provision the first owner** procedure above (Create secret, Run one-off `provision-owner.js`, Delete and verify secret). Use the same lowercase verified address. Use synthetic slugs with a random suffix, for example `proof-` plus 8 hex characters, so that P5's substring counts cannot match a route name. Note the two slugs privately (not in evidence) before the procedure unsets them; P2 and P5 ask for the exact same values again at silent prompts. The slugs are never recorded.
Expected: exit 0, stdout `created`, stderr empty. (This proves P4).

### Running-task check (assistant, read-only)

Before starting HTTP proofs P1–P3, wait until the ECS service is stable. The service container launched during Apply 1 and its `/health` check does not touch the database, but the auth and session routes tested in P1–P3 require the service to be stable and running against the bootstrapped and migrated database:

    aws ecs wait services-stable --profile ${AWS_PROFILE} --cluster ${CLUSTER} --services ${SERVICE}

Check that the running task's image digest matches the pre-checked digest:

    SERVICE_TASK_ARN=$(aws ecs list-tasks --profile ${AWS_PROFILE} --cluster ${CLUSTER} --service-name ${SERVICE} --desired-status RUNNING --query 'taskArns[0]' --output text)

    aws ecs describe-tasks --profile ${AWS_PROFILE} --cluster ${CLUSTER} --tasks "${SERVICE_TASK_ARN}" --query 'tasks[0].containers[0].imageDigest' --output text

Expected: equals the pre-checked digest.

Check the container environment variable names. Hold the active task definition ARN in a variable:

    TASK_DEF_ARN=$(aws ecs describe-services --profile ${AWS_PROFILE} --cluster ${CLUSTER} --services ${SERVICE} --query 'services[0].taskDefinition' --output text)

    aws ecs describe-task-definition --profile ${AWS_PROFILE} --task-definition "${TASK_DEF_ARN}" --query 'taskDefinition.containerDefinitions[?name==`service`].environment[].name' --output text

Expected: output lists both `MAIL_FROM_ADDRESS` and `SES_CONFIGURATION_SET` (names only; otherwise the service uses `rejectingOtpMail` and P1 cannot pass).

Never run an unqualified describe, because that prints values.

Unset helper variables:

    unset SERVICE_TASK_ARN TASK_DEF_ARN

### Proofs

Proofs P1–P5 verify transactional email delivery, authentication flow, error isolation, first-owner provisioning, and log hygiene.

#### Second step (every sign-in by email code)

Since `Two-factor for staff` ([ADR 0022](docs/adr/0022-second-factor-for-staff.md)), a right email code gives only a restricted token. It lasts 15 minutes, allows five tries, has no refresh token, and works only for the second step, the set-up of a factor and sign-out. The second step is the six-digit code from an authenticator app. Every step in this runbook that signs in by email code and then calls a route that needs a session, or that refreshes a session, passes the second step first.

The project owner sets up an authenticator app by hand, once for each synthetic staging user: the owner address in this section, which **Admin screens proof** calls U1, and U2 there. A park deletes the database and the keys with it, so the set-up is done again after each unpark. A user's first sign-in answers `setup` where later ones answer `verify`. In the browser the admin then shows "Set up two-step sign-in": the owner chooses "Use an authenticator app", adds the key to the app by hand (scanning the picture or typing the key shown), types the code the app shows, ticks "I have saved these codes" and chooses Continue. In the shell, P2 shows the commands. The set-up is part of that first sign-in and costs no extra email code.

Each step that needs a code pauses for the owner to type the current code, at a silent prompt in the shell or into the sign-in page. These steps do not run unattended. No authenticator key, backup code or `otpauth` link is written to a file, a script, an evidence line or this runbook; evidence says yes or no for each set-up. The ten backup codes are not kept, because the user is deleted at the next park. A code works once, so when two steps follow each other the owner waits for the app to show the next code. A reload of the sign-in page between the email code and the second step loses the restricted token and costs another email code, so the owner types the code at once.

#### P1: Start challenge for verified owner address

Before P1, set the proof window start timestamp in epoch milliseconds:

    WINDOW_START_MS=$(( $(date +%s) * 1000 ))

Prompt for the verified owner address in lowercase. Type the prompt and the commands that use the variable directly into one terminal; do not use an editor's Run button while a prompt is waiting, because the button's command text becomes the answer:

    read -rs "OWNER_EMAIL?Lowercase verified owner email: "

    print

Cap: at most 3 `start` calls for that address in this run.

Call the start endpoint:

    curl -s -S -o /dev/null -w '%{http_code}\n' -X POST "https://${AUTH_HOST}/v1/auth/email-otp/start" -H 'content-type: application/json' -d "{\"email\":\"${OWNER_EMAIL}\"}"

Expected: HTTP status `204`.

Check the recipient inbox:

- Exactly one email arrives from the configured sender address (`no-reply@mail.<zone>`).
- The email subject is "Your sign-in code" (the subject contains no code).
- The email body contains an eight-digit numeric code.

Guards:

Rule (a): if no mail arrives within 5 minutes, the assistant counts the `mail` lines by `outcome` since `${WINDOW_START_MS}`, before any further `start`. The owner prints `${WINDOW_START_MS}` (an epoch integer, not personal data) and gives it to the assistant, who sets `WINDOW_START_MS` in their own shell:

    read -r "WINDOW_START_MS?Window start (epoch ms): "

    aws logs filter-log-events --profile ${AWS_PROFILE} --log-group-name ${LOG_GROUP} --start-time ${WINDOW_START_MS} --query 'events[].message' --output text | tr '\t' '\n' | jq -rR 'fromjson? | select(.message=="mail") | .outcome' | sort | uniq -c

Rule (b): a 204 with no new `mail` line is the five-an-hour limit (`modules/core/identity/infrastructure/email-otp.ts:63-71`): stop.

#### P2: Verify challenge, pass the second step and call session route

Verify within 10 minutes of the mail. A 401 or 403 is a stop. Do not retry with a guessed code.

Prompt for the eight-digit code from the received email. Type the prompt and the commands that use the variable directly into one terminal; do not use an editor's Run button while a prompt is waiting, because the button's command text becomes the answer:

    read -rs "OTP_CODE?One-time code: "

    print

Call the verify endpoint:

    TOKENS=$(curl -s -S -X POST "https://${AUTH_HOST}/v1/auth/email-otp/verify" -H 'content-type: application/json' -d "{\"email\":\"${OWNER_EMAIL}\",\"code\":\"${OTP_CODE}\"}")

Read the restricted token. It is not an admin token: it works for the second step, the set-up of a factor and sign-out only, and lasts 15 minutes:

    PRE_TOKEN=$(print -r -- "${TOKENS}" | jq -r '.accessToken')

Read which step the answer asks for:

    print -r -- "${TOKENS}" | jq -r '.secondFactor'

Expected: `verify` for a user with an authenticator app, or `setup` for a user with none. Do **If `verify`** or **If `setup`** below, then continue at "Read the access token".

**If `verify`:** prompt for the current code from the authenticator app. The owner types it:

    read -rs "TOTP_CODE?Authenticator code: "

    print

Call the second-step endpoint:

    TOKENS=$(curl -s -S -X POST "https://${AUTH_HOST}/v1/auth/second-factor/verify" -H "authorization: Bearer ${PRE_TOKEN}" -H 'content-type: application/json' -d "{\"method\":\"totp\",\"code\":\"${TOTP_CODE}\"}")

    unset TOTP_CODE

A 401 means a wrong or already used code: the owner waits for the next code and runs the prompt and this call once more. A second 401, or any 429, is a stop.

**If `setup`** (a user's first sign-in only): start the set-up with the restricted token:

    SETUP=$(curl -s -S -X POST "https://${AUTH_HOST}/v1/auth/second-factor/totp/start" -H "authorization: Bearer ${PRE_TOKEN}" -H 'content-type: application/json' -d '{}')

Show the key on screen only (one line of upper-case letters and digits). The owner adds it by hand to an authenticator app as a time-based key (six digits, 30 seconds), and does not copy it, save it or paste it anywhere:

    print -r -- "${SETUP}" | jq -r '.secret'

    unset SETUP

Prompt for the first code the app shows:

    read -rs "TOTP_CODE?Authenticator code: "

    print

Confirm it. The answer is the admin session. It also holds ten backup codes, which are never printed or kept:

    TOKENS=$(curl -s -S -X POST "https://${AUTH_HOST}/v1/auth/second-factor/totp/confirm" -H "authorization: Bearer ${PRE_TOKEN}" -H 'content-type: application/json' -d "{\"code\":\"${TOTP_CODE}\"}")

    unset TOTP_CODE

A 401 means the code was wrong (check the time on the phone): the owner runs the prompt and this call once more. A second 401, or any 429, is a stop.

Read the access token:

    ACCESS_TOKEN=$(print -r -- "${TOKENS}" | jq -r '.accessToken')

Prompt for the community slug from the first-owner provisioning:

    read -rs "COMMUNITY_SLUG?Community slug: "

    print

Call one route that requires a session:

    curl -s -S -o /dev/null -w '%{http_code}\n' -X POST "https://${API_HOST}/v1/access/grants/list" -H "authorization: Bearer ${ACCESS_TOKEN}" -H 'content-type: application/json' -d "{\"communitySlug\":\"${COMMUNITY_SLUG}\"}"

Expected: HTTP status `200`.

#### P3: Unverified recipient rejected

Set the unverified recipient address placeholder (spec S4):

    UNVERIFIED_EMAIL=proof-unverified@example.com

Call the start endpoint for the unverified address:

    curl -s -S -o /dev/null -w '%{http_code}\n' -X POST "https://${AUTH_HOST}/v1/auth/email-otp/start" -H 'content-type: application/json' -d "{\"email\":\"${UNVERIFIED_EMAIL}\"}"

Expected: HTTP status `503`.

Inspect the service's `mail` log event for that request:

    aws logs filter-log-events --profile ${AWS_PROFILE} --log-group-name ${LOG_GROUP} --start-time ${WINDOW_START_MS} --query 'events[].message' --output text | tr '\t' '\n' | jq -rR 'fromjson? | select(.message=="mail" and .outcome=="failed") | {operation,outcome,errorClass}'

Expected: `operation` is `send_email`, `outcome` is `failed`, and `errorClass` is `MessageRejected` (SES recipient rejection in sandbox), NOT `AccessDeniedException` (IAM denial). Note that `outcome` can also be `timeout`, which is a stop.
Note on CloudTrail: According to AWS documentation ([Logging Amazon SES API calls using AWS CloudTrail](https://docs.aws.amazon.com/ses/latest/dg/logging-using-cloudtrail.html)), SES data-plane sending calls (`SendEmail`) are not recorded in CloudTrail by default. The service's structured `mail` log event is the primary evidence. If CloudTrail data events are active, CloudTrail may be checked as supplementary verification.

#### P4: First-owner execution

Proven by the one-off step: `node /app/provision-owner.js` exited 0 with stdout `created` and empty stderr.

#### P5: Log hygiene and privacy

The owner runs P5 in the same shell. Start with `setopt pipefail`, then set the proof window end timestamp:

    setopt pipefail

    WINDOW_END_MS=$(( $(date +%s) * 1000 ))

Pull each log group once into a shell variable, held in memory and never written to disk. Do not use `--filter-pattern`. The AWS CLI v2 paginates `filter-log-events` automatically when `--query` and `--output text` are used; do not add `--max-items`, `--page-size`, or `--no-paginate`. Directly after each pull, `print $?` must print `0` (with `pipefail` set this is the status of the whole pipeline). Anything else is a stop:

    SERVICE_MSGS=$(aws logs filter-log-events --profile ${AWS_PROFILE} --log-group-name ${LOG_GROUP} --start-time ${WINDOW_START_MS} --end-time ${WINDOW_END_MS} --query 'events[].message' --output text | tr '\t' '\n')

    print $?

    ACCESS_MSGS=$(aws logs filter-log-events --profile ${AWS_PROFILE} --log-group-name ${API_ACCESS_LOG_GROUP} --start-time ${WINDOW_START_MS} --end-time ${WINDOW_END_MS} --query 'events[].message' --output text | tr '\t' '\n')

    print $?

Expected: `0` for both pipeline exit statuses.

Mandatory positive controls (content counts, not `wc -l`):

    print -r -- "${SERVICE_MSGS}" | grep -c '"message":"mail"'

Expected: at least the number of `start` calls in this run (e.g. `>= 2`).

    print -r -- "${ACCESS_MSGS}" | grep -c '"routeKey"'

Expected: at least the number of P1–P3 requests in the run (auth and API hostnames both write to the access log group through the tenant stage).

Either control below its minimum is a stop.

If `${ORG_SLUG}` or `${COMMUNITY_SLUG}` was unset by the provision procedure, prompt for them again at silent prompts:

    [[ -n "${ORG_SLUG}" ]] || read -rs "ORG_SLUG?Organisation slug: "

    print

    [[ -n "${COMMUNITY_SLUG}" ]] || read -rs "COMMUNITY_SLUG?Community slug: "

    print

Run privacy counts against service logs (one command per value; expected `0` each; record the printed integer; `grep` exiting with status 1 on a count of 0 is normal):

    print -r -- "${SERVICE_MSGS}" | grep -c -i -F -- "${OWNER_EMAIL}"

    print -r -- "${SERVICE_MSGS}" | grep -c -i -F -- "${UNVERIFIED_EMAIL}"

    print -r -- "${SERVICE_MSGS}" | grep -c -i -F -- "${OTP_CODE}"

    print -r -- "${SERVICE_MSGS}" | grep -c -i -F -- "${ORG_SLUG}"

    print -r -- "${SERVICE_MSGS}" | grep -c -i -F -- "${COMMUNITY_SLUG}"

    print -r -- "${SERVICE_MSGS}" | grep -c -i -F -- "${ACCESS_TOKEN}"

    print -r -- "${SERVICE_MSGS}" | grep -c -i -F -- "${PRE_TOKEN}"

    print -r -- "${SERVICE_MSGS}" | grep -c -i -F -- "Bearer"

    print -r -- "${SERVICE_MSGS}" | grep -c -i -F -- "@"

Run privacy counts against API access logs (one command per value; expected `0` each; record the printed integer; `grep` exiting with status 1 on a count of 0 is normal):

    print -r -- "${ACCESS_MSGS}" | grep -c -i -F -- "${OWNER_EMAIL}"

    print -r -- "${ACCESS_MSGS}" | grep -c -i -F -- "${UNVERIFIED_EMAIL}"

    print -r -- "${ACCESS_MSGS}" | grep -c -i -F -- "${OTP_CODE}"

    print -r -- "${ACCESS_MSGS}" | grep -c -i -F -- "${ORG_SLUG}"

    print -r -- "${ACCESS_MSGS}" | grep -c -i -F -- "${COMMUNITY_SLUG}"

    print -r -- "${ACCESS_MSGS}" | grep -c -i -F -- "${ACCESS_TOKEN}"

    print -r -- "${ACCESS_MSGS}" | grep -c -i -F -- "${PRE_TOKEN}"

    print -r -- "${ACCESS_MSGS}" | grep -c -i -F -- "Bearer"

    print -r -- "${ACCESS_MSGS}" | grep -c -i -F -- "@"

Inspect all `mail` log lines emitted during the window:

    print -r -- "${SERVICE_MSGS}" | jq -cR 'fromjson? | select(.message=="mail")'

Expected:

- `outcome` `ok` once per `start` call that sent mail;
- exactly one `failed` with `errorClass` `MessageRejected`;
- 0 `timeout`.

Verify key sets for `mail` lines:

    print -r -- "${SERVICE_MSGS}" | jq -cR 'fromjson? | select(.message=="mail") | keys'

Expected: prints exactly `["level","message","operation","outcome"]` for each `ok` line, and `["errorClass","level","message","operation","outcome"]` for the failed line.

Finish by unsetting all test and helper variables:

    unset SERVICE_MSGS ACCESS_MSGS OWNER_EMAIL UNVERIFIED_EMAIL OTP_CODE ORG_SLUG COMMUNITY_SLUG ACCESS_TOKEN PRE_TOKEN TOKENS

### Apply 2 — Re-park

The branch moves to the re-park commit (`enable_database = false`, `desired_count = 0` in `infra/regions/au/env/staging.tfvars`). From `infra/regions/au`, remove `service_image` from the gitignored local var file:

    sed -i '' '/^service_image/d' env/staging.local.tfvars

    grep -c '^service_image' env/staging.local.tfvars

Expected: `0`.

Run before-each-apply checks against the SHA named for that apply on origin.

Initialize Terraform with the staging backend:

    terraform init -backend-config=backend/staging.hcl -lockfile=readonly

Plan to the saved file outside the repository:

    terraform plan -no-color -var-file=env/staging.tfvars -var-file=env/staging.local.tfvars -out=${PLAN_FILE} -input=false | grep --line-buffered '^Plan:'

Expected plan summary: 0 to add, 0 to change, 18 to destroy. List addresses and actions:

    terraform show -json ${PLAN_FILE} | jq -r '.resource_changes[] | select(.change.actions != ["no-op"]) | "\(.change.actions | join(" ")) \(.address)"'

Expected addresses (each delete):

- `module.rds[0].aws_cloudwatch_metric_alarm.cpu_credit_balance`
- `module.rds[0].aws_cloudwatch_metric_alarm.database_connections`
- `module.rds[0].aws_cloudwatch_metric_alarm.free_storage_space`
- `module.rds[0].aws_cloudwatch_metric_alarm.freeable_memory`
- `module.rds[0].aws_db_instance.this`
- `module.rds[0].aws_db_parameter_group.this`
- `module.rds[0].aws_db_subnet_group.this`
- `module.rds[0].terraform_data.prod_protection`
- `aws_ecs_task_definition.db_ops[0]`
- `aws_iam_role.db_ops_execution[0]`
- `aws_iam_role.db_ops_task[0]`
- `aws_iam_role_policy.db_ops_execution[0]`
- `module.ingress.aws_ecs_cluster.this[0]`
- `module.ingress.aws_ecs_cluster_capacity_providers.this[0]`
- `module.ingress.aws_ecs_service.this[0]`
- `module.ingress.aws_ecs_task_definition.this[0]`
- `module.ingress.aws_iam_role_policy.pull[0]`
- `module.ingress.aws_vpc_security_group_ingress_rule.task_api[0]`

Apply that file:

    terraform apply -input=false ${PLAN_FILE} | grep --line-buffered -E ': (Creating|Still creating|Creation complete|Modifying|Still modifying|Modification complete|Destroying|Still destroying|Destruction complete)|Apply complete' | sed -l -E 's/ \[id=[^]]+\]//'

Delete the plan file:

    rm -f ${PLAN_FILE}

Run a follow-up plan to confirm staging is cleanly parked:

    terraform plan -var-file=env/staging.tfvars -var-file=env/staging.local.tfvars

Expected: `No changes. Your infrastructure matches the configuration.`

Record the UTC completion time under **Cost clock** below and calculate the total unpark duration.

### Cost clock and applies

- Apply 0 SHA: `edeaaca` (see Evidence)
- Apply 0 completed: about 20:11 UTC on 2026-10-14 (see Evidence)
- Apply 1 SHA: `6e9c65a`
- Apply 1 completed (cost anchor): about 2026-10-16T23:58Z
- Apply 2 SHA: `7433c59`
- Apply 2 completed: about 2026-10-17T02:15Z
- Total unpark window: about 2 h 17 min (2026-10-16T23:58Z to 2026-10-17T02:15Z); about 2.28 hours × USD 0.0468 ≈ USD 0.11. Inside the 24-hour target.
- Rate: USD 0.0468 per hour. 24-hour target 2026-10-17T23:58Z; 48-hour hard stop 2026-10-18T23:58Z.

### Evidence

Evidence (Apply 0 against `edeaaca`, 2026-10-14 UTC). Counts, statuses, and lengths only. No account id, ARN, hostname, email address, or registry host.

- Applied by the owner at `edeaaca` on 2026-10-14, completed about 20:11 UTC, using a saved plan file outside the repository. Plan: 10 to add, 2 to change, 0 to destroy. Applied: 10 added, 2 changed, 0 destroyed.
- Created: `aws_sesv2_configuration_set.mail[0]`, `aws_sesv2_email_identity.mail[0]`, `aws_sesv2_email_identity_mail_from_attributes.mail[0]`, `aws_iam_role_policy.ses_send[0]`, `aws_route53_record.ses_dkim[0]`, `[1]`, `[2]`, `aws_route53_record.ses_mail_from_mx[0]`, `aws_route53_record.ses_mail_from_txt[0]`, `aws_route53_record.ses_dmarc_txt[0]`.
- Changed in place: `module.db_secrets.aws_kms_key.secrets` and `module.envelope.aws_iam_role_policy.task_secrets` — the first-owner policy change from pull request 52, applied here for the first time.
- No existing DNS record was updated, replaced or deleted.
- Read-only checks at about 23:22 UTC: the mail domain identity `SUCCESS` with sending enabled; DKIM `SUCCESS`; MAIL FROM `SUCCESS`; one sandbox recipient verified (`SUCCESS`). The account is still in the SES sandbox (production access off, 200 messages a day).
- The recipient address was entered at a silent prompt and is in no file.
- Apply 1 was not run on the `email-provider` branch: no published image contained that chunk's code. The live proof (Apply 1 onward) is `ses-sign-in-proof`.

Evidence (Apply 1 against `6e9c65a`, 2026-10-16 UTC). Counts, statuses, lengths, short commit SHAs and UTC times only. No account id, ARN, hostname, registry host, email address, image digest, task id, OTP code, token, slug or secret.

- **Pre-checks** (all before spend, 2026-10-16): `DEPLOY_SHA` = main `81f4960` (contains the email-provider merge; `merge-base --is-ancestor` ok). publish job: success. ECR image for that full-SHA tag present (digest length 71; digest held in shell, not recorded). Scan `COMPLETE`, CRITICAL 0, HIGH 0. SES: domain identity DKIM `SUCCESS`, VerificationStatus `SUCCESS`, MAIL FROM `SUCCESS`. ProductionAccessEnabled `False` (sandbox). Owner address (verified shared mailbox; length held in shell, not recorded) VerificationStatus `SUCCESS`. Staging parked before Apply 1: 0 RDS instances, 0 ECS clusters.
- **Apply 1** at branch SHA `6e9c65a` (owner). `service_image` written to the gitignored local var file (grep count 1); init ok. Saved plan: 18 to add, 0 to change, 0 to destroy; addresses matched the runbook list exactly (the `^Plan:` grep printed nothing because Terraform colours the line; the assistant read the summary from `terraform show -json`). Apply complete: 18 added, 0 changed, 0 destroyed. UTC completion about 2026-10-16T23:58Z. Rate USD 0.0468 per hour. 24-hour target 2026-10-17T23:58Z; 48-hour hard stop 2026-10-18T23:58Z. Plan file deleted. RDS available.
- **One-offs:**
  - `db-bootstrap`: exit 0, stopped reason "Essential container in task exited", stdout one integer, nothing else.
  - `db-migrate`: exit 0, ten `applied` lines 0000–0009 in journal order, `done applied=10 total=10`.
  - `provision-owner`: synthetic slugs generated in the shell as `proof-` plus 8 hex characters, never printed or recorded, kept set until P5 so they were never retyped (deviation from the runbook's typed prompts; better). Secret created under the customer-managed secrets key; one-off exit 0, stdout `created`. Secret deleted with force-delete-without-recovery; a describe 5 seconds later still found it (deletion is asynchronous); a read-only describe seconds later returned ResourceNotFoundException.
- **Running-task check:** services-stable; running task image digest equals the pre-checked digest (match); task definition env names include `MAIL_FROM_ADDRESS` and `SES_CONFIGURATION_SET`; 1 running, 1 desired, 1 deployment.
- **P1:** start → 204. One `mail` line `send_email` `ok`. Owner confirmed exactly one email from the sender address, subject "Your sign-in code" (no code in subject), eight-digit code in body. Start calls for the owner address: 1 of cap 3.
- **P2:** verify succeeded; access token length 43; `POST /v1/access/grants/list` with the session → 200.
- **P3:** start for the unverified example.com placeholder → 503; `mail` line outcome `failed`, errorClass `MessageRejected` (not `AccessDeniedException`).
- **P4:** provision-owner `created` (above).
- **P5:** pulls with pipefail ok. Positive controls: mail lines 2 (≥ 2 start calls), routeKey lines 6 (≥ number of P1–P3 requests; auth and API hostnames both write to the access log group through the tenant stage). Privacy counts, service log / access log: owner email 0/0, unverified email 0/0, OTP code 0/0, organisation slug 0/0, community slug 0/0, access token 0/0, `Bearer` 0/0, the at-sign character 0/0. Mail key sets: `["level","message","operation","outcome"]` for the ok line, `["errorClass","level","message","operation","outcome"]` for the failed line. 0 timeout.
- Spot interruptions: none. Proof reruns: none.

Evidence (Apply 2 against `7433c59`, 2026-10-17 UTC). Counts, statuses, lengths, short commit SHAs and UTC times only. No account id, ARN, hostname, registry host, email address, image digest, task id, OTP code, token, slug or secret.

- **Apply 2** at branch SHA `7433c59` (owner). Local `service_image` line removed (grep count 0). Saved plan: 0 to add, 0 to change, 18 to destroy; the 18 addresses were exactly Apply 1's 18, each delete. Apply complete: 0 added, 0 changed, 18 destroyed. UTC completion about 2026-10-17T02:15Z. Plan file deleted.
- Follow-up plan: `No changes. Your infrastructure matches the configuration.`
- Read-only checks after: 0 RDS instances, 0 ECS clusters; the SES domain identity (1) and the configuration set (1) remain; no provision secret (not found).
- Total unpark window: about 2 h 17 min (2026-10-16T23:58Z to 2026-10-17T02:15Z); about 2.28 hours × USD 0.0468 ≈ USD 0.11. Inside the 24-hour target.

### Findings from the SES sign-in proof run

1. The editor's chat/Run input sometimes sends a command to a different shell than the one holding the variables. Two commands ran in the main checkout's shell: one SES describe failed on that shell's expired default login; one P3 curl had an empty host and reached nothing. Neither touched staging. Type commands that use held variables directly into the one terminal.
2. The chat input turned the at-sign into a full-width `＠` (U+FF20), so the first at-sign count searched the wrong character. Rerun with `AT=$'\x40'` gave 0/0. A literal at-sign in a pasted command is not reliable through that path.
3. Secret delete with force-delete-without-recovery is asynchronous; a describe a few seconds later can still succeed. Poll until ResourceNotFoundException.
4. ECS task ids are 32 characters (an earlier expectation of 36 was wrong).
5. `grep '^Plan:'` misses Terraform's coloured summary; use `-no-color` on plan.

## Staging proof run

This section is the operator path for `docs/specs/2026-10-12-staging-proof-run.md`. The human owner runs every apply, every `aws ecs run-task`, and `put-secret-value`. The owner's assistant is read-only: it describes resources, reads CloudTrail and CloudWatch Logs, calls the staging hostnames over HTTP, and runs the signed-out browser pass. An agent does not. Stop after any failed proof, or after a second failure on the same step (AGENTS.md section 12). Then re-park before more attempts. The 48-hour hard stop is measured from apply 1 completion; the owner, not the assistant, runs the re-park at that hard stop even if proofs remain.

Shell variables and placeholders only. Never paste an account id, ARN, hostname, registry host, secret name, key id, task id, IP address or email address into evidence. Say "the api hostname", "the auth hostname", and "the admin origin". Values that come from AWS at run time (a subnet, a security group, a task definition revision, a secret id, a role ARN, a window timestamp) are held in shell variables and never recorded. In zsh write `${VAR}:text`, not `$VAR:text`. Do not put an inline `#` comment inside a command string. Single-quoted JSON for `--overrides`. One pasteable command per indented block.

Every one-off this section defines (2a, 2b, 2c, both row-count commands, and the Secrets Manager read in 7a) prints only its fixed success form on success. On any failure it prints exactly the word `fail` to stderr, exits 1, and never prints an error object, a message, a stack, a host, a port, a secret name or an ARN. The image has no shell: every one-off is a `node` invocation.

### Pre-checks (assistant, read-only)

Hold `${DEPLOY_SHA}` as the latest `main` SHA that contains `db-migrate-command`, `fix/2026-10-12-request-error-log`, and `entitlements-plans` (`cd19f0b` or later). Confirm all three are on that SHA. Never record registry hosts or URLs.

1. Publish and admin-publish conclusions for that commit (record conclusion only). Hold the run id for that commit, then print the two jobs' conclusions. Expected: both `success`.

   RUN_ID=$(gh run list --commit ${DEPLOY_SHA} --workflow ci.yml --json databaseId --jq '.[0].databaseId')

   gh run view ${RUN_ID} --json jobs --jq '.jobs[] | select(.name=="publish" or .name=="admin-publish") | {name,conclusion}'

2. Image digest for that tag (record the digest only; never the registry host). Repository name is `ch-staging/service` (`infra/modules/aws-ingress/main.tf`):

   aws ecr describe-images --profile ${AWS_PROFILE} --repository-name ch-staging/service --image-ids imageTag=${DEPLOY_SHA} --query 'imageDetails[0].imageDigest' --output text

3. Scan status and CRITICAL count for that tag (record status and the CRITICAL count only). An absent CRITICAL count means zero findings of that severity.

   aws ecr describe-image-scan-findings --profile ${AWS_PROFILE} --repository-name ch-staging/service --image-id imageTag=${DEPLOY_SHA} --query '{status:imageScanStatus.status,critical:imageScanFindings.findingSeverityCounts.CRITICAL || `0`}' --output json

4. Confirm repository variables `ADMIN_API_ORIGIN` and `ADMIN_AUTH_ORIGIN` are set. Record "both origins present" and "no placeholder"; never URLs.

5. Migration tags in the journal at that commit (record the tags in order; those are the expected `applied <tag>` lines for proof 3):

   git show ${DEPLOY_SHA}:packages/db/drizzle/meta/_journal.json | jq -r '.entries[].tag'

**Stop if:** publish failed, the scan is not `COMPLETE`, or `CRITICAL` is above 0.

### Cost anchor

The owner records the UTC time when apply 1 completes (after the apply returns, not when the plan was shown). The 24-hour target and the 48-hour hard stop are measured from that instant to the start of the re-park apply. At the hard stop the owner re-parks even if proofs remain. The assistant does not act on the hard stop.

### Before each apply

Run the checks under **Before each apply** above: clean tree, `git rev-parse HEAD` equals the SHA named for that apply and that SHA is on origin, both var files passed with the gitignored file last, `terraform init` with `-lockfile=readonly`.

### Apply 1 and apply 2

Profile `${AWS_PROFILE}` (default `ch-admin`). Region `ap-southeast-2`. From `infra/regions/au`.

Hold `${PLAN_FILE}` as a path outside this repository. The plan file holds sensitive values. It lives outside the repository and is deleted after the apply.

**Apply 1 (owner)** — Task 2 SHA, no `service_image` in either var file.

1. Run the before-each-apply checks.
2. `terraform init -backend-config=backend/staging.hcl -lockfile=readonly`
3. Plan to the saved file. Only the summary line is shown. Expected: eight `module.rds[0]` creates, nothing else.

   terraform plan -var-file=env/staging.tfvars -var-file=env/staging.local.tfvars -out=${PLAN_FILE} -input=false | grep --line-buffered '^Plan:'

4. List addresses and actions from that file:

   terraform show -json ${PLAN_FILE} | jq -r '.resource_changes[] | select(.change.actions != ["no-op"]) | "\(.change.actions | join(" ")) \(.address)"'

5. **Stop** if the plan changes `module.admin_static[0].aws_cloudfront_response_headers_policy.admin` or `module.ingress.aws_apigatewayv2_api.tenant`, or if the counts differ from eight RDS creates. Reconcile state first; the cost window has not started.
6. Apply that file. Progress lines show as they happen; resource ids are stripped. Record the UTC completion time under **Cost anchor**.

   terraform apply -input=false ${PLAN_FILE} | grep --line-buffered -E ': (Creating|Still creating|Creation complete|Modifying|Still modifying|Modification complete|Destroying|Still destroying|Destruction complete)|Apply complete' | sed -l -E 's/ \[id=[^]]+\]//'

7. Delete the plan file:

   rm -f ${PLAN_FILE}

8. Wait until the RDS instance status is `available` (read-only describe; do not record identifiers).

**Abandoning after apply 1 only** (apply 2 never ran): commit and push the re-park flags (`enable_database = false`, `desired_count = 0`), leave no `service_image` in the gitignored file, then plan and apply with the same saved-plan method above. Expect the eight database resources under `module.rds[0]` destroyed.

**Apply 2 (owner)** — digest in the gitignored `staging.local.tfvars` only.

1. Set `service_image` to the digest URI from the pre-check (`<registry>/ch-staging/service@sha256:<digest>`). The registry host stays only in that gitignored file.
2. Plan to the saved file. Only the summary line is shown. Expected: exactly ten new ECS-related resources (cluster, capacity providers, service task definition, service, ECR pull policy, task API ingress rule, ops task definition, ops execution role, ops task role, ops execution policy). **Stop** if the plan shows anything else.

   terraform plan -var-file=env/staging.tfvars -var-file=env/staging.local.tfvars -out=${PLAN_FILE} -input=false | grep --line-buffered '^Plan:'

3. List addresses and actions from that file:

   terraform show -json ${PLAN_FILE} | jq -r '.resource_changes[] | select(.change.actions != ["no-op"]) | "\(.change.actions | join(" ")) \(.address)"'

4. Apply that file. Progress lines show as they happen; resource ids are stripped.

   terraform apply -input=false ${PLAN_FILE} | grep --line-buffered -E ': (Creating|Still creating|Creation complete|Modifying|Still modifying|Modification complete|Destroying|Still destroying|Destruction complete)|Apply complete' | sed -l -E 's/ \[id=[^]]+\]//'

5. Delete the plan file:

   rm -f ${PLAN_FILE}

6. Wait until the ECS service is stable and the VPC link name `ch-staging-link` is `AVAILABLE`.

### Retrospective record (CSP and CORS, 2026-10-12)

The owner applied the admin content-security-policy change and the gateway CORS change to staging on 2026-10-12 at about 09:01 UTC from commit `836a3f9`, before those commits merged. Plan for that apply: 0 to add, 2 to change, 0 to destroy. CloudTrail shows one update to the tenant gateway API and one update to the CloudFront response-headers policy in the same second, made through Terraform with no error. The apply worktree was moved to `836a3f9` two minutes earlier and stayed there until this run; no later commit on that branch touched `infra/`. Apply 1 of this run planned no change to either resource. Record counts and addresses with action only; no ARNs.

### One-off network

Hold these in the shell. Never record their values.

| Variable                     | Meaning                                                                                                                      |
| ---------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| `${AWS_PROFILE}`             | Apply and one-off profile (default `ch-admin`)                                                                               |
| `${CLUSTER}`                 | ECS cluster name for staging (`ch-staging`; `aws_ecs_cluster.this` name = `var.name` in `infra/modules/aws-ingress/main.tf`) |
| `${SERVICE}`                 | ECS service name for staging (`ch-staging`; `aws_ecs_service.this` name = `var.name`)                                        |
| `${SERVICE_TASK_DEFINITION}` | Service task definition family (`ch-staging`, from `aws_ecs_task_definition.this` family = `var.name`)                       |
| `${OPS_TASK_DEFINITION}`     | Ops task definition family (`ch-staging-db-ops`)                                                                             |
| `${SUBNET}`                  | Staging public subnet id (from Terraform / describe; never recorded)                                                         |
| `${TASK_SECURITY_GROUP}`     | Task security group id (from Terraform / describe; never recorded)                                                           |
| `${LOG_GROUP}`               | Service log group `/community-hub/ch-staging/service` (streams use prefixes `service` and `db-ops`)                          |
| `${API_ACCESS_LOG_GROUP}`    | Tenant API access log group `/community-hub/ch-staging/api-access`                                                           |
| `${API_HOSTNAME}`            | Api hostname from Terraform / DNS (never recorded; say "the api hostname" in evidence)                                       |

Same network pattern as **Apply product migrations**: task security group, staging public subnet, public address. Command override only; do not set `entryPoint`. Service container name is `service` (`awslogs-stream-prefix` `service`). Ops container name is `db-ops` (`awslogs-stream-prefix` `db-ops`). Each start command ends with `&& print ${#TASK_ARN}`; the number printed is the length of the task id. After each one-off, wait stopped, describe the exit code, and read the log stream. The stopped reason is read and never pasted when it can name a registry or a secret.

**After a service-container one-off** (2a, 2b, 2c, 2e, 7a), run these three in order:

    aws ecs wait tasks-stopped --profile ${AWS_PROFILE} --cluster ${CLUSTER} --tasks ${TASK_ARN}

    aws ecs describe-tasks --profile ${AWS_PROFILE} --cluster ${CLUSTER} --tasks ${TASK_ARN} --query 'tasks[0].[containers[0].exitCode,stoppedReason]' --output text

    aws logs get-log-events --profile ${AWS_PROFILE} --log-group-name ${LOG_GROUP} --log-stream-name "service/service/${TASK_ARN##*/}" --query 'events[].message' --output text | tr '\t' '\n'

**After a db-ops-container one-off** (2d, both row-count commands, and migrate under **Apply product migrations**), run these three in order:

    aws ecs wait tasks-stopped --profile ${AWS_PROFILE} --cluster ${CLUSTER} --tasks ${TASK_ARN}

    aws ecs describe-tasks --profile ${AWS_PROFILE} --cluster ${CLUSTER} --tasks ${TASK_ARN} --query 'tasks[0].[containers[0].exitCode,stoppedReason]' --output text

    aws logs get-log-events --profile ${AWS_PROFILE} --log-group-name ${LOG_GROUP} --log-stream-name "db-ops/db-ops/${TASK_ARN##*/}" --query 'events[].message' --output text | tr '\t' '\n'

### Proof 1 — service healthy

After apply 2 is stable. Owner applied; assistant runs every read-only step below. Record the image digest only, and say "the api hostname" for the health requests. Hold `${EXPECTED_DIGEST}` from the pre-check (the `sha256:…` value only).

1. Running and pending counts (expected `1` and `0`):

   aws ecs describe-services --profile ${AWS_PROFILE} --cluster ${CLUSTER} --services ${SERVICE} --query 'services[0].[runningCount,pendingCount]' --output text

2. Running task last status, health, and image digest (expected `RUNNING`, `HEALTHY`, digest equal to `${EXPECTED_DIGEST}`):

   aws ecs list-tasks --profile ${AWS_PROFILE} --cluster ${CLUSTER} --service-name ${SERVICE} --desired-status RUNNING --query 'taskArns[0]' --output text

Hold the printed ARN in `${TASK_ARN}` (never recorded). Then:

    aws ecs describe-tasks --profile ${AWS_PROFILE} --cluster ${CLUSTER} --tasks ${TASK_ARN} --query 'tasks[0].[lastStatus,healthStatus,containers[0].imageDigest]' --output text

3. No stopped task for this service since apply 2 (expected empty task ARN list, or only tasks that stopped before apply 2 — if any ARN prints, describe it and stop unless it clearly predates apply 2; do not record ARNs):

    aws ecs list-tasks --profile ${AWS_PROFILE} --cluster ${CLUSTER} --service-name ${SERVICE} --desired-status STOPPED --query 'taskArns' --output text

4. Five `GET /health` on the api hostname (expected five lines of `200`):

    curl -sS -o /dev/null -w '%{http_code}\n' "https://${API_HOSTNAME}/health"

    curl -sS -o /dev/null -w '%{http_code}\n' "https://${API_HOSTNAME}/health"

    curl -sS -o /dev/null -w '%{http_code}\n' "https://${API_HOSTNAME}/health"

    curl -sS -o /dev/null -w '%{http_code}\n' "https://${API_HOSTNAME}/health"

    curl -sS -o /dev/null -w '%{http_code}\n' "https://${API_HOSTNAME}/health"

5. Cloud Map instance count and custom health status. Namespace name is `ch-staging.local` (`aws_service_discovery_private_dns_namespace.this` name = `${var.name}.local` in `infra/modules/aws-ingress/main.tf`); discovery service name is `service` (`aws_service_discovery_service.this`). ECS registers the task through `service_registries` on `aws_ecs_service.this` and manages custom health via `health_check_custom_config` (failure_threshold 1). Hold ids in shell variables; never record them. Pass: print shows count `1` and status `HEALTHY` only (a count and a status; never an id). This check was added after the 2026-10-13 run and has not yet been run against a live service.

    NAMESPACE_ID=$(aws servicediscovery list-namespaces --profile ${AWS_PROFILE} --filters Name=NAME,Values=ch-staging.local --query 'Namespaces[0].Id' --output text)

    DISCOVERY_SERVICE_ID=$(aws servicediscovery list-services --profile ${AWS_PROFILE} --filters Name=NAMESPACE_ID,Values=${NAMESPACE_ID} --query "Services[?Name=='service'].Id | [0]" --output text)

    aws servicediscovery get-instances-health-status --profile ${AWS_PROFILE} --service-id ${DISCOVERY_SERVICE_ID} --query '{count: length(keys(Status || `{}`)), statuses: values(Status || `{}`)}' --output json

**Stop if** any check fails: stop the proofs and re-park.

### Proof 2a–2e command overrides

Owner runs each `aws ecs run-task`. Assistant reads exit codes and log lines. Do not set `entryPoint`. Paste only exit code and the command's own stdout or stderr when this section fixes their form.

**2a — `/tmp` write (service).** Expected: exit 0, stderr empty. The service stays at 1 of 1.

    TASK_ARN=$(aws ecs run-task \
      --profile ${AWS_PROFILE} \
      --cluster ${CLUSTER} \
      --task-definition ${SERVICE_TASK_DEFINITION} \
      --launch-type FARGATE \
      --network-configuration "awsvpcConfiguration={subnets=[${SUBNET}],securityGroups=[${TASK_SECURITY_GROUP}],assignPublicIp=ENABLED}" \
      --overrides '{"containerOverrides":[{"name":"service","command":["node","--input-type=module","-e","import{writeFileSync}from'\''node:fs'\'';try{writeFileSync('\''/tmp/proof-write'\'','\''ok'\'');}catch{console.error('\''fail'\'');process.exit(1);}"]}]}' \
      --query 'tasks[0].taskArn' --output text) && print ${#TASK_ARN}

Next: the three **After a service-container one-off** commands.

**2b — uid and gid (service).** Expected: stdout exactly `1000 1000`, stderr empty, exit 0.

    TASK_ARN=$(aws ecs run-task \
      --profile ${AWS_PROFILE} \
      --cluster ${CLUSTER} \
      --task-definition ${SERVICE_TASK_DEFINITION} \
      --launch-type FARGATE \
      --network-configuration "awsvpcConfiguration={subnets=[${SUBNET}],securityGroups=[${TASK_SECURITY_GROUP}],assignPublicIp=ENABLED}" \
      --overrides '{"containerOverrides":[{"name":"service","command":["node","--input-type=module","-e","try{console.log(String(process.getuid())+'\'' '\''+String(process.getgid()));}catch{console.error('\''fail'\'');process.exit(1);}"]}]}' \
      --query 'tasks[0].taskArn' --output text) && print ${#TASK_ARN}

Next: the three **After a service-container one-off** commands.

**2c — read-only root (service).** Tries to write under `/app` and exits 0 only if the write is refused. Expected: exit 0, stderr empty.

    TASK_ARN=$(aws ecs run-task \
      --profile ${AWS_PROFILE} \
      --cluster ${CLUSTER} \
      --task-definition ${SERVICE_TASK_DEFINITION} \
      --launch-type FARGATE \
      --network-configuration "awsvpcConfiguration={subnets=[${SUBNET}],securityGroups=[${TASK_SECURITY_GROUP}],assignPublicIp=ENABLED}" \
      --overrides '{"containerOverrides":[{"name":"service","command":["node","--input-type=module","-e","import{writeFileSync}from'\''node:fs'\'';try{writeFileSync('\''/app/proof-write'\'','\''ok'\'');console.error('\''fail'\'');process.exit(1);}catch{}"]}]}' \
      --query 'tasks[0].taskArn' --output text) && print ${#TASK_ARN}

Next: the three **After a service-container one-off** commands.

**2d — bootstrap (ops).** After 2a–2c. Command `["node","/app/db-bootstrap.js"]`. Expected: exit 0, stdout exactly one integer and one newline, stderr empty. A non-integer or a non-zero exit stops the run.

    TASK_ARN=$(aws ecs run-task \
      --profile ${AWS_PROFILE} \
      --cluster ${CLUSTER} \
      --task-definition ${OPS_TASK_DEFINITION} \
      --launch-type FARGATE \
      --network-configuration "awsvpcConfiguration={subnets=[${SUBNET}],securityGroups=[${TASK_SECURITY_GROUP}],assignPublicIp=ENABLED}" \
      --overrides '{"containerOverrides":[{"name":"db-ops","command":["node","/app/db-bootstrap.js"]}]}' \
      --query 'tasks[0].taskArn' --output text) && print ${#TASK_ARN}

Next: the three **After a db-ops-container one-off** commands.

**2e — probe (service).** After 2d succeeds. Command `["node","/app/probe.js"]`. Expected: stdout `pass`, stderr empty, exit 0.

    TASK_ARN=$(aws ecs run-task \
      --profile ${AWS_PROFILE} \
      --cluster ${CLUSTER} \
      --task-definition ${SERVICE_TASK_DEFINITION} \
      --launch-type FARGATE \
      --network-configuration "awsvpcConfiguration={subnets=[${SUBNET}],securityGroups=[${TASK_SECURITY_GROUP}],assignPublicIp=ENABLED}" \
      --overrides '{"containerOverrides":[{"name":"service","command":["node","/app/probe.js"]}]}' \
      --query 'tasks[0].taskArn' --output text) && print ${#TASK_ARN}

Next: the three **After a service-container one-off** commands.

**Stop if:** proof 1 (service healthy) or any of 2a–2e fails — go to re-park.

### Proof 3

Run **Apply product migrations** twice (same network as 2d). First run: one `applied <tag>` per journal entry from the pre-check, then `done applied=<n> total=<m>`. Second run: stdout exactly `done applied=0 total=<m>`, no `applied` lines. Exit 0 and stderr empty both times.

**Stop if:** exit 1.

### HTTP proofs (assistant)

Shapes only. Never paste hostnames or the synthetic address into evidence.

**Proof 4 — preflight.** `OPTIONS` to `/v1/access/grants/list` on the api hostname and again on the auth hostname. Headers: `Origin` set to the admin origin, `Access-Control-Request-Method: POST`, `Access-Control-Request-Headers: authorization,content-type`. Repeat both with an origin that is not the admin origin. Expected for the admin origin: status 204; CORS headers match `cors_configuration` in `infra/modules/aws-ingress/main.tf` (`access-control-allow-origin` reflects the admin origin, methods include `GET`, `POST` and `OPTIONS`, headers include `authorization` and `content-type`, no `access-control-allow-credentials`). Record status and that the headers match; do not paste origin strings or full header values. Other `https://` origin: the preflight passes too, because parish websites must pass. Then send the same path a `POST` with that origin and no token: expect 403 with an empty body, where no `Origin` gives 401. An `http://` origin gets no `access-control-allow-origin`. Control: the same preflight to the ops hostname `/health` → expect 404 and no `access-control-allow-origin`. Record whether the service log group shows an `OPTIONS` line. The webhooks hostname answer is recorded and not asserted.

**Proof 5 — email OTP.** Two `POST` requests to the auth hostname path `/v1/auth/email-otp/start`, header `content-type: application/json`, body `{"email":"<synthetic>"}`. The synthetic address uses local part `proof` plus eight random hex digits and a domain reserved for tests under RFC 2606; generate it for the run and never write it into the runbook. Then one `POST` with a malformed address. Expected: both valid requests return 503 with an empty body; malformed returns 400 with an empty body. A 500 means stop and record `errorClass` / `errorCode` from the request log at once. A 204 means a mail port other than the boot port is running; stop.

Hold `${WINDOW_START}` and `${WINDOW_END}` as ISO-8601 timestamps for the CloudTrail window (set from the request times; never recorded in evidence beyond "the proof 5 window"). Hold `${TASK_ROLE_ARN}` from a read-only role describe (never recorded). CloudTrail event history can lag by about 15 minutes; wait before treating a missing event as a failure.

After the first request, count `GenerateDataKey` (expected 1) and list encryption-context key names only (expected `key_kind`, `region`, `key_version`):

    aws cloudtrail lookup-events --profile ${AWS_PROFILE} --lookup-attributes AttributeKey=EventName,AttributeValue=GenerateDataKey --start-time ${WINDOW_START} --end-time ${WINDOW_END} --output json | jq --arg role "${TASK_ROLE_ARN}" '[.Events[] | (.CloudTrailEvent | fromjson) as $e | select(($e.userIdentity.arn // $e.userIdentity.sessionContext.sessionIssuer.arn // "") | tostring | contains($role | split("/") | last))] | {count: length, context_keys: ([.[].CloudTrailEvent | fromjson | .requestParameters.encryptionContext // {} | keys[]] | unique)}'

After the first request, count `Decrypt` (expected 1) with the same context key names:

    aws cloudtrail lookup-events --profile ${AWS_PROFILE} --lookup-attributes AttributeKey=EventName,AttributeValue=Decrypt --start-time ${WINDOW_START} --end-time ${WINDOW_END} --output json | jq --arg role "${TASK_ROLE_ARN}" '[.Events[] | (.CloudTrailEvent | fromjson) as $e | select(($e.userIdentity.arn // $e.userIdentity.sessionContext.sessionIssuer.arn // "") | tostring | contains($role | split("/") | last))] | {count: length, context_keys: ([.[].CloudTrailEvent | fromjson | .requestParameters.encryptionContext // {} | keys[]] | unique)}'

After the second request, re-run the same two lookups on the widened window: expect one more `Decrypt` (count increases by 1) and no second `GenerateDataKey` (count stays 1).

Service log: `kms` lines with fields `operation` (`generate_data_key` or `decrypt`), `outcome` (`ok`), `key_kind` (`identity`); no `errorClass` on those lines. Then continue to proofs 6a–6f as needed, and run **Row counts (counts only)** only after both valid sign-in-code requests have returned 503 (and the CloudTrail and `kms` checks above).

**Proof 6 — refused routes.** All `POST` with `content-type: application/json`. Placeholder slug e.g. `proof-run-no-community`. Where a bearer is required, use 43 random base64url characters.

- 6a. Api hostname `/v1/access/grants/list`, body `{"communitySlug":"<slug>"}`, no `Authorization`. Expected: 401, empty body.
- 6b. Same path and body with `Authorization: Bearer` plus 43 random base64url characters. Expected: 401, empty body (needs proof 3).
- 6c. Same body to the auth hostname. Expected: 404, empty body.
- 6d. Body with an extra key on the api hostname: `{"communitySlug":"proof-run-no-community","extra":true}`. Expected: 400, empty body (`apps/api/src/access-routes.ts` / test).
- 6e. Api hostname `/v1/entitlements/list`, body `{"communitySlug":"<slug>"}`, no `Authorization`. Expected: 401, empty body.
- 6f. Api hostname `/v1/entitlements/toggle`, body `{"communitySlug":"<slug>","key":"people.directory","enabled":true}`, no `Authorization`. Expected: 401. With a bearer of 43 random base64url characters, also 401 (needs proof 3). On the auth hostname, either body returns 404.

### Row counts (counts only)

Do not run these one-offs until both valid sign-in-code requests have returned 503. Proof 5, after the OTP requests, their CloudTrail and `kms` log checks, and before proof 7b. Owner runs two ops one-offs on family `${OPS_TASK_DEFINITION}`, container `db-ops`, same network as 2d. The ops task already injects `PGHOST`, `PGPORT`, `PGDATABASE`, `PGPASSWORD_IDENTITY`, and `PGPASSWORD_PLATFORM` (`apps/api/src/db-ops-env.ts` and `aws_ecs_task_definition.db_ops`). Login `identity` reads `PGPASSWORD_IDENTITY`. Login `platform` reads `PGPASSWORD_PLATFORM`. CA file is `/app/certs/rds-ap-southeast-2-bundle.pem` (`IMAGE_CERT_PATH` in `apps/api/src/env.ts`). Each command uses `@community-hub/db` `createDirectSql` the same way `apps/api/src/probe.ts` does: omit `servername` because ops `PGHOST` is DNS, not an IP. Output is one line of space-separated integers in the fixed table order only.

**Identity** — tables in order: `identity_keys`, `otp_challenges`, `users`, `sessions`, `passkey_challenges`, `passkey_credentials`. Expected after proof 3 and the proof 5 OTP posts: `1 0 0 0 0 0`.

    TASK_ARN=$(aws ecs run-task \
      --profile ${AWS_PROFILE} \
      --cluster ${CLUSTER} \
      --task-definition ${OPS_TASK_DEFINITION} \
      --launch-type FARGATE \
      --network-configuration "awsvpcConfiguration={subnets=[${SUBNET}],securityGroups=[${TASK_SECURITY_GROUP}],assignPublicIp=ENABLED}" \
      --overrides '{"containerOverrides":[{"name":"db-ops","command":["node","--input-type=module","-e","import{createDirectSql}from'\''@community-hub/db'\'';import{readFileSync}from'\''node:fs'\'';try{const pem=readFileSync('\''/app/certs/rds-ap-southeast-2-bundle.pem'\'','\''utf8'\'');const e=process.env;const sql=createDirectSql({host:e.PGHOST,port:Number(e.PGPORT),database:e.PGDATABASE,user:'\''identity'\'',password:e.PGPASSWORD_IDENTITY,ca:pem});const t=['\''identity_keys'\'','\''otp_challenges'\'','\''users'\'','\''sessions'\'','\''passkey_challenges'\'','\''passkey_credentials'\''];const o=[];for(const n of t){const r=await sql.unsafe('\''select count(*)::int c from identity.'\''+n);o.push(r[0].c);}console.log(o.join('\'' '\''));await sql.end({timeout:1});}catch{console.error('\''fail'\'');process.exit(1);}"]}]}' \
      --query 'tasks[0].taskArn' --output text) && print ${#TASK_ARN}

Next: the three **After a db-ops-container one-off** commands.

**Platform** — tables in order: `organisations`, `communities`, `plans`, `plan_entitlements`, `add_ons`, `add_on_entitlements`, `organisation_plans`, `organisation_add_ons`, `community_allocations`, `community_toggles`, `entitlement_overrides`, `feature_flags`. Expected on a fresh database: twelve zeros.

    TASK_ARN=$(aws ecs run-task \
      --profile ${AWS_PROFILE} \
      --cluster ${CLUSTER} \
      --task-definition ${OPS_TASK_DEFINITION} \
      --launch-type FARGATE \
      --network-configuration "awsvpcConfiguration={subnets=[${SUBNET}],securityGroups=[${TASK_SECURITY_GROUP}],assignPublicIp=ENABLED}" \
      --overrides '{"containerOverrides":[{"name":"db-ops","command":["node","--input-type=module","-e","import{createDirectSql}from'\''@community-hub/db'\'';import{readFileSync}from'\''node:fs'\'';try{const pem=readFileSync('\''/app/certs/rds-ap-southeast-2-bundle.pem'\'','\''utf8'\'');const e=process.env;const sql=createDirectSql({host:e.PGHOST,port:Number(e.PGPORT),database:e.PGDATABASE,user:'\''platform'\'',password:e.PGPASSWORD_PLATFORM,ca:pem});const t=['\''organisations'\'','\''communities'\'','\''plans'\'','\''plan_entitlements'\'','\''add_ons'\'','\''add_on_entitlements'\'','\''organisation_plans'\'','\''organisation_add_ons'\'','\''community_allocations'\'','\''community_toggles'\'','\''entitlement_overrides'\'','\''feature_flags'\''];const o=[];for(const n of t){const r=await sql.unsafe('\''select count(*)::int c from platform.'\''+n);o.push(r[0].c);}console.log(o.join('\'' '\''));await sql.end({timeout:1});}catch{console.error('\''fail'\'');process.exit(1);}"]}]}' \
      --query 'tasks[0].taskArn' --output text) && print ${#TASK_ARN}

Next: the three **After a db-ops-container one-off** commands.

### Proof 7a

Hold `${TASK_ROLE_ARN}`, `${APP_SECRET_ARN}`, `${IDENTITY_SECRET_ARN}`, `${PLATFORM_SECRET_ARN}`, and `${SECRETS_KEY_ARN}` from read-only describes / Terraform outputs (never recorded). Assistant tries `iam:SimulatePrincipalPolicy` in two calls and records the decisions only:

    aws iam simulate-principal-policy --profile ${AWS_PROFILE} --policy-source-arn ${TASK_ROLE_ARN} --action-names secretsmanager:GetSecretValue --resource-arns ${APP_SECRET_ARN} ${IDENTITY_SECRET_ARN} ${PLATFORM_SECRET_ARN} --query 'EvaluationResults[0].ResourceSpecificResults[].EvalResourceDecision' --output text

Expected: `allowed allowed allowed`.

    aws iam simulate-principal-policy --profile ${AWS_PROFILE} --policy-source-arn ${TASK_ROLE_ARN} --action-names kms:Decrypt --resource-arns ${SECRETS_KEY_ARN} --query 'EvaluationResults[0].EvalDecision' --output text

Expected: `allowed`. If either call is refused, the human pastes a table of action and effect per statement from the attached policy, with each resource shown as redacted; the assistant reads that table against `secretsmanager:GetSecretValue` on the three database secrets and `kms:Decrypt` on the secrets key.

Then the owner runs a one-off of the **service** task definition (task role, not the execution role). The service container already has `IDENTITY_SECRET_ARN` in its environment (`infra/modules/aws-ingress/main.tf`). Confirm the name with `describe-task-definition` if needed; never record the value. The command calls `GetSecretValue` with `VersionStage` `AWSCURRENT` via `@aws-sdk/client-secrets-manager` and prints `pass` only when a non-empty string comes back. On any failure: stdout empty, stderr exactly `fail`, exit 1.

    TASK_ARN=$(aws ecs run-task \
      --profile ${AWS_PROFILE} \
      --cluster ${CLUSTER} \
      --task-definition ${SERVICE_TASK_DEFINITION} \
      --launch-type FARGATE \
      --network-configuration "awsvpcConfiguration={subnets=[${SUBNET}],securityGroups=[${TASK_SECURITY_GROUP}],assignPublicIp=ENABLED}" \
      --overrides '{"containerOverrides":[{"name":"service","command":["node","--input-type=module","-e","import{GetSecretValueCommand,SecretsManagerClient}from'\''@aws-sdk/client-secrets-manager'\'';try{const id=process.env.IDENTITY_SECRET_ARN;if(!id)throw 0;const r=await new SecretsManagerClient({}).send(new GetSecretValueCommand({SecretId:id,VersionStage:'\''AWSCURRENT'\''}));if(typeof r.SecretString!=='\''string'\''||r.SecretString.length===0)throw 0;console.log('\''pass'\'');}catch{console.error('\''fail'\'');process.exit(1);}"]}]}' \
      --query 'tasks[0].taskArn' --output text) && print ${#TASK_ARN}

Next: the three **After a service-container one-off** commands.

**Stop if:** non-zero exit or denied simulate with no matching redacted policy table.

### Proof 7b

Order: after proofs 5 and 6b and 6f and **Row counts (counts only)**. The rotation must never display a secret. The identity secret's string is a bare password (not JSON): Terraform writes `secret_string_wo` from `ephemeral.random_password` with `length = 32` and `special = false` (`infra/modules/aws-db-secrets/main.tf`). **Change a database role** applies a later password by running the ops bootstrap task after the secret changes; it does not open a master session.

**Warnings (read before acting):** send no request to the service between the forced deployment and the post-rotation request — an open pooled connection survives the password change and the re-read is not demonstrated. After the bootstrap, confirm the service task is the one that was running before the secret change; if it was replaced, start again from the forced deployment (a replacement task starts with the new password). Read-only command that shows the running service task's start time without printing an id (hold the task ARN in `${TASK_ARN}` from a list-tasks query, never record it):

    aws ecs describe-tasks --profile ${AWS_PROFILE} --cluster ${CLUSTER} --tasks ${TASK_ARN} --query 'tasks[0].startedAt' --output text

1. Owner forces a new deployment of the service and waits until it is stable, so the pool is empty and start-time environment holds the current password:

   aws ecs update-service --profile ${AWS_PROFILE} --cluster ${CLUSTER} --service ${SERVICE} --force-new-deployment --query 'service.serviceName' --output text

   aws ecs wait services-stable --profile ${AWS_PROFILE} --cluster ${CLUSTER} --services ${SERVICE}

2. Owner generates a new 32-character letters-and-digits password and puts it on the identity secret in one pipeline, with nothing echoed and nothing left in a shell variable. Hold `${IDENTITY_SECRET_ID}` from a read-only describe (never recorded). Nothing is displayed because the value is written only to the command's stdin and is never assigned or printed:

   LC_ALL=C tr -dc 'A-Za-z0-9' </dev/urandom | head -c 32 | aws secretsmanager put-secret-value --profile ${AWS_PROFILE} --secret-id ${IDENTITY_SECRET_ID} --secret-string file:///dev/stdin

3. Owner re-runs proof 2d (`node /app/db-bootstrap.js`). That one-off reads the secrets at task start and runs `ALTER ROLE` so the database role passwords match the secrets (`setLoginPasswords` in the bootstrap path). **If this step fails:** the secret holds a value the role does not; the running service still works on its old start-time password. Re-run 2d, or re-park. Do not print the secret. Do not leave the mismatch for a later day without re-parking.

4. Assistant repeats one proof 5 `POST /v1/auth/email-otp/start`. Expected: 503, not 500. CloudTrail (read-only, may lag about 15 minutes). Hold `${ROTATION_WINDOW_START}` and `${ROTATION_WINDOW_END}` for this request window. Count `GetSecretValue` by the task role (expected 2):

   aws cloudtrail lookup-events --profile ${AWS_PROFILE} --lookup-attributes AttributeKey=EventName,AttributeValue=GetSecretValue --start-time ${ROTATION_WINDOW_START} --end-time ${ROTATION_WINDOW_END} --output json | jq --arg role "${TASK_ROLE_ARN}" '[.Events[] | (.CloudTrailEvent | fromjson) as $e | select(($e.userIdentity.arn // $e.userIdentity.sessionContext.sessionIssuer.arn // "") | tostring | contains($role | split("/") | last))] | length'

**Stop if:** OTP is not 503.

### Proof 8–9

**Proof 8 (assistant).** Admin origin `GET /`: expect 200 and one `h1` named Dashboard. For `content-security-policy`, record "both origins present" in `connect-src` and "no other origin"; do not paste the header. Confirm other directives still match `local.content_security_policy` in `infra/modules/aws-admin-static/main.tf` without pasting values. Fetch the page's script asset and record "both origins present" and "no other origin" in the bundle. Browser pass (signed out): open `/`, follow Users & Roles, Module Toggles, Sign in; enter the synthetic address; press Send code. Direct loads of `/sign-in`, `/settings/users` and `/settings/modules` return 403 from CloudFront (no `custom_error_response`); start at `/`. Expected while signed out: each Settings page shows the heading and `Sign in required`. After Send code: page shows `Sign-in failed`; record that one preflight returned 204 and one `POST` returned 503 (status only). Record CloudFront 403 on deep links as a finding only; do not fix here.

**Proof 9 (assistant).** CloudWatch Logs filter patterns are not regular expressions. Download each log group's messages for the whole window to a scratch file outside the repository, then count with `grep -cE`. Hold `${LOG_START_MS}` and `${LOG_END_MS}` as Unix epoch milliseconds for `--start-time` / `--end-time`. Hold scratch paths such as `${SCRATCH_SERVICE_LOGS}` and `${SCRATCH_API_ACCESS_LOGS}` under a directory outside this repository (never under the worktree). Delete both scratch files afterwards; never commit them.

Download the service log group (stream prefixes `service` and `db-ops`):

    aws logs filter-log-events --profile ${AWS_PROFILE} --log-group-name ${LOG_GROUP} --start-time ${LOG_START_MS} --end-time ${LOG_END_MS} --query 'events[].message' --output text | tr '\t' '\n' > ${SCRATCH_SERVICE_LOGS}

Download the tenant API access log group:

    aws logs filter-log-events --profile ${AWS_PROFILE} --log-group-name ${API_ACCESS_LOG_GROUP} --start-time ${LOG_START_MS} --end-time ${LOG_END_MS} --query 'events[].message' --output text | tr '\t' '\n' > ${SCRATCH_API_ACCESS_LOGS}

Run each search below on both scratch files (pass = count `0`, unless every hit is only inside `errorClass`, `errorCode`, `requestId`, or `gatewayRequestId` on a `request` or `kms` line — those hits are read by eye; record the field name, never the line). Hold `${SYNTHETIC_LOCAL}` as the synthetic address's local part for the run (never recorded in evidence). Hold `${COMMUNITY_SLUG}` as `proof-run-no-community`.

`proof` followed by hex (pass count 0, else eye-check exception fields):

    grep -cE 'proof[0-9a-fA-F]+' ${SCRATCH_SERVICE_LOGS} ${SCRATCH_API_ACCESS_LOGS}

The `@` character:

    grep -cE '@' ${SCRATCH_SERVICE_LOGS} ${SCRATCH_API_ACCESS_LOGS}

The word `Bearer`:

    grep -cE '\bBearer\b' ${SCRATCH_SERVICE_LOGS} ${SCRATCH_API_ACCESS_LOGS}

Any run of eight digits (pass count 0 outside `requestId` / `gatewayRequestId`; a hit inside those two fields is read by eye):

    grep -cE '[0-9]{8}' ${SCRATCH_SERVICE_LOGS} ${SCRATCH_API_ACCESS_LOGS}

The synthetic address's local part:

    grep -cE "${SYNTHETIC_LOCAL}" ${SCRATCH_SERVICE_LOGS} ${SCRATCH_API_ACCESS_LOGS}

The community slug placeholder:

    grep -cE "${COMMUNITY_SLUG}" ${SCRATCH_SERVICE_LOGS} ${SCRATCH_API_ACCESS_LOGS}

The string `identity.`:

    grep -cE 'identity\.' ${SCRATCH_SERVICE_LOGS} ${SCRATCH_API_ACCESS_LOGS}

The string `password`:

    grep -cE 'password' ${SCRATCH_SERVICE_LOGS} ${SCRATCH_API_ACCESS_LOGS}

The string `secret`:

    grep -cE 'secret' ${SCRATCH_SERVICE_LOGS} ${SCRATCH_API_ACCESS_LOGS}

Request log fields (`packages/kernel` via `apps/api/src/gate.ts`): message `request`, plus `method`, `path` (route pattern), `status`, `duration`, `requestId`, optional `gatewayRequestId`, and on a thrown 500 also `errorClass` and optional `errorCode`. KMS log fields (`apps/api/src/kms/aws-kms-adapter.ts`): message `kms`, plus `operation`, `outcome`, optional `key_kind`, and `errorClass` when outcome is `failed`. Never paste `hostname` from gate not-found lines. If any proof produced a 500, record `status`, `path`, `errorClass` and `errorCode` at once; if none did, say so.

### Proof 10

Pointer: follow **Re-park** / the re-park apply for this chunk. Expected plan: eighteen destroys (ten from apply 2, eight under `module.rds[0]`), nothing created, updated or replaced. Apply. Following plan shows no changes, detailed exit code 0. Live read-only: RDS instances 0; ECS services in `ch-staging` 0; KMS interface endpoints 0. The topic, subscription, hostname alarm and budget remain. Clear `service_image` from the gitignored file before the apply.

### Evidence rules

The repository never commits an account id, ARN, hostname, registry host, secret name, key id, task id, IP address or email address. Record only:

- **Terraform plans:** add/change/destroy counts and Terraform resource addresses with their action only. Never plan JSON, attribute lines, or anything containing an ARN, an endpoint or an id.
- **One-off tasks:** exit code and the command's own stdout or stderr only when this section fixes their form. Read the stopped reason; do not paste it when it can name a registry or a secret.
- **CloudTrail:** event name, count, and encryption-context key names only. Never the event JSON.
- **IAM policy fallback (proof 7a):** action and effect per statement, resource shown as redacted.
- **Admin CSP and published bundle:** "both origins present" and "no other origin"; never the header value or a URL.
- **The image:** digest only; never the registry host.
- **Service log lines:** field names and the values of `status`, `path` (route pattern), `errorClass`, `errorCode`, `operation`, `outcome` and `key_kind` only. Never paste `hostname` from gate not-found lines.
- **Browser pass:** status and what is rendered; no screenshot of a request body and no URL with a hostname.
- **Synthetic email address:** never written into the runbook, the pull request or a commit.

Use "the api hostname", "the auth hostname" and "the admin origin" in every evidence note.

### Evidence (2026-10-13)

- Deploy commit (image): `cd19f0b`. Image digest `sha256:4c4515f95a20ac24950df43b297257be2ece3ede1b79b6a10203ddefde07e50c`.
- Pre-checks: `publish` success, `admin-publish` success, scan `COMPLETE` with no findings (CRITICAL 0), ten journal tags `0000_schemas` to `0009_flippant_bedlam`; repository variables: both origins present, no placeholder.
- A read-only plan of the unpark commit taken before the day showed 8 to add, 0 to change, 0 to destroy.
- **Apply 1** at commit `c88d6f3`, no `service_image`. Saved plan outside the repository, then apply that file. Plan: 8 to add, 0 to change, 0 to destroy:
  - create `module.rds[0].aws_cloudwatch_metric_alarm.cpu_credit_balance`
  - create `module.rds[0].aws_cloudwatch_metric_alarm.database_connections`
  - create `module.rds[0].aws_cloudwatch_metric_alarm.free_storage_space`
  - create `module.rds[0].aws_cloudwatch_metric_alarm.freeable_memory`
  - create `module.rds[0].aws_db_instance.this`
  - create `module.rds[0].aws_db_parameter_group.this`
  - create `module.rds[0].aws_db_subnet_group.this`
  - create `module.rds[0].terraform_data.prod_protection`
  - No change to `module.admin_static[0].aws_cloudfront_response_headers_policy.admin` or `module.ingress.aws_apigatewayv2_api.tenant`. Apply complete: 8 added, 0 changed, 0 destroyed. Instance `available`, storage encrypted, not publicly accessible, four RDS alarms present.
- **Cost anchor:** apply 1 completed at about 03:44Z. Target 2026-10-14T03:44Z; hard stop 2026-10-15T03:44Z.
- **Apply 2** at commit `c88d6f3`, `service_image` set to the digest above in the gitignored file only. Plan: 10 to add, 0 to change, 0 to destroy:
  - create `aws_ecs_task_definition.db_ops[0]`
  - create `aws_iam_role.db_ops_execution[0]`
  - create `aws_iam_role.db_ops_task[0]`
  - create `aws_iam_role_policy.db_ops_execution[0]`
  - create `module.ingress.aws_ecs_cluster.this[0]`
  - create `module.ingress.aws_ecs_cluster_capacity_providers.this[0]`
  - create `module.ingress.aws_ecs_service.this[0]`
  - create `module.ingress.aws_ecs_task_definition.this[0]`
  - create `module.ingress.aws_iam_role_policy.pull[0]`
  - create `module.ingress.aws_vpc_security_group_ingress_rule.task_api[0]`
  - Apply complete at about 03:50Z: 10 added, 0 changed, 0 destroyed.
- **Retrospective record, CSP and CORS:** the owner applied both changes on 2026-10-12 at about 09:01 UTC from commit `836a3f9`; plan 0 to add, 2 to change, 0 to destroy; CloudTrail shows one update to the tenant gateway API and one update to the CloudFront response-headers policy in the same second, made through Terraform with no error; the apply worktree was moved to `836a3f9` two minutes earlier and stayed there until this run; no later commit on that branch touched `infra/`; apply 1 of this run planned no change to either resource.
- **Proof 1:** pass. Desired 1, running 1, pending 0; task `RUNNING`, health `HEALTHY`; stopped-task list for the service was empty at proof-1 time; running digest equals pre-check; five `GET /health` on the api hostname returned 200; VPC link `AVAILABLE`. Cloud Map instance health was not read during the run, because the operator steps did not include it; five 200 answers through the gateway, which routes through Cloud Map, are the only indication.
- **Proof 2a:** pass. Exit 0, stdout and stderr empty. Service stayed at 1.
- **Proof 2b:** pass. Exit 0, stdout `1000 1000`.
- **Proof 2c:** pass. Exit 0, stdout and stderr empty (write under `/app` refused).
- **Proof 2d:** pass. Exit 0, stdout `79`.
- **Proof 2e:** pass. Exit 0, stdout `pass`.
- **Proof 3 (first run):** pass. Exit 0. Applied tags `0000_schemas` through `0009_flippant_bedlam`; `done applied=10 total=10`.
- **Proof 3 (second run):** pass. Exit 0. Stdout `done applied=0 total=10` only.
- **Proof 4:** pass. Preflight to `/v1/access/grants/list` with the admin origin: api hostname 204, auth hostname 204; allow-origin reflects the admin origin; methods include GET, POST, OPTIONS; headers include authorization and content-type; no allow-credentials. Other origin: 204 on both, no allow-origin. Ops hostname `/health`: 404, no allow-origin. Service log shows `OPTIONS` with path `unmatched` and status 204. Webhooks hostname (recorded, not asserted): 404 with allow-origin reflecting the admin origin.
- **Proof 5:** pass. Two valid sign-in-code requests: 503 and 503, empty bodies. Malformed address: 400, empty body. Service log: `kms` `generate_data_key` `ok` `identity`, then `kms` `decrypt` `ok` `identity`, then `request` `POST /v1/auth/email-otp/start` 503 with no `errorClass`; after the second request one more `kms` `decrypt` `ok` `identity`, no second `generate_data_key`. CloudTrail by the task role: `GenerateDataKey` 1, `Decrypt` 2; encryption-context keys `key_kind`, `key_version`, `region`. No 500 and no 204.
- **Proof 6:** pass. 6a 401; 6b 401; 6c 404; 6d 400; 6e 401; 6f without token 401, with random token 401; auth hostname entitlement list and toggle 404 and 404. All bodies empty. Each random-token request produced one `kms` `decrypt` `ok` line.
- **Row counts:** pass. Identity stdout `1 0 0 0 0 0`. Platform stdout `0 0 0 0 0 0 0 0 0 0 0 0`.
- **Proof 7a:** pass. IAM simulate: `secretsmanager:GetSecretValue` on the three database secrets `allowed allowed allowed`; `kms:Decrypt` on the secrets key `allowed`. One-off stdout `pass`. CloudTrail: one `GetSecretValue` by the task role, stage `AWSCURRENT`.
- **Proof 7b:** pass on the third attempt. Attempts 1–2 failed to demonstrate the re-read (Spot interruption replaced the task; then a pre-change check left an open pooled connection). Attempt 3: forced deployment, no request before rotation, bootstrap exit 0 stdout `79`, service task unchanged; post-rotation sign-in-code 503 empty body; CloudTrail two `GetSecretValue` by the task role (`AWSCURRENT` and `AWSPREVIOUS`), no error.
- **Proof 8a:** pass. Admin origin `GET /`: 200. Content-security-policy present with expected directives; `connect-src` holds self and both origins and no other origin. Referrer-policy, x-content-type-options and strict-transport-security present.
- **Proof 8b:** pass. Script bundle holds both origins, exactly two origins under the staging zone, no placeholder.
- **Proof 8c:** pass (owner browser). Home shows Dashboard with Settings links; Users & Roles and Module Toggles show heading, `Sign in required` and Sign in link; after Send code: `Sign-in failed`. Service log: `OPTIONS` 204 then `POST /v1/auth/email-otp/start` 503, twice. Direct loads of `/sign-in`, `/settings/users` and `/settings/modules`: 403 each.
- **Proof 9:** pass. Service log 177 lines, tenant API access log 33 lines. Count 0 in both for: `proof` followed by hex, `@`, `Bearer`, both synthetic local parts, the test domain, the community slug placeholder, `identity.`, `password`, `secret`. Eight digits: 11 lines in the service log, every one inside `requestId` only; 0 in the access log. Request statuses: 200 ×118, 204 ×6, 400 ×2, 401 ×5, 404 ×7, 503 ×7. `kms` lines: `decrypt` `ok` ×9, `generate_data_key` `ok` ×1. No `errorClass`. No `hostname` field. Access log: no integration error.
- No request returned 500 at any point in the run.
- **Proof 10 (re-park)** at commit `c2bfd97`, 2026-10-13 UTC. No `service_image` in the gitignored file (line removed; count-only grep showed 0). Saved plan outside the repository, then apply that file. Plan: 0 to add, 0 to change, 18 to destroy:
  - delete `aws_ecs_task_definition.db_ops[0]`
  - delete `aws_iam_role.db_ops_execution[0]`
  - delete `aws_iam_role.db_ops_task[0]`
  - delete `aws_iam_role_policy.db_ops_execution[0]`
  - delete `module.ingress.aws_ecs_cluster.this[0]`
  - delete `module.ingress.aws_ecs_cluster_capacity_providers.this[0]`
  - delete `module.ingress.aws_ecs_service.this[0]`
  - delete `module.ingress.aws_ecs_task_definition.this[0]`
  - delete `module.ingress.aws_iam_role_policy.pull[0]`
  - delete `module.ingress.aws_vpc_security_group_ingress_rule.task_api[0]`
  - delete `module.rds[0].aws_cloudwatch_metric_alarm.cpu_credit_balance`
  - delete `module.rds[0].aws_cloudwatch_metric_alarm.database_connections`
  - delete `module.rds[0].aws_cloudwatch_metric_alarm.free_storage_space`
  - delete `module.rds[0].aws_cloudwatch_metric_alarm.freeable_memory`
  - delete `module.rds[0].aws_db_instance.this`
  - delete `module.rds[0].aws_db_parameter_group.this`
  - delete `module.rds[0].aws_db_subnet_group.this`
  - delete `module.rds[0].terraform_data.prod_protection`
  - Apply started at about 04:56Z and completed at about 05:00Z: 0 added, 0 changed, 18 destroyed. The service took 1m43s to destroy and the database instance 1m53s. A plan straight afterwards showed no changes. Read-only checks at 05:01Z: database instances 0, snapshots 0, automated backups 0; ECS clusters 0; RDS alarms 0, the one other staging alarm still present; interface endpoints 0, NAT gateways 0, public IPv4 addresses in use 0, load balancers 0; ops roles 0; secrets 3 (the three role secrets; the RDS-managed master secret is gone); budget 1; alert topic 1. The api hostname `/health` answers 500, as it does whenever staging is parked. The three saved plan files were deleted by the owner.
- **Apply history for this chunk:** apply 1 at `c88d6f3`, completed about 03:44Z; apply 2 at `c88d6f3` with the image in the gitignored file, completed about 03:50Z; re-park at `c2bfd97`, completed about 05:00Z.
- **Window:** about 1 hour 15 minutes from the cost anchor (03:44Z) to the start of the re-park apply, against a 24-hour target and a 48-hour hard stop. At the spec's rate of USD 0.0468 an hour that is about USD 0.06, with the one-off tasks and per-use lines outside the total as the spec says.
- The identity secret was changed three times during proof 7b and now holds the last value; the database it matched is destroyed. The next unpark's `db-bootstrap` sets the role passwords from the secrets, so nothing needs correcting.

### Findings from the 2026-10-13 run

1. Fargate Spot interrupted the service task twice in eight minutes (stop code `SpotInterruption`, container exit 0). With one task on `FARGATE_SPOT`, staging goes down on every interruption until ECS starts a replacement.
2. The webhooks hostname answers a preflight with the admin origin allowed (status 404, allow-origin reflecting the admin origin), because the gateway's CORS configuration is shared by the api, auth and webhooks hostnames.
3. Reloading a deep link returns 403 from CloudFront (`/sign-in`, `/settings/users`, `/settings/modules`). The browser pass must start at `/`.
4. The admin shell has no layout or styling to speak of. Functional, but too poor to use as is.
5. Unsolicited requests from the internet reached the service at unknown paths during the window (`GET`, path `unmatched`, 404). Expected for a public gateway.
6. The pooled checkout still logs nothing when it re-reads a secret; CloudTrail was the only evidence of the re-read.
7. The rotation steps need two warnings: send no request to the service between the forced deployment and the post-rotation request (an open pooled connection survives the password change); and after the bootstrap confirm the service task is the same one that was running before the secret change (a replacement starts with the new password).
8. The one-off start commands print nothing, so a failed start is silent. Append `&& print ${#TASK_ARN}` so a task id length prints without showing the id.
9. Applying a saved plan (plan to a file outside the repository, list addresses and actions with `terraform show -json` and `jq`, then apply that file with output filtered to progress lines) kept every identifier off the terminal. Plain plan and apply would have printed them.
10. The browser pass (proof 8c) was run by the owner, not the assistant as the spec's decision 12 says, to keep the admin hostname out of the assistant's transcript; the assistant corroborated it from the service log (preflight 204, request 503).
11. Proof 7b passed on a third attempt, after the spec's stop rule of two failed attempts; the owner chose to try once more once both failures were understood to come from the procedure and not the product.
12. The browser pass did not record two things the spec lists: whether the console showed a content-security-policy violation, and whether the typed address was held anywhere other than the input.

## First running task

Both applies used `feat/2026-10-06-first-running-task` at `ba881554b5ca7d72d3faabbf9994f464df490f38`, profile ch-admin. `service_image` stayed in the gitignored file. The ops task ran `db-bootstrap.js`. A person did not open a master session.

### Image

run1, built from main `d4b22132d69ae02413d257b3bf3df1b6fa162a6f`, failed the scan gate and was never deployed. Findings: 5 CRITICAL, all Debian perl 5.36.0-7+deb12u3 from the pinned node:24-slim base, plus 15 HIGH, 6 MEDIUM, 3 LOW. PR #30 pinned `node:24-slim@sha256:d6aa754f16b3197301076f047b5def2f02ea1dbbc2ca920407d46d7ec7f87b20` and added a runtime `apt-get upgrade` (perl 5.36.0-7+deb12u4). Merged as main `3c77dd5e328779216b1bb1e3c4c2ea6724ce9bc4`.

run2, built from that main SHA, linux/arm64, `--provenance=false --sbom=false` (a single image manifest). `RUN_IMAGE_TESTS=1`: 2 passed. Digest `sha256:0d06f8418729f57423375e7650c77b7929e8aec59bbd89e1b179c1ee4757bd8c`. Scan COMPLETE: 0 CRITICAL, 8 HIGH, 2 MEDIUM, 3 LOW.

### Database apply

No image. 8 added, 0 changed, 0 destroyed (`module.rds[0]` only). Database available, PostgreSQL 17.9, storage encrypted true, publicly accessible false.

### Image apply

Same SHA, digest above, gitignored file only. 10 added, 0 changed, 0 destroyed: cluster, capacity providers, service task definition, service, ECR pull policy, task API ingress rule, ops task definition, ops execution role, ops task role, ops execution policy. Service stable, desired 1, running 1.

### Ops task

VPC link `ch-staging-link` was AVAILABLE. Family `ch-staging-db-ops`, command `["node", "/app/db-bootstrap.js"]`, task security group, staging public subnet, public address, command override only. Exit 0. The essential container exited. Stdout was exactly `79`.

### Proofs

1. `GET https://au.api.communityhub-staging.net/health` returned 200. Cloud Map has one HEALTHY instance.
2. Live rules, exact. `ch-staging-task`: egress 443 to 0.0.0.0/0, egress 5432 to `ch-staging-rds`, ingress 8080 from `ch-staging-vpc-link` (the only new rule). `ch-staging-rds`: ingress 5432 from `ch-staging-task` only. `ch-staging-vpc-link`: egress 8080 to `ch-staging-task` only. No other rule.
3. `/tmp` write one-off, exit 0. The service stayed 1/1. ECS Exec stayed off.
4. Probe one-off, stdout `pass`, stderr empty, exit 0. The task's own log stream carries both stdout and stderr and held exactly one line, `pass`. Database and KMS round trip, endpoint off.
5. `SHOW max_connections` is 79, the ops stdout above.
6. Forced rolling deploy of the same task definition. 113 requests to `/health` from before `update-service` until `services-stable`: 113 times 200, 0 times 5xx.
7. 60 requests over 60 seconds: 60 times 200, 0 times 5xx. `keepAliveTimeout` 65000 and `requestTimeout` 30000 were left unchanged.
8. A one-off with the task security group and the VPC link security group fetched the service task on port 8080 without `x-community-hub-hostname`. It printed 404 and exited 0. Service log: `{"method":"GET","path":"/health","status":404,"reason":"missing_hostname_header"}`. Alarm `ch-staging-missing-hostname-header` went from OK to ALARM.

### Operator notes

- `staging.local.tfvars` is gitignored and is removed with the apply worktree. It was rebuilt from AWS (account from sts, zone from Route 53, alert email from the confirmed SNS subscription), never typed or printed.
- Build the image with `--provenance=false --sbom=false` so the tag is a single scannable manifest. An attestation index is not scanned by ECR.
- `describe-images` may show no scan status right after push while the scan-on-push result exists. Read `describe-image-scan-findings`.
- In zsh write `${VAR}:text`, not `$VAR:text`. zsh treats `:t` and `:r` as modifiers.
- One transient DNS failure and one expired SSO session interrupted plans. Both were retried with no change.

## KMS endpoint proof

Same SHA `ba881554b5ca7d72d3faabbf9994f464df490f38`, applied with `-var enable_kms_endpoint=true`. That apply created the KMS interface endpoint and its security group, and updated the envelope key policy in place. While the endpoint exists, the module adds an `aws:SourceVpce` condition to the task-role `GenerateDataKey` and `Decrypt` statements. The probe printed `pass`, stderr empty, and exited 0. The task's own log stream carries both stdout and stderr and held exactly one line, `pass`. CloudTrail `GenerateDataKey` at 2026-10-07T01:38:00Z had `vpcEndpointId` present. Earlier events, from before the endpoint, had it absent. The id is not recorded.

The following apply used `-var enable_kms_endpoint=false`. The endpoint and its security group were destroyed, and the key-policy condition was removed. A plan with the committed values then showed no changes, detailed exit code 0. KMS endpoints remaining: 0. The committed tfvars never set `enable_kms_endpoint`.

## Re-park

Proof 10. SHA `e441c8bfbfded2d6308a42c3aef4ce4ee7fc1406`. `service_image` was removed from the gitignored file before the apply. It was not committed.

The plan listed exactly 18 resources, all destroyed, nothing created, updated, or replaced. Ten came from the image apply: the ECS cluster, capacity providers, the service, the service task definition, the ECR pull policy, the task API ingress rule, the ops task definition, the ops execution role, the ops task role, and the ops execution policy. Eight were under `module.rds[0]`: the instance, the parameter group, the subnet group, four alarms, and the prod-protection guard. The apply completed.

The following plan, with the committed values, showed no changes, detailed exit code 0. That plan refreshes against AWS. The re-park plan destroyed only the 18 resources listed above, so the email subscription and the `ch-staging-missing-hostname-header` alarm were not among them, and the empty following plan confirms both still exist. They were not queried individually. Live checks: RDS instances 0; ECS services in `ch-staging` 0; the `ch-staging-alarms` topic still exists; budget `ch-staging-cost` still exists; KMS endpoints 0. The lasting cost is the parked month, about USD 6.30.

## Image publish role

SHA `c9a7106fe54f4b2119359e79b0097074d0ed5d13`. Profile ch-admin. The apply added 4 resources, changed 0, and destroyed 0: `aws_iam_openid_connect_provider.github`, `aws_iam_role.image_publish`, `aws_iam_role_policy.image_publish`, and `terraform_data.github_ids`. The spec and the plan counted three and did not count the guard. `terraform_data.github_ids` is state-only and makes no AWS call. The following plan showed no changes. Both GitHub Actions secrets are set. Their values are not recorded here. The reviewer read the applied trust policy, the role policy, and the provider back from AWS and they match the spec.

This chunk does not set `service_image`. A later `service_image` is the digest from the publish job summary, not a laptop push.

A rollback that removes the guard destroys four: the provider, the role, the policy, and `terraform_data.github_ids`. If that plan shows anything else, answer no and stop.

## Melbourne key replica

SHA `341cdc056f7684a08f6ef9b6750145808e11c2cd`. Profile ch-admin. The first apply succeeded with no retry: 2 added, 1 changed, 0 destroyed.

- `module.envelope.aws_kms_replica_key.envelope` was added.
- `module.envelope.aws_kms_alias.envelope_replica` was added.
- `module.envelope.aws_kms_key.envelope` changed in place, the policy only. The key was not replaced.

`module.envelope.terraform_data.envelope_key_policy` was not in the change set. The following plan showed no changes.

The reviewer ran a read-only plan against staging before the apply. It showed the same three addresses. After the apply the reviewer read both keys back from AWS. The replica's Region is `ap-southeast-4` and it is a replica of the envelope key. Its policy is the Admin statement only. The primary has six statements. `ReplicateToMelbourne` allows `kms:ReplicateKey` only into `ap-southeast-4`.

A rollback that removes the two replica resources destroys only those two. The primary stays. The sixth statement stays until a separate policy change.

The production apply runbook, which this chunk does not write, enables `ap-southeast-4` in the production account before the first production apply.

## Admin shell

SHA `8a68085746eb345753fcbcd66b986135ac560fef`. Profile ch-admin. The apply added 14, changed 0, and destroyed 0. IPv6 is off. There is no AAAA record and no `terraform_data`.

- `module.admin_static[0].aws_s3_bucket.admin`
- `module.admin_static[0].aws_s3_bucket_public_access_block.admin`
- `module.admin_static[0].aws_s3_bucket_server_side_encryption_configuration.admin`
- `module.admin_static[0].aws_s3_bucket_ownership_controls.admin`
- `module.admin_static[0].aws_s3_bucket_policy.admin`
- `module.admin_static[0].aws_cloudfront_origin_access_control.admin`
- `module.admin_static[0].aws_cloudfront_response_headers_policy.admin`
- `module.admin_static[0].aws_cloudfront_distribution.admin`
- `module.admin_static[0].aws_acm_certificate.admin`
- `module.admin_static[0].aws_route53_record.validation["admin.<zone>"]`
- `module.admin_static[0].aws_acm_certificate_validation.admin`
- `module.admin_static[0].aws_route53_record.admin`
- `aws_iam_role.admin_publish[0]`
- `aws_iam_role_policy.admin_publish[0]`

The validation key is `admin.` concatenated with the zone name. A read-only plan after the apply showed no changes. Abdus built that SHA and synced it with profile ch-admin, assets first, then `index.html`. The three GitHub Actions secrets are set. Their values are not recorded here.

The reviewer loaded `https://admin.<zone>/` before merge. The four checks passed:

1. One `h1`, Dashboard.
2. The nav named Admin has one link, Dashboard to `/`. None of the other 15 labels is in the page.
3. The five response headers match the spec's exact values.
4. The console has no message and no policy violation.

Also confirmed: only same-origin requests; `index.html` is `no-cache` and the assets are immutable; the script is served gzip-compressed; `/enquires` returns 403 and is not rewritten to `index.html`; the bucket's direct URL returns 403; HTTP redirects to HTTPS. The reviewer read the bucket, the distribution, the certificate, the headers policy, and the publish role back from AWS and simulated the role's policy. It allows listing the bucket, putting and deleting objects, and invalidating this distribution, and nothing else that was tried.

### Admin deep links

Spec `docs/specs/2026-12-07-admin-deep-links.md`. Staging stays parked: the admin module does not depend on `enable_database` or `desired_count`. The project owner runs the apply, or the owner's assistant runs it in the owner's terminal with each command approved. The applied SHA is on origin first.

1. Plan. Expect 1 to add (`module.admin_static[0].aws_cloudfront_function.admin_spa`), 1 to change in place (`module.admin_static[0].aws_cloudfront_distribution.admin`, its default behaviour gains one `viewer-request` function association) and 0 to destroy. Stop on anything else.
2. Apply the saved plan. CloudFront takes a few minutes to deploy the change.
3. Hold the admin hostname in a shell variable, `ADMIN`, and never echo it. Then run `curl -s -o /dev/null -w '%{http_code}\n' "https://${ADMIN}/contacts"` (expect 200) and `curl -s -o /dev/null -w '%{http_code}\n' "https://${ADMIN}/assets/missing.js"` (expect 403).
4. In a browser with the viewport emulated at 1280 and at 375 wide, load `/contacts` and `/sign-in` signed in, and `/sign-in` after signing out. Each shows the app, and the console has no policy violation.

Results, 2026-12-08: applied at SHA `70fc9383` by the owner's assistant in the owner's terminal (owner instruction 2026-12-08), profile ch-admin, completed 07:58Z. The plan was `1 to add, 1 to change, 0 to destroy`, and the only distribution attribute changed was `default_cache_behavior.function_association`. The plan file was deleted, and the follow-up plan showed no changes (exit 0). Staging stayed parked.

- Status checks: `/contacts`, `/contacts/`, `/sign-in`, `/settings/users` and `/groups/abc?billing=success` answered 200 `text/html`. `/assets/missing.js` and `/favicon.svg` answered 403 `application/xml`. `/` answered 200. Deep paths carry the CSP, HSTS and `nosniff` headers.
- Browser, headless Chromium at 1280 and 375 wide: `/contacts` showed the shell with its "Sign in required" state, and `/sign-in` showed the sign-in screen. There were no console errors and no policy violations.
- Signed-in loads need the API, which is parked. The harness's direct `/contacts` step in `people-contacts` covers them at the next milestone proof.

## Stripe billing

This section is the operator path for Stripe billing infrastructure and administration (`docs/specs/2026-10-17-stripe-billing.md`). The human owner runs every apply, secret write, and ECS run-task. The owner's assistant is read-only.

### Apply 0

Apply 0 runs while staging is parked (`enable_database = false`, `desired_count = 0`, `service_image = null`). The plan creates the billing secret in AWS Secrets Manager, adds the `-billing-??????` secret ARN pattern to the database secrets KMS key policy, and adds `ReadBillingSecret` to the ECS service task-role policy. Staging is parked and `service_image` is null, so no ECS task definition is created or changed (deviation 3).

Run before-each-apply checks against the SHA named for that apply on origin.

Initialize Terraform with the staging backend:

    terraform init -backend-config=backend/staging.hcl -lockfile=readonly

Plan to the saved file outside the repository:

    terraform plan -no-color -var-file=env/staging.tfvars -var-file=env/staging.local.tfvars -out=${PLAN_FILE} -input=false | grep --line-buffered '^Plan:'

Expected plan summary: exactly 1 to add, 2 to change, 0 to destroy. List addresses and actions from the plan file:

    terraform show -json ${PLAN_FILE} | jq -r '.resource_changes[] | select(.change.actions != ["no-op"]) | "\(.change.actions | join(" ")) \(.address)"'

Expected addresses:

- `module.db_secrets.aws_kms_key.secrets` (update in place)
- `module.db_secrets.aws_secretsmanager_secret.billing` (create)
- `module.envelope.aws_iam_role_policy.task_secrets` (update in place)

Apply that file:

    terraform apply -input=false ${PLAN_FILE} | grep --line-buffered -E ': (Creating|Still creating|Creation complete|Modifying|Still modifying|Modification complete|Destroying|Still destroying|Destruction complete)|Apply complete' | sed -l -E 's/ \[id=[^]]+\]//'

Delete the plan file:

    rm -f ${PLAN_FILE}

### Put the test-mode values

The owner puts the test-mode values on the billing secret by hand, using `put-secret-value` with `file:///dev/stdin`. The value is a JSON object with `secret_key` and `webhook_secret`. The secret key is a Stripe restricted key built to `### Restricted key permissions`. The webhook signing secret uses the placeholder `whsec_placeholder_until_stripe_billing_proof` until the webhook endpoint is created in `stripe-billing-proof`.

The secret value is never written to a file or the shell history. Hold `${BILLING_SECRET_ID}` from a read-only describe or list (never recorded). Prompt for the Stripe restricted key without echo, pipe the JSON payload into stdin, and unset the shell variable:

    read -rs "STRIPE_KEY?Stripe restricted key: "

    print

    printf '{"secret_key":"%s","webhook_secret":"whsec_placeholder_until_stripe_billing_proof"}' "${STRIPE_KEY}" | aws secretsmanager put-secret-value --profile ${AWS_PROFILE} --region ap-southeast-2 --secret-id ${BILLING_SECRET_ID} --secret-string file:///dev/stdin >/dev/null

    unset STRIPE_KEY

Reviewer verifies read-back as yes-or-no facts without printing values:

- the secret exists and is encrypted with the secrets KMS key;
- the secret has a current version (`AWSCURRENT`);
- `aws iam simulate-principal-policy` shows `secretsmanager:GetSecretValue` on the billing secret is allowed for the task role;
- the execution role policy does not allow `secretsmanager:GetSecretValue` on the billing secret.

### Restricted key permissions

In the Stripe dashboard (Developers -> API keys -> Restricted keys -> Create restricted key), create a test-mode key named for the staging environment. Confirm the exact dashboard resource names at key creation.

Permissions required by `createStripeBilling` methods and endpoints:

- Checkout Sessions: Write (`POST /v1/checkout/sessions`)
- Customer portal: Write (`POST /v1/billing_portal/sessions`)
- Subscriptions: Write (`GET /v1/subscriptions/{id}`, `POST /v1/subscriptions/{id}`)
- Tax Rates: Write (`POST /v1/tax_rates`)
- Invoices: Read (`GET /v1/invoices/{id}`)
- Customers: Read (both keys)
- Prices: Write in both (`GET /v1/prices`; `POST /v1/prices` and `POST /v1/prices/{id}` for the ops console's Tag, Create and Change price, and for `seed-test-catalogue` in staging). Production was Read only before `ops-plan-prices` (ADR 0030 Q3); the project owner widens the key.
- Products: Write in both (`POST /v1/products` for the console's Create a price; `GET /v1/products/search` for `seed-test-catalogue` only)
- Checkout Sessions also need `POST /v1/checkout/sessions/{id}/expire`, `GET /v1/checkout/sessions/{id}` and `GET /v1/checkout/sessions/{id}/line_items` (one open session per organisation, and the setup fee recorded from the webhook)
- Webhook endpoints: None (handled out-of-band; event signatures use local HMAC verification)

Confirm dashboard resource names at key creation.

### billing-admin commands

The billing-admin one-off tool (`/app/billing-admin.js`) runs inside the service container under `${SERVICE_TASK_DEFINITION}` when staging is unparked. The task role reads the billing secret from Secrets Manager at invocation.

Warning: the `--note` argument appears in ECS task override descriptions and CloudTrail event records. The note is a change note only (for example, documenting rate rationale or ticket references), never a person's name, email, or personal data.

Output prints fixed words and state indicators only, never secret keys or amounts. `settings` prints the TaxRate id (`billing-admin.ts:224`); the id is not copied into notes, tickets or the PR. Each one-off is followed by `aws ecs wait tasks-stopped`, `aws ecs describe-tasks`, and `aws logs get-log-events`.

**Settings** (`settings --gst-bps <n> --inclusive <bool> --trial-days <n> --grace-days <n> --note <text>`): creates a Stripe tax rate and inserts a billing settings row.

    TASK_ARN=$(aws ecs run-task \
      --profile ${AWS_PROFILE} \
      --cluster ${CLUSTER} \
      --task-definition ${SERVICE_TASK_DEFINITION} \
      --launch-type FARGATE \
      --network-configuration "awsvpcConfiguration={subnets=[${SUBNET}],securityGroups=[${TASK_SECURITY_GROUP}],assignPublicIp=ENABLED}" \
      --overrides "{\"containerOverrides\":[{\"name\":\"service\",\"command\":[\"node\",\"/app/billing-admin.js\",\"settings\",\"--gst-bps\",\"${GST_BPS}\",\"--inclusive\",\"${INCLUSIVE}\",\"--trial-days\",\"${TRIAL_DAYS}\",\"--grace-days\",\"${GRACE_DAYS}\",\"--note\",\"${NOTE}\"]}]}" \
      --query 'tasks[0].taskArn' --output text) && print ${#TASK_ARN}

**Sync** (`sync <organisation-slug>`): takes an organisation slug and syncs the Stripe subscription quantity to the organisation's community count, suspended communities included.

    TASK_ARN=$(aws ecs run-task \
      --profile ${AWS_PROFILE} \
      --cluster ${CLUSTER} \
      --task-definition ${SERVICE_TASK_DEFINITION} \
      --launch-type FARGATE \
      --network-configuration "awsvpcConfiguration={subnets=[${SUBNET}],securityGroups=[${TASK_SECURITY_GROUP}],assignPublicIp=ENABLED}" \
      --overrides "{\"containerOverrides\":[{\"name\":\"service\",\"command\":[\"node\",\"/app/billing-admin.js\",\"sync\",\"${ORG_SLUG}\"]}]}" \
      --query 'tasks[0].taskArn' --output text) && print ${#TASK_ARN}

**Apply tax rate** (`apply-tax-rate <organisation-slug>`): takes an organisation slug and moves an organisation's Stripe subscription to the current default tax rate.

    TASK_ARN=$(aws ecs run-task \
      --profile ${AWS_PROFILE} \
      --cluster ${CLUSTER} \
      --task-definition ${SERVICE_TASK_DEFINITION} \
      --launch-type FARGATE \
      --network-configuration "awsvpcConfiguration={subnets=[${SUBNET}],securityGroups=[${TASK_SECURITY_GROUP}],assignPublicIp=ENABLED}" \
      --overrides "{\"containerOverrides\":[{\"name\":\"service\",\"command\":[\"node\",\"/app/billing-admin.js\",\"apply-tax-rate\",\"${ORG_SLUG}\"]}]}" \
      --query 'tasks[0].taskArn' --output text) && print ${#TASK_ARN}

**Mode** (`mode <organisation-slug> self_serve|invoiced [--subscription-cancelled-in-stripe]`): takes an organisation slug and transitions billing mode between self-serve and invoiced.

    TASK_ARN=$(aws ecs run-task \
      --profile ${AWS_PROFILE} \
      --cluster ${CLUSTER} \
      --task-definition ${SERVICE_TASK_DEFINITION} \
      --launch-type FARGATE \
      --network-configuration "awsvpcConfiguration={subnets=[${SUBNET}],securityGroups=[${TASK_SECURITY_GROUP}],assignPublicIp=ENABLED}" \
      --overrides "{\"containerOverrides\":[{\"name\":\"service\",\"command\":[\"node\",\"/app/billing-admin.js\",\"mode\",\"${ORG_SLUG}\",\"${TARGET_MODE}\"]}]}" \
      --query 'tasks[0].taskArn' --output text) && print ${#TASK_ARN}

When switching an organisation slug to invoiced with an existing active subscription that has already been cancelled in Stripe:

    TASK_ARN=$(aws ecs run-task \
      --profile ${AWS_PROFILE} \
      --cluster ${CLUSTER} \
      --task-definition ${SERVICE_TASK_DEFINITION} \
      --launch-type FARGATE \
      --network-configuration "awsvpcConfiguration={subnets=[${SUBNET}],securityGroups=[${TASK_SECURITY_GROUP}],assignPublicIp=ENABLED}" \
      --overrides "{\"containerOverrides\":[{\"name\":\"service\",\"command\":[\"node\",\"/app/billing-admin.js\",\"mode\",\"${ORG_SLUG}\",\"invoiced\",\"--subscription-cancelled-in-stripe\"]}]}" \
      --query 'tasks[0].taskArn' --output text) && print ${#TASK_ARN}

**Plan** (`plan <key> --lookup-key <k> --trial-eligible <bool> --entitlements <comma list>`): upserts a plan and binds its Stripe lookup key and trial eligibility.

    TASK_ARN=$(aws ecs run-task \
      --profile ${AWS_PROFILE} \
      --cluster ${CLUSTER} \
      --task-definition ${SERVICE_TASK_DEFINITION} \
      --launch-type FARGATE \
      --network-configuration "awsvpcConfiguration={subnets=[${SUBNET}],securityGroups=[${TASK_SECURITY_GROUP}],assignPublicIp=ENABLED}" \
      --overrides "{\"containerOverrides\":[{\"name\":\"service\",\"command\":[\"node\",\"/app/billing-admin.js\",\"plan\",\"${PLAN_KEY}\",\"--lookup-key\",\"${LOOKUP_KEY}\",\"--trial-eligible\",\"${TRIAL_ELIGIBLE}\",\"--entitlements\",\"${ENTITLEMENTS}\"]}]}" \
      --query 'tasks[0].taskArn' --output text) && print ${#TASK_ARN}

**Seed test catalogue** (`seed-test-catalogue`): idempotent seeding of test-mode products and prices. Refuses if key prefix is not test mode.

    TASK_ARN=$(aws ecs run-task \
      --profile ${AWS_PROFILE} \
      --cluster ${CLUSTER} \
      --task-definition ${SERVICE_TASK_DEFINITION} \
      --launch-type FARGATE \
      --network-configuration "awsvpcConfiguration={subnets=[${SUBNET}],securityGroups=[${TASK_SECURITY_GROUP}],assignPublicIp=ENABLED}" \
      --overrides "{\"containerOverrides\":[{\"name\":\"service\",\"command\":[\"node\",\"/app/billing-admin.js\",\"seed-test-catalogue\"]}]}" \
      --query 'tasks[0].taskArn' --output text) && print ${#TASK_ARN}

### Evidence (2026-10-18)

- Read-only plan before the apply, at `c7671d1`, without the lock: 1 to add, 2 to change, 0 to destroy, at exactly:
  - create `module.db_secrets.aws_secretsmanager_secret.billing`
  - update in place `module.db_secrets.aws_kms_key.secrets` — the key-policy change adds only the `-billing-` secret pattern
  - update in place `module.envelope.aws_iam_role_policy.task_secrets` — keeps its three statements plus the new `ReadBillingSecret` (its resource was unknown in the plan until the secret existed)
  - no task definition (staging parked).
- **Apply 0** at commit `c7671d1`, by the owner, from a saved plan file outside the repository: 1 added, 2 changed, 0 destroyed. Completed 2026-10-18T20:52Z. Saved plan file deleted.
- Test-mode restricted key created in the Stripe dashboard to `### Restricted key permissions`, put on the secret through the silent prompt and stdin. Webhook secret is the placeholder.
- Read-backs (yes/no): secret exists — yes, encrypted with the same secrets key; current version — yes, 1 version; task role can read it — yes (`secretsmanager:GetSecretValue` allowed, `kms:Decrypt` allowed); execution role can read it — no (`implicitDeny`).
- Follow-up plan after the apply: no changes. Staging still parked: 0 database instances, 0 ECS clusters.

### Findings from Apply 0

1. None from the apply itself (the change set matched the plan exactly).
2. The `task_secrets` resource shows as unknown in a plan taken before the secret exists — expected, not a defect.
3. A known test limit: the assert that forbids a secret version reads only `infra/modules/aws-db-secrets/main.tf`, so a version added in another file of that module would not fail it (the plan's own assert; follow-up if wanted).

### Plan prices in the ops console (owner, after `ops-plan-prices` merges)

ADR 0030 moves list prices, the setup fee and GST into the ops console (**Plans and prices**, and **Billing** on each organisation page). Every console action needs `platform_admin`, a ticket reference and the operator's passkey, and is an operator event. Do these steps in order in each environment, before the first sign-up that should pay the setup fee.

1. **Key rights.** Widen the restricted key to **Restricted key permissions** above (Prices write, Products write, and the Checkout Session reads and expire). In production the project owner does this. Record yes or no only.
2. **Webhook events.** Add `checkout.session.expired` and `checkout.session.async_payment_succeeded` to the endpoint, then compare the Dashboard's list with `STRIPE_WEBHOOK_EVENTS`. Record yes or no only.
3. **First tagging.** In the Stripe Dashboard, list the active Prices of each Product. A Price that clients are on but whose lookup key has already moved to a newer Price gets `ch_plan_key` metadata by hand (`starter`, `growth` or `setup_fee`). Then run **Tag current Prices** in the console. It tags the Prices that hold the lookup keys now and records the first history row for each. **Change price** stays disabled until this has run.
   - **Setup fee Price.** `seed-test-catalogue` makes no setup-fee Price, and Checkout answers `503` until one exists, because an untagged fee would be charged but never recorded. If the setup fee row still shows "Not set in the console" after tagging, use **Create a price** on it (AUD 1,500 in production; a placeholder amount in staging). Do this before the first sign-up, and before a milestone proof that signs up.
4. **First exclusive GST row.** Confirm in the Stripe Dashboard that no live subscription exists in this environment, or list the organisations that have one. In the console, **Change GST settings** to 10% with prices excluding GST. That makes a new exclusive TaxRate. Then, on each listed organisation's page, **Apply current GST settings**.
5. **Check.** The console shows each plan and the setup fee with an amount, "plus GST", and no "Stripe compared with this console" differences after **Sync from Stripe**.

**Marking a fee paid outside Checkout.** **Mark setup fee paid** needs the organisation's billing account, which `billing-admin set-mode` creates. For an organisation that paid the fee by invoice or had it waived: run `set-mode` with `invoiced` first, then **Mark setup fee paid**, then `set-mode` with `self_serve` if the organisation will sign up through Checkout. Switching to `self_serve` before marking the fee lets Checkout charge it.

**A client sees "your sign-up has just finished" but has no subscription.** Their Checkout Session was paid, and its `checkout.session.completed` event has not been processed, so the open-session slot is still held and every new Checkout answers `checkout_open`. Stripe retries a failed event for up to three days. If it was never delivered or kept failing, open the event in the Stripe Dashboard (Developers, Events) and resend it to the endpoint. Processing it links the subscription, records the fee and clears the slot.

**If the history and Stripe disagree.** A save that reached Stripe but failed in the database answers "recorded in Stripe only". **Sync from Stripe** shows the difference, and **Record** writes it. A Price made in the Dashboard is recorded the same way.

**Rollback.** Reverting the merge leaves the new tables and columns, which is harmless. After the first **Change price**, do not roll back to a build without the tag lookup: that build finds the plan only by lookup key, so a webhook for a client on an older Price returns `unknown_price` and clears `plan_lookup_key`. If a rollback is unavoidable, move each lookup key back to the Price most clients are on, in the Stripe Dashboard, before the old build takes traffic. A Price is never deleted. Going back to GST-inclusive is a new settings row.

### Special pricing and price moves (owner, after `ops-special-pricing` merges)

ADR 0036. Every future-dated price change is a phase on a Stripe subscription schedule that Community Hub creates.

1. **Key rights (production).** Add **Coupons write** and **Subscription schedules write** to the restricted key, alongside the A6a rights above. Without them, special pricing and price moves answer `503 stripe_unavailable`.
2. **Email.** Price moves, ending special pricing early and time-limited special pricing send a notice through SES. Until production SES is out of the sandbox, they fail closed with `mail_unavailable`. Forever special pricing and the setup fee override still work.
3. **Never add a schedule or discount in the Stripe Dashboard** to a client with an open Community Hub change. Community Hub refuses to edit one it didn't create (`stripe_schedule_foreign`, `stripe_discount_foreign`) until it is removed there.
4. **A stopped run.** Open **Plans and prices**, then **Resume run** (passkey and ticket). A resumed run only works through the organisations frozen when it started. A notice whose send timed out may be sent a second time; that is expected.
5. **Drift.** **Reconcile** on the organisation page reads the schedule from Stripe, clears a released one and shows any difference.
6. **Rollback.** Reverting the merge leaves the new tables, which is harmless. Schedules and coupons already in Stripe stay valid. Find them in the Dashboard by metadata `ch_managed=1`, and release or remove them there if needed.

## Stripe billing proof

This section is the operator path for Stripe billing proof on staging (`docs/specs/2026-10-21-stripe-billing-proof.md`). The human owner runs every apply, secret write, Stripe dashboard action, browser step, and held-value command. The owner's assistant is read-only.

### General rules

The opening paragraph of **Staging proof run** applies: the owner applies, the assistant is read-only, and a failed proof or a second failure on one step is a stop and a re-park.

Stop after any failed proof, or after a second failure on the same step (AGENTS.md section 12). Then re-park before further attempts. The 24-hour target and 48-hour hard stop are measured from Apply 1 completion to the start of the re-park apply; the owner runs the re-park at that hard stop even if proofs remain.

Shell variables and placeholders only. Never paste an account id, ARN, hostname, email address, OTP code, token, slug, Stripe object id, Stripe URL, or Stripe key into evidence. Say "the api hostname", "the auth hostname", "the webhooks hostname", and "the admin origin". Values that come from AWS at run time are held in shell variables and never recorded. In zsh write `${VAR}:text`, not `$VAR:text`. Do not put an inline `#` comment inside a command string. One pasteable command per indented block. Evidence rules: counts, statuses, key sets, lengths, and yes/no facts only.

- A Spot interruption is not a failure; rerun that step once.
- A webhook delivery that fails and later succeeds on Stripe's retry is not a failure: record both.
- Stream-scoped `get-log-events` calls for one-offs are exempt from `--start-time`, because each stream is unique to its task. Every `filter-log-events` call carries `--start-time`.
- Before any command that uses a held value, `setopt pipefail`.

### Shell variables

Hold these in the shell. Never record their values.

| Variable                     | Meaning                                                                                          |
| ---------------------------- | ------------------------------------------------------------------------------------------------ |
| `${AWS_PROFILE}`             | Apply and one-off profile (default `ch-admin`)                                                   |
| `${ZONE_NAME}`               | Apex hosted zone name from `staging_zone_id`                                                     |
| `${AUTH_HOST}`               | Auth hostname (`auth.au.${ZONE_NAME}`)                                                           |
| `${API_HOST}`                | Tenant API hostname (`au.api.${ZONE_NAME}`)                                                      |
| `${WEBHOOKS_HOST}`           | Webhooks hostname (`webhooks.au.${ZONE_NAME}`)                                                   |
| `${BILLING_SECRET_ID}`       | Billing secret identifier / ARN in Secrets Manager (never recorded)                              |
| `${DB_INSTANCE_ID}`          | RDS database instance identifier (`ch-staging-postgres`)                                         |
| `${CLUSTER}`                 | ECS cluster name for staging (`ch-staging`)                                                      |
| `${SERVICE}`                 | ECS service name for staging (`ch-staging`)                                                      |
| `${SERVICE_TASK_DEFINITION}` | Service task definition family (`ch-staging`)                                                    |
| `${OPS_TASK_DEFINITION}`     | Ops task definition family (`ch-staging-db-ops`)                                                 |
| `${SUBNET}`                  | Staging public subnet id (from Terraform / describe; never recorded)                             |
| `${TASK_SECURITY_GROUP}`     | Task security group id (from Terraform / describe; never recorded)                               |
| `${LOG_GROUP}`               | Service log group `/community-hub/ch-staging/service` (streams use prefixes `service`, `db-ops`) |
| `${API_ACCESS_LOG_GROUP}`    | API access log group `/community-hub/ch-staging/api-access`                                      |
| `${PLAN_FILE}`               | Saved plan file path outside the repository (never committed; deleted after apply)               |
| `${WINDOW_START_MS}`         | Proof window start in epoch milliseconds (set before S1; never recorded)                         |
| `${WINDOW_END_MS}`           | Proof window end in epoch milliseconds (set in subsection 10; never recorded)                    |
| `${ORG_SLUG}`                | Organisation synthetic slug (generated once with `ORG_SLUG="proof-$(openssl rand -hex 4)"`)      |
| `${COMMUNITY_SLUG}`          | Community synthetic slug (generated once with `COMMUNITY_SLUG="proof-$(openssl rand -hex 4)"`)   |
| `${ACCESS_TOKEN}`            | Current session access token (never recorded)                                                    |
| `${REFRESH_TOKEN}`           | Current session refresh token (never recorded)                                                   |
| `${PRE_TOKEN}`               | Restricted second-step token from `verify` (never recorded)                                      |
| `${TOKENS}`                  | Session response JSON payload (never recorded)                                                   |
| `${ACCESS_TOKENS}`           | zsh array of every token held, so S12 counts earlier tokens too                                  |
| `${REFRESH_TOKENS}`          | zsh array of every token held, so S12 counts earlier tokens too                                  |
| `${OTP_CODES}`               | zsh array of every code used, in the shell and in the browser                                    |
| `${PROOF_EMAIL}`             | Fixed synthetic email (`proof-billing@example.com`)                                              |
| `${PROOF_NAME}`              | Synthetic name (set once with `PROOF_NAME="Proof$(openssl rand -hex 4)"`)                        |
| `${START_CALLS}`             | Sign-in counter (cap at most 5 for the run)                                                      |
| `${STRIPE_CALLS_FLOOR}`      | Calculated minimum expected count of successful Stripe calls                                     |

Initialize shell tracking variables:

    OTP_CODES=()

    ACCESS_TOKENS=()

    REFRESH_TOKENS=()

    START_CALLS=0

    PROOF_EMAIL="proof-billing@example.com"

    PROOF_NAME="Proof$(openssl rand -hex 4)"

    ORG_SLUG="proof-$(openssl rand -hex 4)"

    COMMUNITY_SLUG="proof-$(openssl rand -hex 4)"

### Stripe dashboard (owner, test mode, while parked)

In the Stripe dashboard, in test mode while staging is parked, verify the configuration against spec Order step 1. Record each check as yes/no only.

1. Customer Portal: configured as `stripe-billing` requires (update card enabled, view and pay invoices enabled, cancel at period end only enabled, no plan switching).
2. Retry schedule: ends with "mark the subscription unpaid" (`stripe-billing` D13; Settings -> Subscriptions and emails -> Manage failed payments for subscriptions).
3. Webhook endpoint: an endpoint on `${WEBHOOKS_HOST}` at `/v1/stripe/webhook` configured to send exactly the eight event types in `STRIPE_WEBHOOK_EVENTS` (`apps/api/src/billing-webhook.ts`). Compare the Dashboard's list with that constant after each apply:
   - `checkout.session.completed`
   - `checkout.session.expired`
   - `checkout.session.async_payment_succeeded`
   - `customer.subscription.created`
   - `customer.subscription.updated`
   - `customer.subscription.deleted`
   - `invoice.paid`
   - `invoice.payment_failed`
4. Restricted key: matches **Restricted key permissions** under **Stripe billing** above. If the existing key cannot be revealed again, create a new restricted key matching those permissions and revoke the old key.

### Webhook secret (owner, while parked)

The owner puts the test-mode values on the billing secret using the **Put the test-mode values** method. Prompt for both keys without echo, pipe the JSON payload into stdin, and unset the shell variables:

    read -rs "STRIPE_KEY?Stripe restricted key: "

    print

    read -rs "WEBHOOK_SECRET?Stripe webhook signing secret: "

    print

    printf '{"secret_key":"%s","webhook_secret":"%s"}' "${STRIPE_KEY}" "${WEBHOOK_SECRET}" | aws secretsmanager put-secret-value --profile ${AWS_PROFILE} --region ap-southeast-2 --secret-id ${BILLING_SECRET_ID} --secret-string file:///dev/stdin >/dev/null

    unset STRIPE_KEY WEBHOOK_SECRET

Assistant checks (read-only):

Check that the secret has an `AWSCURRENT` version dated after Apply 0 completion (2026-10-18T20:52Z):

    aws secretsmanager list-secret-version-ids --profile ${AWS_PROFILE} --region ap-southeast-2 --secret-id ${BILLING_SECRET_ID} --query 'Versions[?contains(VersionStages, `AWSCURRENT`)].CreatedDate' --output text

Answer yes/no only: is the created date after 2026-10-18T20:52Z?

Check that the secret has an `AWSPREVIOUS` version present:

    aws secretsmanager list-secret-version-ids --profile ${AWS_PROFILE} --region ap-southeast-2 --secret-id ${BILLING_SECRET_ID} --query 'Versions[?contains(VersionStages, `AWSPREVIOUS`)].CreatedDate' --output text

Answer yes/no only: is one version present? Print the yes/no answers only.

Owner checks (in shell, without echoing values):

Read the secret into memory:

    SECRET_JSON=$(aws secretsmanager get-secret-value --profile ${AWS_PROFILE} --region ap-southeast-2 --secret-id ${BILLING_SECRET_ID} --query 'SecretString' --output text)

Confirm `webhook_secret` starts with `whsec_` and is not equal to the placeholder:

    print -r -- "${SECRET_JSON}" | jq -r '(.webhook_secret | startswith("whsec_")) and .webhook_secret != "whsec_placeholder_until_stripe_billing_proof"'

Expected: `true`. Answer yes/no only.

Confirm `secret_key` starts with `rk_test_`:

    print -r -- "${SECRET_JSON}" | jq -r '(.secret_key | startswith("rk_test_"))'

Expected: `true`. Answer yes/no only.

Unset the secret variable:

    unset SECRET_JSON

### Pre-checks

Hold `${DEPLOY_SHA}` as the latest `main` commit that contains `5709fa1` (`billing-read-only` merge):

    git fetch origin

    DEPLOY_SHA=$(git rev-parse origin/main)

    git merge-base --is-ancestor 5709fa1 ${DEPLOY_SHA} && print ok

Expected: `ok`.

Run pre-checks (assistant, read-only; any failure is a stop before spend):

1. Publish and admin-publish conclusions for that commit (record conclusion only):

       RUN_ID=$(gh run list --commit ${DEPLOY_SHA} --workflow ci.yml --json databaseId --jq '.[0].databaseId')

       gh run view ${RUN_ID} --json jobs --jq '.jobs[] | select(.name=="publish" or .name=="admin-publish") | {name,conclusion}'

   Expected: both `success`.

2. Image digest for that tag (record digest length only; never the registry host):

       DIGEST=$(aws ecr describe-images --profile ${AWS_PROFILE} --region ap-southeast-2 --repository-name ch-staging/service --image-ids imageTag=${DEPLOY_SHA} --query 'imageDetails[0].imageDigest' --output text)

       print ${#DIGEST}

   Expected: `71`.

3. Scan status and CRITICAL count for that tag:

       aws ecr describe-image-scan-findings --profile ${AWS_PROFILE} --region ap-southeast-2 --repository-name ch-staging/service --image-id imageTag=${DEPLOY_SHA} --query '{status:imageScanStatus.status,critical:imageScanFindings.findingSeverityCounts.CRITICAL || `0`}' --output json

   Expected: `COMPLETE` and `0` critical findings.

4. Confirm repository variables `ADMIN_API_ORIGIN` and `ADMIN_AUTH_ORIGIN` are present. Record "both origins present" and "no placeholder"; never URLs.

5. Migration journal tags at `${DEPLOY_SHA}` (expect the eleven tags `0000_schemas` to `0010_silly_lila_cheney` in journal order):

       git show ${DEPLOY_SHA}:packages/db/drizzle/meta/_journal.json | jq -r '.entries[].tag'

6. The three SES checks: run as in **SES sign-in proof → Prerequisites** (domain identity and DKIM status `SUCCESS`, account production access `False`, and owner address verification `SUCCESS`).

7. Confirm staging is still parked (read-only counts):

       aws rds describe-db-instances --profile ${AWS_PROFILE} --region ap-southeast-2 --query 'length(DBInstances)' --output text

   Expected: `0`.

       aws ecs list-clusters --profile ${AWS_PROFILE} --region ap-southeast-2 --query 'length(clusterArns)' --output text

   Expected: `0`.

8. Write `service_image` line into `staging.local.tfvars`:
   From `infra/regions/au`, the owner writes the `service_image` line into `env/staging.local.tfvars` using the block in **SES sign-in proof → Apply 1**, and confirms the count check prints 1:

       grep -c '^service_image' env/staging.local.tfvars

   Expected: `1`. Without that line, about 10 of the 18 resources are not planned (`infra/regions/au/main.tf:11`, and the `service_image == null` counts in `infra/modules/aws-ingress/main.tf`).

9. Read-only plan without the lock, compared with the 18 addresses:
   It runs from `infra/regions/au` on the pushed Task 2 (unpark) SHA, after the owner has written the `service_image` line, and it is the plan check the spec assigns to the assistant.

       terraform init -backend-config=backend/staging.hcl -lockfile=readonly

       terraform plan -lock=false -no-color -var-file=env/staging.tfvars -var-file=env/staging.local.tfvars -out=${PLAN_FILE} -input=false | grep --line-buffered '^Plan:'

   Expected: `Plan: 18 to add, 0 to change, 0 to destroy.`

   List addresses from the plan:

       terraform show -json ${PLAN_FILE} | jq -r '.resource_changes[] | select(.change.actions != ["no-op"]) | "\(.change.actions | join(" ")) \(.address)"'

   Confirm all 18 addresses match the expected list in **Apply 1** below.

       rm -f ${PLAN_FILE}

**Stop if** any one of these pre-checks fails.

### Apply 1

The branch moves to the unpark commit (`enable_database = true`, `desired_count = 1` in `infra/regions/au/env/staging.tfvars`). The `service_image` line in `staging.local.tfvars` is reused from subsection 4.

Run before-each-apply checks against the Task 2 SHA on origin.

Initialize Terraform with the staging backend:

    terraform init -backend-config=backend/staging.hcl -lockfile=readonly

Plan to the saved file outside the repository:

    terraform plan -no-color -var-file=env/staging.tfvars -var-file=env/staging.local.tfvars -out=${PLAN_FILE} -input=false | grep --line-buffered '^Plan:'

Expected plan summary: exactly 18 to add, 0 to change, 0 to destroy. List addresses and actions:

    terraform show -json ${PLAN_FILE} | jq -r '.resource_changes[] | select(.change.actions != ["no-op"]) | "\(.change.actions | join(" ")) \(.address)"'

Expected addresses:

- `module.rds[0].aws_cloudwatch_metric_alarm.cpu_credit_balance` (create)
- `module.rds[0].aws_cloudwatch_metric_alarm.database_connections` (create)
- `module.rds[0].aws_cloudwatch_metric_alarm.free_storage_space` (create)
- `module.rds[0].aws_cloudwatch_metric_alarm.freeable_memory` (create)
- `module.rds[0].aws_db_instance.this` (create)
- `module.rds[0].aws_db_parameter_group.this` (create)
- `module.rds[0].aws_db_subnet_group.this` (create)
- `module.rds[0].terraform_data.prod_protection` (create)
- `aws_ecs_task_definition.db_ops[0]` (create)
- `aws_iam_role.db_ops_execution[0]` (create)
- `aws_iam_role.db_ops_task[0]` (create)
- `aws_iam_role_policy.db_ops_execution[0]` (create)
- `module.ingress.aws_ecs_cluster.this[0]` (create)
- `module.ingress.aws_ecs_cluster_capacity_providers.this[0]` (create)
- `module.ingress.aws_ecs_service.this[0]` (create)
- `module.ingress.aws_ecs_task_definition.this[0]` (create)
- `module.ingress.aws_iam_role_policy.pull[0]` (create)
- `module.ingress.aws_vpc_security_group_ingress_rule.task_api[0]` (create)

Any other address is a stop before apply.

Apply that file:

    terraform apply -input=false ${PLAN_FILE} | grep --line-buffered -E ': (Creating|Still creating|Creation complete|Modifying|Still modifying|Modification complete|Destroying|Still destroying|Destruction complete)|Apply complete' | sed -l -E 's/ \[id=[^]]+\]//'

Record the UTC completion time under **Cost clock and evidence** below. The 24-hour target and 48-hour hard stop start at this instant. Rate: USD 0.0468 per hour.

Delete the plan file:

    rm -f ${PLAN_FILE}

Wait until the RDS instance is available:

    aws rds describe-db-instances --profile ${AWS_PROFILE} --db-instance-identifier ${DB_INSTANCE_ID} --query 'DBInstances[0].DBInstanceStatus' --output text

Expected: `available`.

### One-offs

Run the one-off tasks in order on the freshly unparked database.

Run `db-bootstrap` and `db-migrate` as in **SES sign-in proof → One-offs**:

- `db-bootstrap` expects exit 0, stdout exactly one integer (`max_connections`), stderr empty.
- `db-migrate` expects exit 0, stdout eleven `applied <tag>` lines for 0000–0010 in journal order, then `done applied=11 total=11`, with stderr empty.

Provision the first owner following the **Provision the first owner** procedure, with the owner's verified address, with these deliberate deviations from that section (which is not edited):

- the `jq -n` in **Create** uses `${ORG_SLUG}` and `${COMMUNITY_SLUG}` from subsection 1 instead of its `read -rs` prompts;
- its closing `unset` is skipped for the two slugs; only `OWNER_EMAIL` is unset, and it is prompted again for the sign-in.

Prompt for owner email and create provision secret:

    read -rs "OWNER_EMAIL?Owner email: "

    print

    jq -n --arg o "${ORG_SLUG}" --arg c "${COMMUNITY_SLUG}" --arg e "${OWNER_EMAIL}" \
      '{organisationSlug: $o, communitySlug: $c, email: $e}' \
      | aws secretsmanager create-secret --profile ${AWS_PROFILE} \
        --name ${PROVISION_SECRET_NAME} --kms-key-id ${SECRETS_KEY_ARN} \
        --secret-string file:///dev/stdin >/dev/null

    unset OWNER_EMAIL

Run `provision-owner.js` and delete/verify secret as in **Provision the first owner → Run** and **Delete and verify**:

    PROVISION_SECRET_ARN=$(aws secretsmanager describe-secret --profile ${AWS_PROFILE} \
      --secret-id ${PROVISION_SECRET_NAME} --query 'ARN' --output text)

    TASK_ARN=$(aws ecs run-task \
      --profile ${AWS_PROFILE} \
      --cluster ${CLUSTER} \
      --task-definition ${SERVICE_TASK_DEFINITION} \
      --launch-type FARGATE \
      --network-configuration "awsvpcConfiguration={subnets=[${SUBNET}],securityGroups=[${TASK_SECURITY_GROUP}],assignPublicIp=ENABLED}" \
      --overrides "{\"containerOverrides\":[{\"name\":\"service\",\"command\":[\"node\",\"/app/provision-owner.js\"],\"environment\":[{\"name\":\"PROVISION_SECRET_ARN\",\"value\":\"${PROVISION_SECRET_ARN}\"}]}]}" \
      --query 'tasks[0].taskArn' --output text)

    aws ecs wait tasks-stopped --profile ${AWS_PROFILE} --cluster ${CLUSTER} --tasks ${TASK_ARN}

    aws ecs describe-tasks --profile ${AWS_PROFILE} --cluster ${CLUSTER} --tasks ${TASK_ARN} --query 'tasks[0].[containers[0].exitCode,stoppedReason]' --output text

    aws logs get-log-events --profile ${AWS_PROFILE} --log-group-name ${LOG_GROUP} --log-stream-name "service/service/${TASK_ARN##*/}" --query 'events[].message' --output text | tr '\t' '\n'

Expected: exit 0, stdout `created`, stderr empty.

    aws secretsmanager delete-secret --profile ${AWS_PROFILE} \
      --secret-id ${PROVISION_SECRET_NAME} --force-delete-without-recovery >/dev/null

    aws secretsmanager describe-secret --profile ${AWS_PROFILE} \
      --secret-id ${PROVISION_SECRET_NAME} --query 'Name' --output text >/dev/null

Expected: `describe-secret` fails with `ResourceNotFoundException`. Repeat until it fails with ResourceNotFoundException (deletion is asynchronous, SES Finding 3).

    unset PROVISION_SECRET_ARN

Run `billing-admin` commands using the existing **billing-admin commands** block form:

Run `billing-admin settings`:

    GST_BPS=1000

    INCLUSIVE=false

    TRIAL_DAYS=30

    GRACE_DAYS=7

    NOTE="stripe-billing-proof"

    TASK_ARN=$(aws ecs run-task \
      --profile ${AWS_PROFILE} \
      --cluster ${CLUSTER} \
      --task-definition ${SERVICE_TASK_DEFINITION} \
      --launch-type FARGATE \
      --network-configuration "awsvpcConfiguration={subnets=[${SUBNET}],securityGroups=[${TASK_SECURITY_GROUP}],assignPublicIp=ENABLED}" \
      --overrides "{\"containerOverrides\":[{\"name\":\"service\",\"command\":[\"node\",\"/app/billing-admin.js\",\"settings\",\"--gst-bps\",\"${GST_BPS}\",\"--inclusive\",\"${INCLUSIVE}\",\"--trial-days\",\"${TRIAL_DAYS}\",\"--grace-days\",\"${GRACE_DAYS}\",\"--note\",\"${NOTE}\"]}]}" \
      --query 'tasks[0].taskArn' --output text) && print ${#TASK_ARN}

    aws ecs wait tasks-stopped --profile ${AWS_PROFILE} --cluster ${CLUSTER} --tasks ${TASK_ARN}

    aws ecs describe-tasks --profile ${AWS_PROFILE} --cluster ${CLUSTER} --tasks ${TASK_ARN} --query 'tasks[0].[containers[0].exitCode,stoppedReason]' --output text

    aws logs get-log-events --profile ${AWS_PROFILE} --log-group-name ${LOG_GROUP} --log-stream-name "service/service/${TASK_ARN##*/}" --query 'events[].message' --output text | tr '\t' '\n'

    unset GST_BPS INCLUSIVE TRIAL_DAYS GRACE_DAYS NOTE

Expected: exit 0, stdout `tax_rate <id>`. Record only that the line starts with `tax_rate `; do not record the id.

Run `billing-admin plan`:

    PLAN_KEY=starter

    LOOKUP_KEY=starter_monthly

    TRIAL_ELIGIBLE=true

    ENTITLEMENTS="module.engagement,module.forms,module.content,module.giving,people.directory,groups.basic,communications.email,giving.one_off"

    TASK_ARN=$(aws ecs run-task \
      --profile ${AWS_PROFILE} \
      --cluster ${CLUSTER} \
      --task-definition ${SERVICE_TASK_DEFINITION} \
      --launch-type FARGATE \
      --network-configuration "awsvpcConfiguration={subnets=[${SUBNET}],securityGroups=[${TASK_SECURITY_GROUP}],assignPublicIp=ENABLED}" \
      --overrides "{\"containerOverrides\":[{\"name\":\"service\",\"command\":[\"node\",\"/app/billing-admin.js\",\"plan\",\"${PLAN_KEY}\",\"--lookup-key\",\"${LOOKUP_KEY}\",\"--trial-eligible\",\"${TRIAL_ELIGIBLE}\",\"--entitlements\",\"${ENTITLEMENTS}\"]}]}" \
      --query 'tasks[0].taskArn' --output text) && print ${#TASK_ARN}

    aws ecs wait tasks-stopped --profile ${AWS_PROFILE} --cluster ${CLUSTER} --tasks ${TASK_ARN}

    aws ecs describe-tasks --profile ${AWS_PROFILE} --cluster ${CLUSTER} --tasks ${TASK_ARN} --query 'tasks[0].[containers[0].exitCode,stoppedReason]' --output text

    aws logs get-log-events --profile ${AWS_PROFILE} --log-group-name ${LOG_GROUP} --log-stream-name "service/service/${TASK_ARN##*/}" --query 'events[].message' --output text | tr '\t' '\n'

    unset PLAN_KEY LOOKUP_KEY TRIAL_ELIGIBLE ENTITLEMENTS

Expected: exit 0, stdout `plan_set`, stderr empty.

Run `billing-admin seed-test-catalogue` (twice for idempotency):

First run:

    TASK_ARN=$(aws ecs run-task \
      --profile ${AWS_PROFILE} \
      --cluster ${CLUSTER} \
      --task-definition ${SERVICE_TASK_DEFINITION} \
      --launch-type FARGATE \
      --network-configuration "awsvpcConfiguration={subnets=[${SUBNET}],securityGroups=[${TASK_SECURITY_GROUP}],assignPublicIp=ENABLED}" \
      --overrides "{\"containerOverrides\":[{\"name\":\"service\",\"command\":[\"node\",\"/app/billing-admin.js\",\"seed-test-catalogue\"]}]}" \
      --query 'tasks[0].taskArn' --output text) && print ${#TASK_ARN}

    aws ecs wait tasks-stopped --profile ${AWS_PROFILE} --cluster ${CLUSTER} --tasks ${TASK_ARN}

    aws ecs describe-tasks --profile ${AWS_PROFILE} --cluster ${CLUSTER} --tasks ${TASK_ARN} --query 'tasks[0].[containers[0].exitCode,stoppedReason]' --output text

    aws logs get-log-events --profile ${AWS_PROFILE} --log-group-name ${LOG_GROUP} --log-stream-name "service/service/${TASK_ARN##*/}" --query 'events[].message' --output text | tr '\t' '\n'

Expected: exit 0, stdout `seeded`, stderr empty.

Second run:

    TASK_ARN=$(aws ecs run-task \
      --profile ${AWS_PROFILE} \
      --cluster ${CLUSTER} \
      --task-definition ${SERVICE_TASK_DEFINITION} \
      --launch-type FARGATE \
      --network-configuration "awsvpcConfiguration={subnets=[${SUBNET}],securityGroups=[${TASK_SECURITY_GROUP}],assignPublicIp=ENABLED}" \
      --overrides "{\"containerOverrides\":[{\"name\":\"service\",\"command\":[\"node\",\"/app/billing-admin.js\",\"seed-test-catalogue\"]}]}" \
      --query 'tasks[0].taskArn' --output text) && print ${#TASK_ARN}

    aws ecs wait tasks-stopped --profile ${AWS_PROFILE} --cluster ${CLUSTER} --tasks ${TASK_ARN}

    aws ecs describe-tasks --profile ${AWS_PROFILE} --cluster ${CLUSTER} --tasks ${TASK_ARN} --query 'tasks[0].[containers[0].exitCode,stoppedReason]' --output text

    aws logs get-log-events --profile ${AWS_PROFILE} --log-group-name ${LOG_GROUP} --log-stream-name "service/service/${TASK_ARN##*/}" --query 'events[].message' --output text | tr '\t' '\n'

Expected: exit 0, stdout `seeded`, stderr empty.

The owner records in the Stripe dashboard yes/no: each of the 7 lookup keys (`starter_monthly`, `growth_monthly`, `ecommerce_monthly`, `website_monthly`, `mobile_monthly`, `branded_monthly`, and `sms_pack_monthly`) is on exactly one active price, and 7 products carry `metadata.lookup_key`.

Run `billing-admin mode`:

Warning: the organisation slug appears in the ECS task overrides and in CloudTrail (in Australia). That is acceptable only because the slug is synthetic.

    TARGET_MODE=self_serve

    TASK_ARN=$(aws ecs run-task \
      --profile ${AWS_PROFILE} \
      --cluster ${CLUSTER} \
      --task-definition ${SERVICE_TASK_DEFINITION} \
      --launch-type FARGATE \
      --network-configuration "awsvpcConfiguration={subnets=[${SUBNET}],securityGroups=[${TASK_SECURITY_GROUP}],assignPublicIp=ENABLED}" \
      --overrides "{\"containerOverrides\":[{\"name\":\"service\",\"command\":[\"node\",\"/app/billing-admin.js\",\"mode\",\"${ORG_SLUG}\",\"${TARGET_MODE}\"]}]}" \
      --query 'tasks[0].taskArn' --output text) && print ${#TASK_ARN}

    aws ecs wait tasks-stopped --profile ${AWS_PROFILE} --cluster ${CLUSTER} --tasks ${TASK_ARN}

    aws ecs describe-tasks --profile ${AWS_PROFILE} --cluster ${CLUSTER} --tasks ${TASK_ARN} --query 'tasks[0].[containers[0].exitCode,stoppedReason]' --output text

    aws logs get-log-events --profile ${AWS_PROFILE} --log-group-name ${LOG_GROUP} --log-stream-name "service/service/${TASK_ARN##*/}" --query 'events[].message' --output text | tr '\t' '\n'

    unset TARGET_MODE

Expected: exit 0, stdout `none`, stderr empty.

### Running-task check (assistant)

Run the running-task checks as in **SES sign-in proof → Running-task check (assistant, read-only)**:

    aws ecs wait services-stable --profile ${AWS_PROFILE} --cluster ${CLUSTER} --services ${SERVICE}

    SERVICE_TASK_ARN=$(aws ecs list-tasks --profile ${AWS_PROFILE} --cluster ${CLUSTER} --service-name ${SERVICE} --desired-status RUNNING --query 'taskArns[0]' --output text)

    aws ecs describe-tasks --profile ${AWS_PROFILE} --cluster ${CLUSTER} --tasks "${SERVICE_TASK_ARN}" --query 'tasks[0].containers[0].imageDigest' --output text

Expected: equals the pre-checked digest `${DIGEST}`.

Check environment variable names:

    TASK_DEF_ARN=$(aws ecs describe-services --profile ${AWS_PROFILE} --cluster ${CLUSTER} --services ${SERVICE} --query 'services[0].taskDefinition' --output text)

    aws ecs describe-task-definition --profile ${AWS_PROFILE} --task-definition "${TASK_DEF_ARN}" --query 'taskDefinition.containerDefinitions[?name==`service`].environment[].name' --output text

Expected: output lists all four of `ADMIN_ORIGIN`, `BILLING_SECRET_ARN`, `MAIL_FROM_ADDRESS`, and `SES_CONFIGURATION_SET` (names only; never print values).

    unset SERVICE_TASK_ARN TASK_DEF_ARN

### Sign-in and refresh (owner)

Run sign-in using the **SES sign-in proof → P1 and P2** commands with these changes:

- each `start` increments `${START_CALLS}`;
- each email code is appended to `${OTP_CODES}`, including the codes typed into the browser, at a silent prompt;
- the restricted token from `verify` is appended to `${ACCESS_TOKENS}`;
- after the second step, `REFRESH_TOKEN=$(print -r -- "${TOKENS}" | jq -r '.refreshToken')`, and both tokens are appended to `${ACCESS_TOKENS}` and `${REFRESH_TOKENS}`.

Every sign-in below, in the shell or the browser, ends with the second step (**SES sign-in proof → Second step**): the owner types the current authenticator code, and the owner address's first sign-in of the run also sets the app up. The second step and the set-up cost no email code, so the sign-in budget below does not change. Authenticator codes are not added to `${OTP_CODES}`; each is unset after its call.

Cap: `${START_CALLS}` at most 5 for the run, and at most 5 in any 60 minutes. Browser sign-ins count, and the owner increments the counter for each.

Sign-in budget:

| Sign-in | Where   | Steps                                            |
| ------- | ------- | ------------------------------------------------ |
| 1       | shell   | S1–S12 (refreshed as below)                      |
| 2       | browser | S10a → S3 → S4 → S10b                            |
| 3       | browser | S5: set the card → end trial → S10c → pay        |
| 4       | browser | S8 (Portal through "Manage billing") → S9 → S10d |
| 5       | either  | Spare, used only for a session that expired      |

If a browser session expires mid-group, the spare is used. A sixth sign-in is a stop. Cap stays at 5; a raise needs a written owner decision recorded as a deviation (as in this run).

Warning: a mistyped address (SES sandbox rejection, 503) or a malformed code (anything but exactly 8 digits, 400) still uses a start from the cap. Confirm the address before "Send code". Enter only the 8 digits. The admin's "Send code" can look failed while the email still arrives (Finding 1), so do not press it again. Treat the spare as last resort.

Sign-in 1 (shell):

    read -rs "OWNER_EMAIL?Lowercase verified owner email: "

    print

    START_CALLS=$(( START_CALLS + 1 ))

    curl -s -S -o /dev/null -w '%{http_code}\n' -X POST "https://${AUTH_HOST}/v1/auth/email-otp/start" -H 'content-type: application/json' -d "{\"email\":\"${OWNER_EMAIL}\"}"

Expected: `204`.

    read -rs "OTP_CODE?One-time code: "

    print

    OTP_CODES+=("${OTP_CODE}")

    TOKENS=$(curl -s -S -X POST "https://${AUTH_HOST}/v1/auth/email-otp/verify" -H 'content-type: application/json' -d "{\"email\":\"${OWNER_EMAIL}\",\"code\":\"${OTP_CODE}\"}")

    PRE_TOKEN=$(print -r -- "${TOKENS}" | jq -r '.accessToken')

    ACCESS_TOKENS+=("${PRE_TOKEN}")

    print -r -- "${TOKENS}" | jq -r '.secondFactor'

Expected: `setup` on the owner address's first sign-in of the run, because a fresh database has no authenticator app, and `verify` after that. For `setup`, run **SES sign-in proof → P2 → If `setup`** instead of the prompt and second-step call below, then continue at `ACCESS_TOKEN`.

    read -rs "TOTP_CODE?Authenticator code: "

    print

    TOKENS=$(curl -s -S -X POST "https://${AUTH_HOST}/v1/auth/second-factor/verify" -H "authorization: Bearer ${PRE_TOKEN}" -H 'content-type: application/json' -d "{\"method\":\"totp\",\"code\":\"${TOTP_CODE}\"}")

    unset TOTP_CODE

A 401 is handled as in P2: one more try with the next code, then a stop.

    ACCESS_TOKEN=$(print -r -- "${TOKENS}" | jq -r '.accessToken')

    REFRESH_TOKEN=$(print -r -- "${TOKENS}" | jq -r '.refreshToken')

    ACCESS_TOKENS+=("${ACCESS_TOKEN}")

    REFRESH_TOKENS+=("${REFRESH_TOKEN}")

Browser sign-in procedure (Sign-ins 2, 3, 4, 5):
The owner types the verified email into the browser sign-in page, receives the code, increments `${START_CALLS}` in the shell, enters the code into the browser, and records the code in `${OTP_CODES}` at a silent prompt in the shell:

    START_CALLS=$(( START_CALLS + 1 ))

    read -rs "OTP_CODE?Browser sign-in one-time code: "

    print

    OTP_CODES+=("${OTP_CODE}")

The page then shows "Confirm it's you", and the owner types the current authenticator code. It is not recorded in the shell, and the app was set up at Sign-in 1. The owner does not reload between the two codes: a reload loses the restricted token and costs another email code, which counts toward the cap.

Refresh block (run before each shell proof group). The refresh token is the one the second step returned: the `verify` answer carries none, and a restricted token cannot be refreshed:

    TOKENS=$(curl -s -S -X POST "https://${AUTH_HOST}/v1/auth/session/refresh" -H 'content-type: application/json' -d "{\"refreshToken\":\"${REFRESH_TOKEN}\"}")

    NEW_ACCESS=$(print -r -- "${TOKENS}" | jq -r '.accessToken')

    NEW_REFRESH=$(print -r -- "${TOKENS}" | jq -r '.refreshToken')

    [[ -n "${NEW_ACCESS}" && "${NEW_ACCESS}" != "null" ]] || print "Stop: refresh failed"

    ACCESS_TOKEN="${NEW_ACCESS}"

    REFRESH_TOKEN="${NEW_REFRESH}"

    ACCESS_TOKENS+=("${ACCESS_TOKEN}")

    REFRESH_TOKENS+=("${REFRESH_TOKEN}")

A refresh that does not return an access token is a stop.

### Proofs

Set `WINDOW_START_MS` before S1:

    WINDOW_START_MS=$(( $(date +%s) * 1000 ))

The owner prints `${WINDOW_START_MS}` (an epoch integer, not personal data) and gives it to the assistant, who runs `read -r "WINDOW_START_MS?Window start (epoch ms): "`.

Each HTTP call prints only the status using `-o /dev/null -w '%{http_code}\n'`, or pipes the body to `jq` and prints keys or one field.

Each admin check below is done in the browser within 15 minutes of a browser sign-in, starting at `/`, and answered yes/no with the exact strings from spec S10. The state changes cannot be undone, so each admin check comes before the proof that moves the state on.

#### S1: Status before Checkout (owner)

    curl -s -S -X POST "https://${API_HOST}/v1/billing/status" -H "authorization: Bearer ${ACCESS_TOKEN}" -H 'content-type: application/json' -d "{\"communitySlug\":\"${COMMUNITY_SLUG}\"}" | jq -c 'keys'

Expected: `["canManage","canView","current_period_end","grace_until","planKey","quantity","state","trial_end"]`.

    curl -s -S -X POST "https://${API_HOST}/v1/billing/status" -H "authorization: Bearer ${ACCESS_TOKEN}" -H 'content-type: application/json' -d "{\"communitySlug\":\"${COMMUNITY_SLUG}\"}" | jq -c '{state,canView,canManage,planKey,quantity}'

Expected: `{"state":"none","canView":true,"canManage":true,"planKey":null,"quantity":null}`.

#### S2: Read-only guard (owner)

Toggle with token:

    curl -s -S -o /dev/null -w '%{http_code}\n' -X POST "https://${API_HOST}/v1/entitlements/toggle" -H "authorization: Bearer ${ACCESS_TOKEN}" -H 'content-type: application/json' -d "{\"communitySlug\":\"${COMMUNITY_SLUG}\",\"key\":\"module.engagement\",\"enabled\":false}"

Expected: `402`.

Toggle with no authorization header:

    curl -s -S -o /dev/null -w '%{http_code}\n' -X POST "https://${API_HOST}/v1/entitlements/toggle" -H 'content-type: application/json' -d "{\"communitySlug\":\"${COMMUNITY_SLUG}\",\"key\":\"module.engagement\",\"enabled\":false}"

Expected: `401`.

Grants list:

    curl -s -S -o /dev/null -w '%{http_code}\n' -X POST "https://${API_HOST}/v1/access/grants/list" -H "authorization: Bearer ${ACCESS_TOKEN}" -H 'content-type: application/json' -d "{\"communitySlug\":\"${COMMUNITY_SLUG}\"}"

Expected: `200`.

#### S10a: Admin at `none` (owner, browser, sign-in 2)

If the admin shows "Billing status unavailable" or no "Manage billing" button after sign-in, reload the page once (the token is kept for the tab; Finding 2). The same reload applies to later admin checks (S10b–S10d and S8).

Starting at `/`:

- Banner reads "Choose a plan to start using Community Hub" with the link "Choose a plan" (yes/no).
- Module Toggles and Users & Roles show "Read-only until billing is settled" with the link "General Settings" (yes/no).
- General Settings → Billing lists Starter with "Includes a free trial" (yes/no).

#### S3: Checkout (owner, browser, sign-in 2)

Start the subscription from General Settings → Billing.

- Checkout shows a 30-day trial and GST included (yes/no).
- Pay with synthetic details:
  - Before paying, type every Checkout field by hand with the synthetic values below. Decline any browser or Stripe Link autofill. Check no real name, email or postcode is present; if one appears, clear it before paying (Finding 5).
  - Email: `${PROOF_EMAIL}` (`proof-billing@example.com`)
  - Name and Cardholder: `${PROOF_NAME}`
  - Card: `4242 4242 4242 4242`
  - Any future expiry, any CVC, and a synthetic postcode if asked.
- The browser returns to the admin. The query is fixed in code to `?billing=done` (`apps/api/src/billing-routes.ts:254`), and the admin strips it on load, so the message below is the evidence.
- "Payment received, your plan will appear shortly" shows once (yes/no).

#### S4: Webhook link (assistant and owner)

Within 5 minutes, the assistant checks webhook outcomes in the service logs:

    aws logs filter-log-events --profile ${AWS_PROFILE} --log-group-name ${LOG_GROUP} --start-time ${WINDOW_START_MS} --query 'events[].message' --output text | tr '\t' '\n' | jq -rR 'fromjson? | select(.message=="webhook") | "\(.stripeEventType) \(.outcome) \(.errorCode // "-")"' | sort | uniq -c

Check that `checkout.session.completed` shows `processed` with no `errorCode`. The outcomes of `customer.subscription.created` and `invoice.paid` are recorded as observed (`processed` or `ignored`).

Check key sets:

    aws logs filter-log-events --profile ${AWS_PROFILE} --log-group-name ${LOG_GROUP} --start-time ${WINDOW_START_MS} --query 'events[].message' --output text | tr '\t' '\n' | jq -rR 'fromjson? | select(.message=="webhook") | "\(.stripeEventType) \(keys | tostring)"' | sort -u

Expected: `checkout.session.completed` has exactly `["level","message","operation","organisationId","outcome","stripeEventId","stripeEventType"]`, and every other `webhook` line has the same set without `organisationId`.

Owner checks Stripe dashboard: each delivery answered 2xx (after any retry) (yes/no).

Owner checks status in shell:

    curl -s -S -X POST "https://${API_HOST}/v1/billing/status" -H "authorization: Bearer ${ACCESS_TOKEN}" -H 'content-type: application/json' -d "{\"communitySlug\":\"${COMMUNITY_SLUG}\"}" | jq -c '{state,planKey,quantity}'

Expected: `{"state":"ok","planKey":"starter","quantity":1}`.

Confirm `trial_end` is about 30 days out (yes/no).

#### S10b: Admin at `ok` (owner, browser, sign-in 2)

Starting at `/`:

- No billing banner (the trial ends in more than 7 days) (yes/no).
- Write controls shown (yes/no).

#### S5: Failed payment and recovery (owner, browser, sign-in 3)

In the Customer Portal, the owner sets Stripe's test card that attaches but declines charges (`4000 0000 0000 0341`). The dashboard may not offer "End trial now"; end the trial in the Stripe dashboard's Workbench shell (Developers -> Workbench -> Shell) with

    stripe subscriptions update <subscription id from the dashboard> --trial-end=now --payment-behavior=allow_incomplete

Without `--payment-behavior=allow_incomplete` the update fails on the decline and is rolled back. The subscription must come back with status `past_due`. Never paste the CLI output or ids into evidence (Finding 4).

Assistant reruns the S4 outcome command: `invoice.payment_failed` and `customer.subscription.updated` both `processed` with no `errorCode`.

Owner checks status in shell:

    curl -s -S -X POST "https://${API_HOST}/v1/billing/status" -H "authorization: Bearer ${ACCESS_TOKEN}" -H 'content-type: application/json' -d "{\"communitySlug\":\"${COMMUNITY_SLUG}\"}" | jq -r '.state'

Expected: `retrying`.

#### S10c: Admin at `retrying` (owner, browser, sign-in 3)

Starting at `/`:

- Banner reads "Payment failed, update your card" (yes/no).

#### S5, continued: Pay open invoice (owner, browser, sign-in 3)

In the Customer Portal, pay the open invoice with `4242 4242 4242 4242`.

If the admin session has expired when the Portal is needed, open the Portal from the proof shell instead, without printing the link (Deviation 3):

    PORTAL_JSON=$(curl -s -S -w '\n%{http_code}' -X POST "https://${API_HOST}/v1/billing/portal" -H "authorization: Bearer ${ACCESS_TOKEN}" -H 'content-type: application/json' -d "{\"communitySlug\":\"${COMMUNITY_SLUG}\"}") && print "portal: ${PORTAL_JSON##*$'\n'}" && open "$(print -r -- "${PORTAL_JSON%$'\n'*}" | jq -r '.url')"; unset PORTAL_JSON

Expected: `portal: 200`.

Assistant reruns the S4 outcome command: `invoice.paid` `processed` with no `errorCode`.

Owner checks status in shell:

    curl -s -S -X POST "https://${API_HOST}/v1/billing/status" -H "authorization: Bearer ${ACCESS_TOKEN}" -H 'content-type: application/json' -d "{\"communitySlug\":\"${COMMUNITY_SLUG}\"}" | jq -r '.state'

Expected: `ok`.

If ending the trial does not charge at once, record "S5 not run, observed: …" and proceed to S6.

#### S6: Writes resume (owner)

    curl -s -S -o /dev/null -w '%{http_code}\n' -X POST "https://${API_HOST}/v1/entitlements/toggle" -H "authorization: Bearer ${ACCESS_TOKEN}" -H 'content-type: application/json' -d "{\"communitySlug\":\"${COMMUNITY_SLUG}\",\"key\":\"module.engagement\",\"enabled\":false}"

Expected: `200`.

Restore the setting:

    curl -s -S -o /dev/null -w '%{http_code}\n' -X POST "https://${API_HOST}/v1/entitlements/toggle" -H "authorization: Bearer ${ACCESS_TOKEN}" -H 'content-type: application/json' -d "{\"communitySlug\":\"${COMMUNITY_SLUG}\",\"key\":\"module.engagement\",\"enabled\":true}"

Expected: `200`.

#### S7: Replay and forgery (owner and assistant)

Owner: wait until the Stripe dashboard shows no pending or failed delivery for 2 minutes and two status reads in a row are equal:

    curl -s -S -X POST "https://${API_HOST}/v1/billing/status" -H "authorization: Bearer ${ACCESS_TOKEN}" -H 'content-type: application/json' -d "{\"communitySlug\":\"${COMMUNITY_SLUG}\"}" | jq -c '{state,planKey,quantity,current_period_end}'

Hold that value. Resend `checkout.session.completed` from the dashboard. Read status again:

    curl -s -S -X POST "https://${API_HOST}/v1/billing/status" -H "authorization: Bearer ${ACCESS_TOKEN}" -H 'content-type: application/json' -d "{\"communitySlug\":\"${COMMUNITY_SLUG}\"}" | jq -c '{state,planKey,quantity,current_period_end}'

Confirm status is equal before and after (yes/no).

Assistant tests forged webhook call:

    curl -s -S -o /dev/null -w '%{http_code}\n' -X POST "https://${WEBHOOKS_HOST}/v1/stripe/webhook" -H 'content-type: application/json' -H 'stripe-signature: t=1,v1=00' -d '{}'

Expected: `400`.

Assistant checks service request log:

    aws logs filter-log-events --profile ${AWS_PROFILE} --log-group-name ${LOG_GROUP} --start-time ${WINDOW_START_MS} --query 'events[].message' --output text | tr '\t' '\n' | jq -cR 'fromjson? | select(.message=="request" and .path=="/v1/stripe/webhook" and .status==400) | {path,status}'

Expected: exactly one line, `{"path":"/v1/stripe/webhook","status":400}`.

Assistant tests webhook path on API hostname:

    curl -s -S -o /dev/null -w '%{http_code}\n' -X POST "https://${API_HOST}/v1/stripe/webhook" -H 'content-type: application/json' -d '{}'

Expected: `404`.

Owner tests duplicate checkout:

    curl -s -S -o /dev/null -w '%{http_code}\n' -X POST "https://${API_HOST}/v1/billing/checkout" -H "authorization: Bearer ${ACCESS_TOKEN}" -H 'content-type: application/json' -d "{\"communitySlug\":\"${COMMUNITY_SLUG}\",\"planKey\":\"starter\"}"

Expected: `409`.

#### S8: Portal (owner)

In shell:

    curl -s -S -X POST "https://${API_HOST}/v1/billing/portal" -H "authorization: Bearer ${ACCESS_TOKEN}" -H 'content-type: application/json' -d "{\"communitySlug\":\"${COMMUNITY_SLUG}\"}" | jq -r 'has("url")'

Expected: `true`.

In browser (sign-in 4): open the Customer Portal through "Manage billing" in General Settings. Check update card, invoices, cancel at period end, and no plan switching (yes/no). Do not cancel in Portal.

#### S9: End of subscription (owner)

In Stripe dashboard: cancel the subscription immediately.

Within 5 minutes, assistant reruns the S4 outcome command: `customer.subscription.deleted` is `processed`.

Owner checks status in shell:

    curl -s -S -X POST "https://${API_HOST}/v1/billing/status" -H "authorization: Bearer ${ACCESS_TOKEN}" -H 'content-type: application/json' -d "{\"communitySlug\":\"${COMMUNITY_SLUG}\"}" | jq -r '.state'

Expected: `read_only`.

Owner checks write toggle:

    curl -s -S -o /dev/null -w '%{http_code}\n' -X POST "https://${API_HOST}/v1/entitlements/toggle" -H "authorization: Bearer ${ACCESS_TOKEN}" -H 'content-type: application/json' -d "{\"communitySlug\":\"${COMMUNITY_SLUG}\",\"key\":\"module.engagement\",\"enabled\":false}"

Expected: `402`.

Owner checks checkout:

    curl -s -S -X POST "https://${API_HOST}/v1/billing/checkout" -H "authorization: Bearer ${ACCESS_TOKEN}" -H 'content-type: application/json' -d "{\"communitySlug\":\"${COMMUNITY_SLUG}\",\"planKey\":\"starter\"}" | jq -r 'has("url")'

Expected: `true`. Do not complete checkout.

#### S10d: Admin at `read_only` (owner, browser, sign-in 4)

Starting at `/`:

- Banner reads "Subscription ended" with the link "Choose a plan" (yes/no).
- "Read-only until billing is settled" shown in place of write controls (yes/no).

### S11 and S12 (owner, one shell)

The owner runs S11 and S12 in the same shell. Start with `setopt pipefail`, then set the proof window end timestamp:

    setopt pipefail

    WINDOW_END_MS=$(( $(date +%s) * 1000 ))

Pull each log group once into memory. Directly after each pull, `print $?` must print `0`:

    SERVICE_MSGS=$(aws logs filter-log-events --profile ${AWS_PROFILE} --log-group-name ${LOG_GROUP} --start-time ${WINDOW_START_MS} --end-time ${WINDOW_END_MS} --query 'events[].message' --output text | tr '\t' '\n')

    print $?

    ACCESS_MSGS=$(aws logs filter-log-events --profile ${AWS_PROFILE} --log-group-name ${API_ACCESS_LOG_GROUP} --start-time ${WINDOW_START_MS} --end-time ${WINDOW_END_MS} --query 'events[].message' --output text | tr '\t' '\n')

    print $?

Expected: `0` for both pipeline exit statuses.

#### S11: Restricted key check

Verify 0 `stripe_call` failures:

    print -r -- "${SERVICE_MSGS}" | jq -rR 'fromjson? | select(.message=="stripe") | .outcome' | sort | uniq -c

Expected: 0 `failed`.

Compute floor from `SERVICE_MSGS` with no held value:

    STRIPE_CALLS_FLOOR=$(( $(print -r -- "${SERVICE_MSGS}" | jq -rR 'fromjson? | select(.message=="webhook" and .outcome=="processed" and (.stripeEventType | test("^(customer\\.subscription|invoice)\\."))) | .stripeEventId' | sort -u | grep -c .) + $(print -r -- "${SERVICE_MSGS}" | jq -rR 'fromjson? | select(.message=="request" and .method=="POST" and .status==200 and (.path=="/v1/billing/checkout" or .path=="/v1/billing/portal")) | .path' | grep -c .) ))

    print "STRIPE_CALLS_FLOOR: ${STRIPE_CALLS_FLOOR}"

    STRIPE_OK_COUNT=$(print -r -- "${SERVICE_MSGS}" | jq -rR 'fromjson? | select(.message=="stripe" and .outcome=="ok") | .outcome' | grep -c .)

    print "STRIPE_OK_COUNT: ${STRIPE_OK_COUNT}"

Expected: `STRIPE_OK_COUNT` is at least `${STRIPE_CALLS_FLOOR}`.

#### S12: Positive controls

    print -r -- "${SERVICE_MSGS}" | grep -c '"operation":"stripe_webhook"'

Expected: at least the deliveries shown in the Stripe dashboard.

    print -r -- "${SERVICE_MSGS}" | grep -c '"message":"billing_write_blocked"'

Expected: equal to the number of 402 responses in S2 and S9 (e.g. 2).

    print -r -- "${ACCESS_MSGS}" | grep -c '"routeKey"'

Expected: at least the number of HTTP calls made across the proof window.

Any control below its minimum is a stop.

#### S12: Privacy counts

Run counts against service logs and API access logs (one command per value; expected `0` each; record the printed integer):

    print -r -- "${SERVICE_MSGS}" | grep -c -i -F -- "${OWNER_EMAIL}"

    print -r -- "${ACCESS_MSGS}" | grep -c -i -F -- "${OWNER_EMAIL}"

    print -r -- "${SERVICE_MSGS}" | grep -c -i -F -- "${PROOF_EMAIL}"

    print -r -- "${ACCESS_MSGS}" | grep -c -i -F -- "${PROOF_EMAIL}"

    print -r -- "${SERVICE_MSGS}" | grep -c -i -F -- "${PROOF_NAME}"

    print -r -- "${ACCESS_MSGS}" | grep -c -i -F -- "${PROOF_NAME}"

    print -r -- "${SERVICE_MSGS}" | grep -c -i -F -- "${ORG_SLUG}"

    print -r -- "${ACCESS_MSGS}" | grep -c -i -F -- "${ORG_SLUG}"

    print -r -- "${SERVICE_MSGS}" | grep -c -i -F -- "${COMMUNITY_SLUG}"

    print -r -- "${ACCESS_MSGS}" | grep -c -i -F -- "${COMMUNITY_SLUG}"

Check OTP codes, access tokens, and refresh tokens:

    for code in "${OTP_CODES[@]}"; do
      [[ -n "${code}" ]] || continue
      print -r -- "${SERVICE_MSGS}" | grep -c -i -F -- "${code}"
      print -r -- "${ACCESS_MSGS}" | grep -c -i -F -- "${code}"
    done

    for token in "${ACCESS_TOKENS[@]}"; do
      [[ -n "${token}" ]] || continue
      print -r -- "${SERVICE_MSGS}" | grep -c -i -F -- "${token}"
      print -r -- "${ACCESS_MSGS}" | grep -c -i -F -- "${token}"
    done

    for token in "${REFRESH_TOKENS[@]}"; do
      [[ -n "${token}" ]] || continue
      print -r -- "${SERVICE_MSGS}" | grep -c -i -F -- "${token}"
      print -r -- "${ACCESS_MSGS}" | grep -c -i -F -- "${token}"
    done

Check literals:

    print -r -- "${SERVICE_MSGS}" | grep -c -i -F -- "Bearer"

    print -r -- "${ACCESS_MSGS}" | grep -c -i -F -- "Bearer"

    print -r -- "${SERVICE_MSGS}" | grep -c -i -F -- $'\x40'

    print -r -- "${ACCESS_MSGS}" | grep -c -i -F -- $'\x40'

    print -r -- "${SERVICE_MSGS}" | grep -c -i -F -- "stripe.com"

    print -r -- "${ACCESS_MSGS}" | grep -c -i -F -- "stripe.com"

    print -r -- "${SERVICE_MSGS}" | grep -c -i -F -- "4242424242"

    print -r -- "${ACCESS_MSGS}" | grep -c -i -F -- "4242424242"

    print -r -- "${SERVICE_MSGS}" | grep -c -i -F -- "4242 4242"

    print -r -- "${ACCESS_MSGS}" | grep -c -i -F -- "4242 4242"

Check prefixes:

    for prefix in "cus_" "sub_" "cs_test_" "pi_" "in_" "txr_" "price_" "prod_" "pm_" "seti_" "rk_test_" "rk_live_" "sk_test_" "sk_live_" "whsec_"; do
      print -r -- "${SERVICE_MSGS}" | grep -c -i -F -- "${prefix}"
      print -r -- "${ACCESS_MSGS}" | grep -c -i -F -- "${prefix}"
    done

Expected: `0` for every single check.

Finish by unsetting all held values:

    unset SERVICE_MSGS ACCESS_MSGS OWNER_EMAIL PROOF_EMAIL PROOF_NAME ORG_SLUG COMMUNITY_SLUG ACCESS_TOKEN REFRESH_TOKEN PRE_TOKEN TOKENS OTP_CODE OTP_CODES ACCESS_TOKENS REFRESH_TOKENS START_CALLS WINDOW_START_MS WINDOW_END_MS STRIPE_CALLS_FLOOR STRIPE_OK_COUNT TASK_ARN

### Apply 2

The branch moves to the re-park commit (`enable_database = false`, `desired_count = 0` in `infra/regions/au/env/staging.tfvars`).

From `infra/regions/au`, remove `service_image` from the gitignored local var file:

    sed -i '' '/^service_image/d' env/staging.local.tfvars

    grep -c '^service_image' env/staging.local.tfvars

Expected: `0`.

Run before-each-apply checks against the Task 4 SHA on origin.

Initialize Terraform with the staging backend:

    terraform init -backend-config=backend/staging.hcl -lockfile=readonly

Plan to the saved file outside the repository:

    terraform plan -no-color -var-file=env/staging.tfvars -var-file=env/staging.local.tfvars -out=${PLAN_FILE} -input=false | grep --line-buffered '^Plan:'

Expected plan summary: 0 to add, 0 to change, 18 to destroy. List addresses and actions:

    terraform show -json ${PLAN_FILE} | jq -r '.resource_changes[] | select(.change.actions != ["no-op"]) | "\(.change.actions | join(" ")) \(.address)"'

Expected addresses (each delete):

- `module.rds[0].aws_cloudwatch_metric_alarm.cpu_credit_balance`
- `module.rds[0].aws_cloudwatch_metric_alarm.database_connections`
- `module.rds[0].aws_cloudwatch_metric_alarm.free_storage_space`
- `module.rds[0].aws_cloudwatch_metric_alarm.freeable_memory`
- `module.rds[0].aws_db_instance.this`
- `module.rds[0].aws_db_parameter_group.this`
- `module.rds[0].aws_db_subnet_group.this`
- `module.rds[0].terraform_data.prod_protection`
- `aws_ecs_task_definition.db_ops[0]`
- `aws_iam_role.db_ops_execution[0]`
- `aws_iam_role.db_ops_task[0]`
- `aws_iam_role_policy.db_ops_execution[0]`
- `module.ingress.aws_ecs_cluster.this[0]`
- `module.ingress.aws_ecs_cluster_capacity_providers.this[0]`
- `module.ingress.aws_ecs_service.this[0]`
- `module.ingress.aws_ecs_task_definition.this[0]`
- `module.ingress.aws_iam_role_policy.pull[0]`
- `module.ingress.aws_vpc_security_group_ingress_rule.task_api[0]`

Apply that file:

    terraform apply -input=false ${PLAN_FILE} | grep --line-buffered -E ': (Creating|Still creating|Creation complete|Modifying|Still modifying|Modification complete|Destroying|Still destroying|Destruction complete)|Apply complete' | sed -l -E 's/ \[id=[^]]+\]//'

Delete the plan file:

    rm -f ${PLAN_FILE}

Run a follow-up plan to confirm staging is cleanly parked:

    terraform plan -var-file=env/staging.tfvars -var-file=env/staging.local.tfvars

Expected: `No changes. Your infrastructure matches the configuration.`

Finish by unsetting remaining deployment variables:

    unset DEPLOY_SHA DIGEST RUN_ID

Note: The Stripe webhook endpoint stays configured in the Stripe dashboard. Deliveries while parked fail at the gateway and are harmless, because nothing is stored.

Record the UTC completion time under **Cost clock and evidence** below and calculate the total unpark duration.

### Cost clock and evidence

#### Cost clock

- Apply 1 SHA: `e5d49ab`
- Apply 1 completed (cost anchor): `2026-10-21T05:51Z`
- Apply 2 SHA: `09a9f32`
- Apply 2 completed: `2026-10-21T16:35Z`
- Total unpark window: `10 h 44 min, about USD 0.50 (inside the 24-hour target)`
- Rate: USD 0.0468 per hour.

#### Evidence

- **H0** (owner, 2026-10-21T05:16Z, parked): Stripe dashboard checks all yes; webhook secret put by silent prompt; `whsec_` and `rk_test_` prefix checks yes; AWSCURRENT newer than Apply 0; AWSPREVIOUS present (2 version stages); staging still parked.
- **Pre-checks:**
  - `DEPLOY_SHA` main `5709fa1`; publish and admin-publish success.
  - Digest length 71; scan COMPLETE, 0 critical, 0 high.
  - Both admin origins present, no placeholder.
  - 11 migration tags.
  - SES DKIM, verification and MAIL FROM SUCCESS; sandbox; 1 verified mailbox.
  - Parked before: 0 RDS, 0 clusters.
  - `service_image` count 1 (local gitignored file only). Read-only plan and the saved plan: 18 to add, 0 to change, 0 to destroy, all 18 addresses exact.
  - Apply 1 at `e5d49ab`: 18 added, completed 2026-10-21T05:51Z.
- **One-offs:**
  - `db-bootstrap`: exit 0, one integer.
  - `db-migrate`: exit 0, 11 applied, done applied=11 total=11.
  - `provision-owner`: exit 0, created; provision secret deleted, then not found.
  - `billing-admin settings`: exit 0, printed a tax rate id (value not recorded).
  - `billing-admin plan starter`: exit 0, plan_set.
  - `seed-test-catalogue`: run twice, exit 0, seeded both times. Dashboard: 7 products with lookup_key metadata, each lookup key on exactly one active price.
  - `mode self_serve`: exit 0, none.
- **Running-task check:** services-stable; digest matches; all four env names present (ADMIN_ORIGIN, BILLING_SECRET_ARN, MAIL_FROM_ADDRESS, SES_CONFIGURATION_SET); the task started after the H0 secret put.
- **S1:** the eight keys; none; can view and manage.
- **S2:** 402 / 401 / 200.
- **S10a:** yes, yes, yes.
- **S3:** 30-day trial with GST included; "Payment received…" shown once.
- **S4:** checkout.session.completed processed, no error code; customer.subscription.created and invoice.paid ignored. Key sets exact. Every delivery 2xx. Status ok, starter, quantity 1. Trial ends in 29 full days (about 30).
- **S10b:** yes, yes.
- **S5 (run):** invoice.payment_failed and customer.subscription.updated processed, no error code; state retrying.
- **S10c:** yes.
- **S5, continued:** Open invoice paid in the Portal; invoice.paid processed; state ok.
- **S6:** 200 / 200.
- **S7:** status steady and equal after the replay (yes); forged signature 400, with exactly one 400 request line; webhook path on the api hostname 404; duplicate Checkout 409.
- **S8:** Portal link true; Portal allows update card, invoices, cancel at period end only, no plan switching (yes x4).
- **S9:** customer.subscription.deleted processed; read_only, 402, Checkout still offered (true).
- **S10d:** yes, yes.
- **S11:** 19 Stripe calls, all ok, 0 failed; floor 12.
- **S12:** log pulls 0 failed / 0 empty (service and access). Positive controls: 10 webhook lines, 2 billing_write_blocked (= the S2 and S9 402s), 110 access lines. Every privacy count 0/0 (service/access): owner email, proof email, proof name, both slugs, 4 codes, 5 access tokens and 5 refresh tokens, Bearer, at-sign, stripe.com, card numbers, and all 15 prefixes.
- **Sign-in start count:** 6 starts used (cap raised from 5 to 6 for the run by owner decision, keeping at most 5 per rolling 60 minutes).
- **Spot interruptions:** none.
- **S5 status:** recorded as run.
- **Deviations:**
  1. Sign-in start cap raised from 5 to 6 for the run by owner decision, keeping at most 5 per rolling 60 minutes; 6 starts used. Two browser starts were wasted: a mistyped address (SES MessageRejected, 503) and a malformed code (400, not 8 digits).
  2. S5: "End trial now" is not in the dashboard UI. The trial was ended in the Stripe Workbench shell with `--trial-end=now --payment-behavior=allow_incomplete`. Without that flag the update fails on the decline and is rolled back.
  3. S5 recovery: the Portal session for paying the open invoice was opened from the proof shell through `POST /v1/billing/portal` (200), because the admin session had expired.
  4. S3: Checkout autofilled the owner's real name, email and a postcode instead of the synthetic P5 values. None of them is in any log (at-sign count 0/0). The test-mode customer will be edited or deleted in test mode after the run. The test-mode customer was deleted in the Stripe dashboard after the run.
- **Apply 2:**
  - Apply 2 at `09a9f32`. `service_image` count 0 in the local file.
  - Saved plan: 0 to add, 0 to change, 18 to destroy; the same 18 addresses as Apply 1, all deletes.
  - Applied: 0 added, 0 changed, 18 destroyed; completed 2026-10-21T16:35Z. Plan file deleted.
  - Follow-up plan: no changes.
  - Read-only after: 0 RDS instances, 0 ECS clusters. The billing secret and the SES domain identity remain.

#### Findings from the Stripe billing proof run

1. Admin: `sign-in.tsx` treats the sign-in start as failed unless the reply is 200, but the API answers 204, so "Send code" always looks failed although the code is sent.
2. Admin: after sign-in, billing status is not fetched when a community is already remembered in sessionStorage. The page shows "Billing status unavailable" with no Manage billing button until a reload.
3. The editor's chat input sometimes sends a command to a different shell than the proof shell. Type commands that use held values directly into the proof shell.
4. "End trial now" is not in the Stripe dashboard UI. End the trial from the Stripe Workbench shell with `--trial-end=now --payment-behavior=allow_incomplete`; without that flag the update fails on the decline card and is rolled back.
5. Browser autofill in Checkout replaced the synthetic P5 details with the owner's own. Check every Checkout field before paying, or use a browser profile without autofill. The test-mode customer was deleted after the run.
6. Two browser sign-in starts were spent on a mistyped address (SES MessageRejected, answered 503) and a malformed code (400). The cap was raised to 6 starts for the run by owner decision, keeping at most 5 per rolling hour.
7. `modules/core/people/domain/boundaries.test.ts` and `modules/core/access/domain/boundaries.test.ts` read every file in `infra/regions/au/env/`, including the gitignored `staging.local.tfvars`, so they fail in a checkout whose local file holds `service_image`. This predates the chunk.

## Ops console proof

This section is the operator path for the ops console proof on staging (`docs/specs/2026-10-27-ops-console-proof.md`). The human owner runs every apply, ECS one-off, secret step, browser step, and held-value command. The owner's assistant is read-only. Nothing in an agent task calls AWS.

### General rules

The opening paragraph of **Staging proof run** and **Stripe billing proof -> General rules** applies: the owner applies, the assistant is read-only, and a failed proof or a second failure on one step is a stop and a re-park.

Stop after any failed proof, or after a second failure on the same step (AGENTS.md section 12). Then re-park before further attempts. The 24-hour target and 48-hour hard stop are measured from Apply 1 completion to the start of the re-park apply; the owner runs the re-park at that hard stop even if proofs remain.

Apply 1 starts only when the owner can run O1-O13 in one sitting of about 3-6 hours.

Shell variables and placeholders only. Never paste an account id, ARN, hostname, email address, OTP code, token, slug, cookie, credential id, or IP address into evidence. Say "the api hostname", "the auth hostname", and "the ops hostname". Values that come from AWS at run time are held in shell variables and never recorded. In zsh write `${VAR}:text`, not `$VAR:text`. Do not put an inline `#` comment inside a command string. One pasteable command per indented block. Evidence rules: counts, statuses, key sets, lengths, and yes/no facts only.

- A Spot interruption is not a failure; rerun that step once.
- Stream-scoped `get-log-events` calls for one-offs are exempt from `--start-time`, because each stream is unique to its task. Every `filter-log-events` call carries `--start-time`.
- Before any command that uses a held value, run `setopt pipefail`.
- One-offs never overlap. Every `provision-owner`, Grant, Recover and Revoke starts with **Check the name is free** and ends with **Delete and verify** plus the poll.
- **Shell loss.** If the proof shell is lost before O13, the held values are gone. Stop the proofs and re-park. Record O13 as "not countable for the lost values", which is a finding. Do not reconstruct a value from memory.
- **Proof shell.** Run the proof shell in a standalone terminal app, not in an editor's terminal panel. In the first run the editor's panel lost the shell three times.
- **8-hour limit.** A proof that starts more than 8 hours after a browser's last sign-in begins with a fresh sign-in in that browser.
- Arrays are iterated as unquoted `${ARRAY}`.
- New lines write the at-sign as `$'\x40'`.
- Millisecond timestamps use `$(( $(date +%s) * 1000 ))`.

### Shell variables

Hold these in the shell. Never record their values.

| Variable                     | Meaning                                                                                          |
| :--------------------------- | :----------------------------------------------------------------------------------------------- |
| `${AWS_PROFILE}`             | Apply and one-off profile (default `ch-admin`)                                                   |
| `${ZONE_NAME}`               | Apex hosted zone name from `staging_zone_id`                                                     |
| `${OPS_HOST}`                | Ops hostname (`ops.au.${ZONE_NAME}`)                                                             |
| `${API_HOST}`                | Tenant API hostname (`au.api.${ZONE_NAME}`)                                                      |
| `${DEPLOY_SHA}`              | Commit SHA of latest `main` containing `fd59b1e`                                                 |
| `${DIGEST}`                  | ECR image digest for `${DEPLOY_SHA}` (never recorded)                                            |
| `${RUN_ID}`                  | GitHub Actions run id for the publish workflow run                                               |
| `${PROVISION_SECRET_NAME}`   | The one fixed secret name (`${name}-provision-owner`)                                            |
| `${SECRETS_KEY_ARN}`         | KMS customer-managed key ARN for Secrets Manager encryption                                      |
| `${DB_INSTANCE_ID}`          | RDS database instance identifier (`ch-staging-postgres`)                                         |
| `${CLUSTER}`                 | ECS cluster name for staging (`ch-staging`)                                                      |
| `${SERVICE}`                 | ECS service name for staging (`ch-staging`)                                                      |
| `${SERVICE_TASK_DEFINITION}` | Service task definition family (`ch-staging`)                                                    |
| `${OPS_TASK_DEFINITION}`     | Ops task definition family (`ch-staging-db-ops`)                                                 |
| `${SUBNET}`                  | Staging public subnet id (from Terraform / describe; never recorded)                             |
| `${TASK_SECURITY_GROUP}`     | Task security group id (from Terraform / describe; never recorded)                               |
| `${TASK_ARN}`                | ECS task ARN for running one-off tasks (never recorded)                                          |
| `${LOG_GROUP}`               | Service log group `/community-hub/ch-staging/service` (streams use prefixes `service`, `db-ops`) |
| `${OPS_ACCESS_LOG_GROUP}`    | Ops access log group `/community-hub/ch-staging/ops-access`                                      |
| `${API_ACCESS_LOG_GROUP}`    | API access log group `/community-hub/ch-staging/api-access`                                      |
| `${PLAN_FILE}`               | Saved plan file path outside the repository (never committed; deleted after apply)               |
| `${HELD_EMAIL}`              | Verified operator email entered at a silent prompt (never recorded)                              |
| `${LOCAL_PART}`              | Local part of verified operator email (`${HELD_EMAIL%%$'\x40'*}`)                                |
| `${HELD_ORG_SLUG}`           | Organisation synthetic slug (`proof-$(openssl rand -hex 4)`)                                     |
| `${HELD_COMMUNITY_SLUG}`     | Community synthetic slug (`proof-$(openssl rand -hex 4)`)                                        |
| `${HELD_ENROLMENT_CODES}`    | zsh array of generated enrolment codes                                                           |
| `${HELD_EMAIL_CODES}`        | zsh array of email codes read from mailbox                                                       |
| `${EMAIL_CODE_TIMES}`        | zsh array of epoch seconds when email codes were requested                                       |
| `${ASSETS}`                  | zsh array of static asset paths extracted from ops console `index.html`                          |
| `${PRIVACY_START_MS}`        | Privacy window start in epoch milliseconds (set before one-offs; never recorded)                 |
| `${PROOF_START_MS}`          | Proof window start in epoch milliseconds (set before O1; never recorded)                         |
| `${O7_START_MS}`             | O7 reload window start in epoch milliseconds (never recorded)                                    |
| `${O7_END_MS}`               | O7 reload window end in epoch milliseconds (never recorded)                                      |
| `${PROOF_END_MS}`            | Proof window end in epoch milliseconds (set in **O13**; never recorded)                          |
| `${HARD_STOP_UTC}`           | Apply 1 completion plus 48 hours                                                                 |

Initialize shell tracking variables:

    setopt pipefail

    HELD_ENROLMENT_CODES=()

    HELD_EMAIL_CODES=()

    EMAIL_CODE_TIMES=()

    HELD_ORG_SLUG="proof-$(openssl rand -hex 4)"

    HELD_COMMUNITY_SLUG="proof-$(openssl rand -hex 4)"

Prompt for the verified operator email address in lowercase without echo. Type the prompt and commands that use the variable directly into one standalone terminal; do not click an editor's Run button while a prompt is waiting:

    read -rs "HELD_EMAIL?Verified operator email: "

    print

Every held variable stays set until the final `unset` in **O13**.

### Before the unpark

The owner verifies these conditions while staging is parked. Answer yes/no for each item. Stop if any answer is no.

1. **C5:** Two authenticators from different providers are available. If (b) is a security key, it supports discoverable credentials and has a PIN set. Record the generic kind of each, for example "Mac passkey store" or "FIDO2 key" (yes/no).
2. **C6:** A Chrome profile with no extensions exists (yes/no).
3. Neither authenticator holds a passkey for the ops site (yes/no).
4. **Universal Clipboard:** Disabled for the run in macOS System Settings -> General -> AirDrop & Handoff, so the clipboard does not reach a paired phone (yes/no).

### Pre-checks

Hold `${DEPLOY_SHA}` as the latest `main` commit that contains `fd59b1e` (`ops-console-ui` merge):

    git fetch origin

    DEPLOY_SHA=$(git rev-parse origin/main)

    git merge-base --is-ancestor fd59b1e ${DEPLOY_SHA} && print ok

Expected: `ok`.

Run pre-checks (assistant and owner; any failure is a stop before spend):

1. Branch ancestors (assistant): confirm branch contains origin/main and `${DEPLOY_SHA}`:

       git merge-base --is-ancestor origin/main HEAD && git merge-base --is-ancestor ${DEPLOY_SHA} HEAD && print ok

   Expected: `ok`. The branch must contain `origin/main`, with linear history, and no pushed commit is rewritten. If a rewrite would be needed, stop and ask the owner.

2. Infrastructure unchanged (assistant): confirm `infra/` has no commit between `57b2d3d` and `${DEPLOY_SHA}`:

       git log --oneline 57b2d3d..${DEPLOY_SHA} -- infra/

   Expected: prints nothing.

3. Publish job conclusion (assistant; record conclusion only):

       RUN_ID=$(gh run list --commit ${DEPLOY_SHA} --workflow ci.yml --json databaseId --jq '.[0].databaseId')

       gh run view ${RUN_ID} --json jobs --jq '.jobs[] | select(.name=="publish") | {name,conclusion}'

   Expected: `publish` is `success`.

4. Image digest (assistant; record digest length only, never the registry host):

       DIGEST=$(aws ecr describe-images --profile ${AWS_PROFILE} --region ap-southeast-2 --repository-name ch-staging/service --image-ids imageTag=${DEPLOY_SHA} --query 'imageDetails[0].imageDigest' --output text)

       print ${#DIGEST}

   Expected: `71`.

5. Scan status and CRITICAL count (assistant):

       aws ecr describe-image-scan-findings --profile ${AWS_PROFILE} --region ap-southeast-2 --repository-name ch-staging/service --image-id imageTag=${DEPLOY_SHA} --query '{status:imageScanStatus.status,critical:imageScanFindings.findingSeverityCounts.CRITICAL || `0`}' --output json

   Expected: `COMPLETE` and `0` critical findings.

6. Migration journal tags at `${DEPLOY_SHA}` (assistant; expect the 13 tags `0000_schemas` to `0012_polite_bloodstrike` in journal order):

       git show ${DEPLOY_SHA}:packages/db/drizzle/meta/_journal.json | jq -r '.entries[].tag'

7. SES domain checks (assistant, read-only, no address):

       aws sesv2 get-email-identity --profile ${AWS_PROFILE} --region ap-southeast-2 --email-identity "mail.${ZONE_NAME}" --query '{Identity:VerificationStatus,Dkim:DkimAttributes.Status}' --output json

       aws sesv2 get-email-identity --profile ${AWS_PROFILE} --region ap-southeast-2 --email-identity "mail.${ZONE_NAME}" --query 'MailFromAttributes.MailFromDomainStatus' --output text

       aws sesv2 get-account --profile ${AWS_PROFILE} --region ap-southeast-2 --query 'ProductionAccessEnabled' --output text

   Expected: domain identity and DKIM status `SUCCESS`, MAIL FROM domain status `SUCCESS`, production access `False` (sandbox).

8. SES operator email verification status (owner, own shell):

       aws sesv2 get-email-identity --profile ${AWS_PROFILE} --region ap-southeast-2 --email-identity "${HELD_EMAIL}" --query 'VerificationStatus' --output text

   Expected: `SUCCESS`. The address is never shown to the assistant.

9. Confirm staging is still parked (assistant; read-only counts):

       aws rds describe-db-instances --profile ${AWS_PROFILE} --region ap-southeast-2 --query 'length(DBInstances)' --output text

       aws ecs list-clusters --profile ${AWS_PROFILE} --region ap-southeast-2 --query 'length(clusterArns)' --output text

   Expected: `0` for both.

10. Write `service_image` line into `staging.local.tfvars`:
    From `infra/regions/au`, the owner writes the `service_image` line into `env/staging.local.tfvars` using the block in **SES sign-in proof -> Apply 1**, and confirms the count check prints 1:

        grep -c '^service_image' env/staging.local.tfvars

    Expected: `1`.

11. Read-only plan without the lock, compared with the 18 addresses (assistant):
    From `infra/regions/au` on the pushed Task 2 SHA, after the owner has written the `service_image` line:

        terraform init -backend-config=backend/staging.hcl -lockfile=readonly

        terraform plan -lock=false -no-color -var-file=env/staging.tfvars -var-file=env/staging.local.tfvars -out=${PLAN_FILE} -input=false | grep --line-buffered '^Plan:'

    Expected: `Plan: 18 to add, 0 to change, 0 to destroy.`

    List addresses from the plan:

        terraform show -json ${PLAN_FILE} | jq -r '.resource_changes[] | select(.change.actions != ["no-op"]) | "\(.change.actions | join(" ")) \(.address)"'

    Confirm all 18 addresses match the expected list in **Apply 1** below.

        rm -f ${PLAN_FILE}

Stop if any pre-check fails. Push the Task 2 commit after the reviewer accepts both Task 1 and Task 2.

### Apply 1

The branch moves to the unpark commit (`enable_database = true`, `desired_count = 1` in `infra/regions/au/env/staging.tfvars`). The `service_image` line in `staging.local.tfvars` is reused from **Pre-checks**.

Run before-each-apply checks against the Task 2 SHA on origin.

Initialize Terraform with the staging backend:

    terraform init -backend-config=backend/staging.hcl -lockfile=readonly

Plan to the saved file outside the repository:

    terraform plan -no-color -var-file=env/staging.tfvars -var-file=env/staging.local.tfvars -out=${PLAN_FILE} -input=false | grep --line-buffered '^Plan:'

Expected plan summary: exactly 18 to add, 0 to change, 0 to destroy. List addresses and actions:

    terraform show -json ${PLAN_FILE} | jq -r '.resource_changes[] | select(.change.actions != ["no-op"]) | "\(.change.actions | join(" ")) \(.address)"'

Expected addresses:

- `module.rds[0].aws_cloudwatch_metric_alarm.cpu_credit_balance` (create)
- `module.rds[0].aws_cloudwatch_metric_alarm.database_connections` (create)
- `module.rds[0].aws_cloudwatch_metric_alarm.free_storage_space` (create)
- `module.rds[0].aws_cloudwatch_metric_alarm.freeable_memory` (create)
- `module.rds[0].aws_db_instance.this` (create)
- `module.rds[0].aws_db_parameter_group.this` (create)
- `module.rds[0].aws_db_subnet_group.this` (create)
- `module.rds[0].terraform_data.prod_protection` (create)
- `aws_ecs_task_definition.db_ops[0]` (create)
- `aws_iam_role.db_ops_execution[0]` (create)
- `aws_iam_role.db_ops_task[0]` (create)
- `aws_iam_role_policy.db_ops_execution[0]` (create)
- `module.ingress.aws_ecs_cluster.this[0]` (create)
- `module.ingress.aws_ecs_cluster_capacity_providers.this[0]` (create)
- `module.ingress.aws_ecs_service.this[0]` (create)
- `module.ingress.aws_ecs_task_definition.this[0]` (create)
- `module.ingress.aws_iam_role_policy.pull[0]` (create)
- `module.ingress.aws_vpc_security_group_ingress_rule.task_api[0]` (create)

Any other address is a stop before apply.

Apply that file:

    terraform apply -input=false ${PLAN_FILE} | grep --line-buffered -E ': (Creating|Still creating|Creation complete|Modifying|Still modifying|Modification complete|Destroying|Still destroying|Destruction complete)|Apply complete' | sed -l -E 's/ \[id=[^]]+\]//'

Record the UTC completion time under **Cost clock and evidence** below. The 24-hour target and 48-hour hard stop start at this instant. Rate: USD 0.0468 per hour.

Delete the plan file:

    rm -f ${PLAN_FILE}

Set the privacy window start timestamp in epoch milliseconds:

    PRIVACY_START_MS=$(( $(date +%s) * 1000 ))

Wait until the RDS instance is available:

    aws rds describe-db-instances --profile ${AWS_PROFILE} --db-instance-identifier ${DB_INSTANCE_ID} --query 'DBInstances[0].DBInstanceStatus' --output text

Expected: `available`.

### One-offs

Run the one-off tasks in order on the freshly unparked database.

Run `db-bootstrap`:

    TASK_ARN=$(aws ecs run-task --profile ${AWS_PROFILE} --cluster ${CLUSTER} --task-definition ${OPS_TASK_DEFINITION} --launch-type FARGATE --network-configuration "awsvpcConfiguration={subnets=[${SUBNET}],securityGroups=[${TASK_SECURITY_GROUP}],assignPublicIp=ENABLED}" --overrides '{"containerOverrides":[{"name":"db-ops","command":["node","/app/db-bootstrap.js"]}]}' --query 'tasks[0].taskArn' --output text)

Wait for `db-bootstrap` to stop and read the exit code:

    aws ecs wait tasks-stopped --profile ${AWS_PROFILE} --cluster ${CLUSTER} --tasks ${TASK_ARN}

    aws ecs describe-tasks --profile ${AWS_PROFILE} --cluster ${CLUSTER} --tasks ${TASK_ARN} --query 'tasks[0].[containers[0].exitCode,stoppedReason]' --output text

    aws logs get-log-events --profile ${AWS_PROFILE} --log-group-name ${LOG_GROUP} --log-stream-name "db-ops/db-ops/${TASK_ARN##*/}" --query 'events[].message' --output text | tr '\t' '\n'

Expected: exit 0, stdout exactly one integer (`max_connections`), stderr empty.

Run `db-migrate`:

    TASK_ARN=$(aws ecs run-task --profile ${AWS_PROFILE} --cluster ${CLUSTER} --task-definition ${OPS_TASK_DEFINITION} --launch-type FARGATE --network-configuration "awsvpcConfiguration={subnets=[${SUBNET}],securityGroups=[${TASK_SECURITY_GROUP}],assignPublicIp=ENABLED}" --overrides '{"containerOverrides":[{"name":"db-ops","command":["node","/app/db-migrate.js"]}]}' --query 'tasks[0].taskArn' --output text)

Wait for `db-migrate` to stop and read the exit code:

    aws ecs wait tasks-stopped --profile ${AWS_PROFILE} --cluster ${CLUSTER} --tasks ${TASK_ARN}

    aws ecs describe-tasks --profile ${AWS_PROFILE} --cluster ${CLUSTER} --tasks ${TASK_ARN} --query 'tasks[0].[containers[0].exitCode,stoppedReason]' --output text

    aws logs get-log-events --profile ${AWS_PROFILE} --log-group-name ${LOG_GROUP} --log-stream-name "db-ops/db-ops/${TASK_ARN##*/}" --query 'events[].message' --output text | tr '\t' '\n'

Expected: exit 0, stdout 13 `applied <tag>` lines for 0000-0012 in journal order, then `done applied=13 total=13`, with stderr empty.

Provision the first owner following the **Provision the first owner** procedure, with these deviations:

- **Check the name is free** runs before Create;
- **Create** uses `${HELD_ORG_SLUG}`, `${HELD_COMMUNITY_SLUG}` and `${HELD_EMAIL}` instead of prompts;
- closing `unset` is skipped for held values;
- a failed `create-secret` is a stop.

Confirm secret name is free:

    print -r -- "$(aws secretsmanager describe-secret --profile ${AWS_PROFILE} --secret-id ${PROVISION_SECRET_NAME} 2>&1 >/dev/null)" | grep -c ResourceNotFoundException

Expected: `1` means the name is free.

Create the provision secret:

    jq -n --arg o "${HELD_ORG_SLUG}" --arg c "${HELD_COMMUNITY_SLUG}" --arg e "${HELD_EMAIL}" \
      '{organisationSlug: $o, communitySlug: $c, email: $e}' \
      | aws secretsmanager create-secret --profile ${AWS_PROFILE} \
        --name ${PROVISION_SECRET_NAME} --kms-key-id ${SECRETS_KEY_ARN} \
        --secret-string file:///dev/stdin >/dev/null

Run `provision-owner.js`:

    PROVISION_SECRET_ARN=$(aws secretsmanager describe-secret --profile ${AWS_PROFILE} \
      --secret-id ${PROVISION_SECRET_NAME} --query 'ARN' --output text)

    TASK_ARN=$(aws ecs run-task \
      --profile ${AWS_PROFILE} \
      --cluster ${CLUSTER} \
      --task-definition ${SERVICE_TASK_DEFINITION} \
      --launch-type FARGATE \
      --network-configuration "awsvpcConfiguration={subnets=[${SUBNET}],securityGroups=[${TASK_SECURITY_GROUP}],assignPublicIp=ENABLED}" \
      --overrides "{\"containerOverrides\":[{\"name\":\"service\",\"command\":[\"node\",\"/app/provision-owner.js\"],\"environment\":[{\"name\":\"PROVISION_SECRET_ARN\",\"value\":\"${PROVISION_SECRET_ARN}\"}]}]}" \
      --query 'tasks[0].taskArn' --output text)

    aws ecs wait tasks-stopped --profile ${AWS_PROFILE} --cluster ${CLUSTER} --tasks ${TASK_ARN}

    aws ecs describe-tasks --profile ${AWS_PROFILE} --cluster ${CLUSTER} --tasks ${TASK_ARN} --query 'tasks[0].[containers[0].exitCode,stoppedReason]' --output text

    aws logs get-log-events --profile ${AWS_PROFILE} --log-group-name ${LOG_GROUP} --log-stream-name "service/service/${TASK_ARN##*/}" --query 'events[].message' --output text | tr '\t' '\n'

Expected: exit 0, stdout `created`, stderr empty. `already_bootstrapped` is a stop (deviation 3). Any other result or exit means: read **Provision the first owner -> Results**, then still run Delete and verify plus the poll, then stop.

Delete and verify secret:

    aws secretsmanager delete-secret --profile ${AWS_PROFILE} \
      --secret-id ${PROVISION_SECRET_NAME} --force-delete-without-recovery >/dev/null

    repeat 12; do gone=$(print -r -- "$(aws secretsmanager describe-secret --profile ${AWS_PROFILE} --secret-id ${PROVISION_SECRET_NAME} 2>&1 >/dev/null)" | grep -c ResourceNotFoundException); (( gone == 1 )) && break; sleep 5; done; print ${gone}

    unset PROVISION_SECRET_ARN TASK_ARN gone

Expected: `1` means deletion is confirmed.

### Running-task check

The assistant runs these checks with no session:

Wait until the ECS service is stable:

    aws ecs wait services-stable --profile ${AWS_PROFILE} --cluster ${CLUSTER} --services ${SERVICE}

Check that the running task's image digest matches the pre-checked digest:

    SERVICE_TASK_ARN=$(aws ecs list-tasks --profile ${AWS_PROFILE} --cluster ${CLUSTER} --service-name ${SERVICE} --desired-status RUNNING --query 'taskArns[0]' --output text)

    aws ecs describe-tasks --profile ${AWS_PROFILE} --cluster ${CLUSTER} --tasks "${SERVICE_TASK_ARN}" --query 'tasks[0].containers[0].imageDigest' --output text

Expected: equals the pre-checked digest.

Check container environment variable names:

    TASK_DEF_ARN=$(aws ecs describe-services --profile ${AWS_PROFILE} --cluster ${CLUSTER} --services ${SERVICE} --query 'services[0].taskDefinition' --output text)

    aws ecs describe-task-definition --profile ${AWS_PROFILE} --task-definition "${TASK_DEF_ARN}" --query 'taskDefinition.containerDefinitions[?name==`service`].environment[].name' --output text

Expected: output includes `OPS_HOSTNAME`, `MAIL_FROM_ADDRESS` and `SES_CONFIGURATION_SET` (names only; other names are expected too). `OPS_STATIC_DIR` is set by the Dockerfile `ENV`, not the task definition, so O1 proves it.

Never run an unqualified describe, because that prints values.

Unset helper variables:

    unset SERVICE_TASK_ARN TASK_DEF_ARN

### Grant, Recover and Revoke

Each procedure follows `ops-operator.md`, with these deviations. `ops-operator.md` itself is not edited:

- **The address:** before each **Create**, `OPERATOR_EMAIL=${HELD_EMAIL}` replaces the `read -rs` prompt;
- **The role:** Grant and Recover set `ROLE_KEYS=platform_admin` in place of the `ROLE_KEYS` prompt;
- **The code:** Grant and Recover run `ENROLMENT_CODE=$(python3 -c 'import base64,os;print(base64.b32encode(os.urandom(20)).decode())')` followed by `HELD_ENROLMENT_CODES+=("${ENROLMENT_CODE}")`. The `print` line is skipped (delivered via clipboard in **Email codes and the clipboard**);
- **Create's closing unset:** runs as written. It clears only the runbook's own variables; the held values are separate;
- **Failure paths:** a failed `create-secret` is a stop. Any other result or exit means: read `ops-operator.md` **Results**, then still run Delete and verify plus the poll, then stop;
- **Expected results:** Grant prints `granted`, Recover prints `recovered`, Revoke prints `revoked`. Each is followed by Delete and verify plus the poll.

Execute Grant now (before Proofs O1-O12):

1. Confirm secret name is free:

       print -r -- "$(aws secretsmanager describe-secret --profile ${AWS_PROFILE} --secret-id ${PROVISION_SECRET_NAME} 2>&1 >/dev/null)" | grep -c ResourceNotFoundException

   Expected: `1` means the name is free.

2. Generate enrolment code and save to `${HELD_ENROLMENT_CODES}`:

       ENROLMENT_CODE=$(python3 -c 'import base64,os;print(base64.b32encode(os.urandom(20)).decode())')

       HELD_ENROLMENT_CODES+=("${ENROLMENT_CODE}")

3. Create secret (a failed `create-secret` is a stop):

       OPERATOR_EMAIL=${HELD_EMAIL}

       ROLE_KEYS=platform_admin

       jq -n --arg a grant --arg e "${OPERATOR_EMAIL}" --arg r "${ROLE_KEYS}" --arg c "${ENROLMENT_CODE}" \
         '{opsOperator: {action: $a, email: $e, roleKeys: ($r | gsub("\\s"; "") | split(",")), enrolmentCode: $c}}' \
         | aws secretsmanager create-secret --profile ${AWS_PROFILE} \
           --name ${PROVISION_SECRET_NAME} --kms-key-id ${SECRETS_KEY_ARN} \
           --secret-string file:///dev/stdin >/dev/null

       unset OPERATOR_EMAIL ROLE_KEYS ENROLMENT_CODE

4. Run `ops-operator.js`:

       PROVISION_SECRET_ARN=$(aws secretsmanager describe-secret --profile ${AWS_PROFILE} \
         --secret-id ${PROVISION_SECRET_NAME} --query 'ARN' --output text)

       TASK_ARN=$(aws ecs run-task \
         --profile ${AWS_PROFILE} \
         --cluster ${CLUSTER} \
         --task-definition ${SERVICE_TASK_DEFINITION} \
         --launch-type FARGATE \
         --network-configuration "awsvpcConfiguration={subnets=[${SUBNET}],securityGroups=[${TASK_SECURITY_GROUP}],assignPublicIp=ENABLED}" \
         --overrides "{\"containerOverrides\":[{\"name\":\"service\",\"command\":[\"node\",\"/app/ops-operator.js\"],\"environment\":[{\"name\":\"PROVISION_SECRET_ARN\",\"value\":\"${PROVISION_SECRET_ARN}\"}]}]}" \
         --query 'tasks[0].taskArn' --output text)

       aws ecs wait tasks-stopped --profile ${AWS_PROFILE} --cluster ${CLUSTER} --tasks ${TASK_ARN}

       aws ecs describe-tasks --profile ${AWS_PROFILE} --cluster ${CLUSTER} --tasks ${TASK_ARN} \
         --query 'tasks[0].[containers[0].exitCode,stoppedReason]' --output text

       aws logs get-log-events --profile ${AWS_PROFILE} --log-group-name ${LOG_GROUP} \
         --log-stream-name "service/service/${TASK_ARN##*/}" --query 'events[].message' --output text | tr '\t' '\n'

   Expected: exit 0, stdout `granted`, stderr empty. Any other result or exit means: read `ops-operator.md` **Results**, then still run Delete and verify plus the poll, then stop.

5. Delete and verify:

       aws secretsmanager delete-secret --profile ${AWS_PROFILE} \
         --secret-id ${PROVISION_SECRET_NAME} --force-delete-without-recovery >/dev/null

       repeat 12; do gone=$(print -r -- "$(aws secretsmanager describe-secret --profile ${AWS_PROFILE} --secret-id ${PROVISION_SECRET_NAME} 2>&1 >/dev/null)" | grep -c ResourceNotFoundException); (( gone == 1 )) && break; sleep 5; done; print ${gone}

       unset PROVISION_SECRET_ARN TASK_ARN gone

   Expected: `1` means deletion is confirmed.

Recover and Revoke are run at O10 and O11 with the same structure.

### Email codes and the clipboard

Used in O3 and O10.

1. **Email code budget (C10):** Run this before submitting step 1 in the browser:

       now=$(date +%s); n=0; for t in ${EMAIL_CODE_TIMES}; do (( now - t < 3600 )) && n=$(( n + 1 )); done; print ${n}

   If it prints 3 or more, stop and wait. A new code would be the fourth within the hour. Otherwise record the timestamp:

       EMAIL_CODE_TIMES+=(${now})

2. **The email code:** The owner reads it from the mailbox, enters it at a silent prompt, and stores it in `${HELD_EMAIL_CODES}`:

       read -rs "CODE?Email code: "

       print

       HELD_EMAIL_CODES+=("${CODE}")

       unset CODE

3. **The enrolment code:** Copy to clipboard without displaying, paste into the field, then immediately clear the clipboard:

       print -rn -- "${HELD_ENROLMENT_CODES[-1]}" | pbcopy

   Paste the code into the form field, then clear the clipboard immediately:

       pbcopy < /dev/null

4. **The 15-minute limit (C11):** Steps 2-4 of each enrolment ceremony finish within 15 minutes of verifying the codes.

### Proofs O1–O12

Before O1, set the proof window start timestamp in epoch milliseconds:

    PROOF_START_MS=$(( $(date +%s) * 1000 ))

#### O1: Static files, headers and host checks (assistant, read-only)

Run with no session, using `curl -sS --path-as-is -o /dev/null -D - -w '%{http_code}\n'`. Record status codes and `grep -c -i` header counts only:

1. Ops host root:

       curl -sS --path-as-is -o /dev/null -w '%{http_code}\n' "https://${OPS_HOST}/"

   Expected: `200`.

   Save the header block into a variable (never print the header block itself):

       HEADERS=$(curl -sS --path-as-is -D - -o /dev/null "https://${OPS_HOST}/")

   Check each header on the saved header block (each expected to print 1):

       print -r -- "${HEADERS}" | grep -c -i "^content-security-policy:.*script-src 'self'"

       print -r -- "${HEADERS}" | grep -c -i '^cross-origin-opener-policy:'

       print -r -- "${HEADERS}" | grep -c -i '^x-content-type-options:'

       print -r -- "${HEADERS}" | grep -c -i '^referrer-policy: same-origin'

       print -r -- "${HEADERS}" | grep -c -i '^strict-transport-security:'

       print -r -- "${HEADERS}" | grep -c -i '^cache-control:.*no-cache'

       unset HEADERS

2. Asset paths from `index.html`:

   Extract every `/assets/…` path from the `index.html` body fetched once into `${ASSETS}` (never printed):

       ASSETS=($(curl -sS "https://${OPS_HOST}/" | grep -o -E '/assets/[A-Za-z0-9_.-]+' | sort -u))

   For each asset path, print only the status code and a count of `cache-control:.*immutable`:

       for ASSET_PATH in ${ASSETS}; do
         curl -sS --path-as-is -o /dev/null -w '%{http_code}\n' "https://${OPS_HOST}${ASSET_PATH}"
         curl -sS --path-as-is -D - -o /dev/null "https://${OPS_HOST}${ASSET_PATH}" | grep -c -i '^cache-control:.*immutable'
       done

   Expected: for each asset path, status `200` and count `1`.

3. Prohibited static routes answer 404:

       curl -sS --path-as-is -o /dev/null -w '%{http_code}\n' "https://${OPS_HOST}/index.html"

       curl -sS --path-as-is -o /dev/null -w '%{http_code}\n' "https://${OPS_HOST}/favicon.ico"

       curl -sS --path-as-is -o /dev/null -w '%{http_code}\n' "https://${OPS_HOST}/assets/../index.html"

   Expected: `404` for each.

4. Unauthenticated ops route answers 401 on ops host:

       curl -sS --path-as-is -o /dev/null -w '%{http_code}\n' "https://${OPS_HOST}/v1/ops/me"

   Expected: `401`.

5. Ops paths on API host answer 404:

       curl -sS --path-as-is -o /dev/null -w '%{http_code}\n' "https://${API_HOST}/"

       curl -sS --path-as-is -o /dev/null -w '%{http_code}\n' "https://${API_HOST}/v1/ops/me"

   Expected: `404` for each.

6. Tenant route on ops host answers 404:

       curl -sS --path-as-is -o /dev/null -w '%{http_code}\n' -X POST "https://${OPS_HOST}/v1/access/grants/list" -H 'content-type: application/json' -d '{"communitySlug":"proof"}'

   Expected: `404`.

#### O2: CSP in the browser (owner)

1. Open clean Chrome profile with DevTools open on Console tab. Navigate to `https://${OPS_HOST}/#/sign-in`, enrolment step 1 (`https://${OPS_HOST}/#/enrol`), and directory (at O5). Zero console messages containing `Content Security Policy` or `Refused to` (yes/no).
2. Open Safari with Web Inspector open on Console tab. Visit sign-in and enrolment step 1 (the directory is checked in Safari at O6). Zero console messages containing `Content Security Policy` or `Refused to` (yes/no).

#### O3: Enrolment (owner, Chrome)

1. Copy console URL to clipboard without displaying:

       print -rn -- "https://${OPS_HOST}/" | pbcopy

   Paste into browser URL bar and navigate to `https://${OPS_HOST}/`. Click "First time? Enrol with your codes".

2. Step 1 ("Enrol"): Heading displays "Enrol" and message displays "Keep this tab open and finish enrolment here." (yes/no).
3. Run email code budget check in shell (**Email codes and the clipboard**). Copy verified operator email to clipboard without displaying:

       print -rn -- "${HELD_EMAIL}" | pbcopy

   Paste into "Email" field, then clear clipboard immediately:

       pbcopy < /dev/null

   Click "Send code".

4. Step 2 ("Enter your codes"): Heading displays "Enter your codes" and message displays "If this address has an open grant, a code is on its way." (yes/no).
5. Email code arrives in mailbox within 60 seconds (yes/no). Enter code at silent shell prompt and add to `${HELD_EMAIL_CODES}` (**Email codes and the clipboard**).
6. Copy enrolment code from `${HELD_ENROLMENT_CODES}` to clipboard with `pbcopy` (**Email codes and the clipboard**). Paste into "Enrolment code" field, then clear clipboard with `pbcopy < /dev/null`.
7. Wrong code test: Enter valid email code and alter last character of enrolment code in field. Click "Verify". Page displays "Those codes were not accepted. Each wrong try uses one of a small number of attempts." (yes/no).
8. Correct codes: Re-copy enrolment code to clipboard, paste into field, and clear clipboard immediately. Click "Verify". Ceremony advances to step 3 (yes/no).
9. Step 3 ("Register your first passkey"): Heading displays "Register your first passkey". Click "Create passkey". Authenticate with authenticator (a). Advances to step 4 (yes/no).
10. Record which store passkey (a) went to (store name only, e.g. "Mac passkey store").

#### O4: Duplicate refused (owner, Chrome)

1. Step 4 ("Add a second passkey"): Heading displays "Add a second passkey" and message displays "Add a second passkey on a different device or security key." (yes/no).
2. Duplicate passkey check: Click "Create passkey" and try authenticator (a) again. Page displays "This device already has one of your passkeys. Use a different device or security key." (yes/no). (If browser handles duplicate in its own dialog, record what it showed as a finding; not a stop).
3. Second passkey registration: Click "Create passkey" and authenticate with authenticator (b). Lands on "Sign in" with message "Enrolment complete. Sign in." (yes/no).
4. Record which store passkey (b) went to (store name only).
5. 15-minute budget: Steps 2-4 finished within 15 minutes of verifying codes (yes/no).

#### O5: Sign-in and cookies (owner, Chrome)

1. Sign in: On "Sign in" page, click "Sign in with a passkey" and authenticate with authenticator (a). Lands on directory page (yes/no).
2. Directory page displays heading "Directory", table caption "Organisations", and columns "Organisation", "Kind", "Region", "Communities" (yes/no).
3. Exactly one row present: kind `implicit`, region `au`, with one community. No internal ID shown (yes/no).
4. Page header shows "Directory" and "Sign out" (yes/no).
5. Cookie inspection in DevTools -> Application -> Cookies: both `__Host-ops_at` and `__Host-ops_rt` have HttpOnly true, Secure true, SameSite Strict, Path `/`, no Domain, and expire at "Session" (yes/no).
6. Console verification: In DevTools Console, `document.cookie.includes("__Host-ops")` evaluates to `false` (yes/no). Record yes/no only; never record cookie values.

#### O6: Sign-in with the other authenticator (owner, Safari)

1. In Safari, navigate to `https://${OPS_HOST}/`.
2. Click "Sign in with a passkey" and authenticate with authenticator (b).
3. Directory displays (yes/no). (Proves Safari accepts ceremony started after options call. If Safari refuses, record as finding; O10 then uses a second Chrome profile as its second signed-in browser).

#### O7: Refresh after expiry, two tabs (owner, Chrome)

Run O7 within 8 hours of the O5 sign-in, because the session has an 8-hour absolute limit. Set `O7_START_MS` immediately before the reload and `O7_END_MS` immediately after it, never later.

1. In Chrome, open the console in two separate tabs.
2. Wait without making requests in either tab for at least 16 minutes from last directory load, so the 15-minute access token expires.
3. Record `O7_START_MS`:

       O7_START_MS=$(( $(date +%s) * 1000 ))

4. Reload both tabs within about a second.
5. Both tabs display the directory, and neither tab displays "Sign in" (yes/no).
6. Record `O7_END_MS`:

       O7_END_MS=$(( $(date +%s) * 1000 ))

7. Wait about 60 seconds after setting `O7_END_MS` before the pull, because of CloudWatch ingestion lag:

       sleep 60

   Then pull the service log group bounded by `O7_START_MS` and `O7_END_MS`:

       aws logs filter-log-events --profile ${AWS_PROFILE} --log-group-name ${LOG_GROUP} --start-time ${O7_START_MS} --end-time ${O7_END_MS} --query 'events[].message' --output text | tr '\t' '\n' | jq -rR 'fromjson? | select(.message=="request" and (.path=="/v1/ops/me" or .path=="/v1/ops/session/refresh")) | "\(.path) \(.status)"' | sort | uniq -c

   Confirm log facts:
   - `/v1/ops/me` 401 is at least 2 (yes/no);
   - `/v1/ops/session/refresh` 200 is at least 1 (yes/no);
   - `/v1/ops/session/refresh` 401 is exactly 0 (yes/no).
     A `/v1/ops/session/refresh` 401 is a finding against `apps/ops/src/session.ts`, the owner signs in again, and the check is not retried. Anything else is a stop (deviation 2).

#### O8: Accessibility by hand (owner, Chrome)

1. Keyboard navigation: Still signed in, navigate with Tab and Enter only through directory page and "Sign out". Visible focus ring present on every control (yes/no).
2. Lighthouse audit: Run Chrome DevTools Lighthouse in Snapshot mode, Accessibility category, Desktop device, on Directory page. Record score and IDs of any failing audits. Pass means 0 failures in `color-contrast`, `target-size`, `label` (yes/no).
3. Zoom: Set browser zoom to 200%. Directory requires no horizontal scrolling (yes/no).

#### O9: Sign-out (owner, Chrome)

1. Click "Sign out". First tab lands on "Sign in" (yes/no).
2. Reload `/` in first tab: displays "Sign in" (yes/no).
3. Reload second tab: displays "Sign in" (may show "Your session has ended. Sign in again.") (yes/no).
4. Sign-in page accessibility: Run Lighthouse Snapshot mode and 200% zoom check on the Sign in page. Pass means 0 failures in `color-contrast`, `target-size`, `label`, and no horizontal scrolling at 200% zoom (yes/no).

#### O10: Recover (owner)

1. Before Recover: In Safari (or if Safari refused at O6, use the second Chrome profile), reload directory tab. Directory shows (session alive) (yes/no).
2. Confirm secret name is free:

       print -r -- "$(aws secretsmanager describe-secret --profile ${AWS_PROFILE} --secret-id ${PROVISION_SECRET_NAME} 2>&1 >/dev/null)" | grep -c ResourceNotFoundException

   Expected: `1` means the name is free.

3. Generate new enrolment code and save to `${HELD_ENROLMENT_CODES}`:

       ENROLMENT_CODE=$(python3 -c 'import base64,os;print(base64.b32encode(os.urandom(20)).decode())')

       HELD_ENROLMENT_CODES+=("${ENROLMENT_CODE}")

4. Create secret with action `recover` (a failed `create-secret` is a stop):

       OPERATOR_EMAIL=${HELD_EMAIL}

       ROLE_KEYS=platform_admin

       jq -n --arg a recover --arg e "${OPERATOR_EMAIL}" --arg r "${ROLE_KEYS}" --arg c "${ENROLMENT_CODE}" \
         '{opsOperator: {action: $a, email: $e, roleKeys: ($r | gsub("\\s"; "") | split(",")), enrolmentCode: $c}}' \
         | aws secretsmanager create-secret --profile ${AWS_PROFILE} \
           --name ${PROVISION_SECRET_NAME} --kms-key-id ${SECRETS_KEY_ARN} \
           --secret-string file:///dev/stdin >/dev/null

       unset OPERATOR_EMAIL ROLE_KEYS ENROLMENT_CODE

5. Run `ops-operator.js`:

       PROVISION_SECRET_ARN=$(aws secretsmanager describe-secret --profile ${AWS_PROFILE} \
         --secret-id ${PROVISION_SECRET_NAME} --query 'ARN' --output text)

       TASK_ARN=$(aws ecs run-task \
         --profile ${AWS_PROFILE} \
         --cluster ${CLUSTER} \
         --task-definition ${SERVICE_TASK_DEFINITION} \
         --launch-type FARGATE \
         --network-configuration "awsvpcConfiguration={subnets=[${SUBNET}],securityGroups=[${TASK_SECURITY_GROUP}],assignPublicIp=ENABLED}" \
         --overrides "{\"containerOverrides\":[{\"name\":\"service\",\"command\":[\"node\",\"/app/ops-operator.js\"],\"environment\":[{\"name\":\"PROVISION_SECRET_ARN\",\"value\":\"${PROVISION_SECRET_ARN}\"}]}]}" \
         --query 'tasks[0].taskArn' --output text)

       aws ecs wait tasks-stopped --profile ${AWS_PROFILE} --cluster ${CLUSTER} --tasks ${TASK_ARN}

       aws ecs describe-tasks --profile ${AWS_PROFILE} --cluster ${CLUSTER} --tasks ${TASK_ARN} \
         --query 'tasks[0].[containers[0].exitCode,stoppedReason]' --output text

       aws logs get-log-events --profile ${AWS_PROFILE} --log-group-name ${LOG_GROUP} \
         --log-stream-name "service/service/${TASK_ARN##*/}" --query 'events[].message' --output text | tr '\t' '\n'

   Expected: exit 0, stdout `recovered`, stderr empty. Any other result or exit means: read `ops-operator.md` **Results**, then still run Delete and verify plus the poll, then stop.

6. Delete and verify:

       aws secretsmanager delete-secret --profile ${AWS_PROFILE} \
         --secret-id ${PROVISION_SECRET_NAME} --force-delete-without-recovery >/dev/null

       repeat 12; do gone=$(print -r -- "$(aws secretsmanager describe-secret --profile ${AWS_PROFILE} --secret-id ${PROVISION_SECRET_NAME} 2>&1 >/dev/null)" | grep -c ResourceNotFoundException); (( gone == 1 )) && break; sleep 5; done; print ${gone}

       unset PROVISION_SECRET_ARN TASK_ARN gone

   Expected: `1` means deletion is confirmed.

7. After Recover: In Safari (or if Safari refused at O6, use the second Chrome profile), reload directory tab. Lands on "Sign in" (session revoked) (yes/no).
8. In Chrome, attempt sign-in with authenticator (a). Displays "That passkey was not accepted." (yes/no).
9. Enrol again in Chrome: follow **Email codes and the clipboard** for the budget check, the email code, the clipboard handling and the 15-minute rule. Copy verified operator email to clipboard without displaying:

       print -rn -- "${HELD_EMAIL}" | pbcopy

   Paste into "Email" field, then clear clipboard immediately:

       pbcopy < /dev/null

   Start enrolment with `${HELD_EMAIL}` and latest enrolment code from `${HELD_ENROLMENT_CODES}`. Receive email code into `${HELD_EMAIL_CODES}`.

10. Step 3: Register passkey with authenticator (a). Completes step 3 (yes/no).
11. Step 4 duplicate refusal: Try authenticator (a) again at step 4. Displays "This device already has one of your passkeys. Use a different device or security key." (yes/no).
12. Step 4 completion: Register passkey with authenticator (b). Lands on "Sign in" with "Enrolment complete. Sign in." (yes/no).
13. Sign in with authenticator (a) (selecting newest entry if picker shows two). Directory displays (yes/no).

#### O11: Revoke (owner)

1. Confirm secret name is free:

       print -r -- "$(aws secretsmanager describe-secret --profile ${AWS_PROFILE} --secret-id ${PROVISION_SECRET_NAME} 2>&1 >/dev/null)" | grep -c ResourceNotFoundException

   Expected: `1` means the name is free.

2. Create secret with action `revoke` (a failed `create-secret` is a stop):

       OPERATOR_EMAIL=${HELD_EMAIL}

       jq -n --arg e "${OPERATOR_EMAIL}" \
         '{opsOperator: {action: "revoke", email: $e}}' \
         | aws secretsmanager create-secret --profile ${AWS_PROFILE} \
           --name ${PROVISION_SECRET_NAME} --kms-key-id ${SECRETS_KEY_ARN} \
           --secret-string file:///dev/stdin >/dev/null

       unset OPERATOR_EMAIL

3. Run `ops-operator.js`:

       PROVISION_SECRET_ARN=$(aws secretsmanager describe-secret --profile ${AWS_PROFILE} \
         --secret-id ${PROVISION_SECRET_NAME} --query 'ARN' --output text)

       TASK_ARN=$(aws ecs run-task \
         --profile ${AWS_PROFILE} \
         --cluster ${CLUSTER} \
         --task-definition ${SERVICE_TASK_DEFINITION} \
         --launch-type FARGATE \
         --network-configuration "awsvpcConfiguration={subnets=[${SUBNET}],securityGroups=[${TASK_SECURITY_GROUP}],assignPublicIp=ENABLED}" \
         --overrides "{\"containerOverrides\":[{\"name\":\"service\",\"command\":[\"node\",\"/app/ops-operator.js\"],\"environment\":[{\"name\":\"PROVISION_SECRET_ARN\",\"value\":\"${PROVISION_SECRET_ARN}\"}]}]}" \
         --query 'tasks[0].taskArn' --output text)

       aws ecs wait tasks-stopped --profile ${AWS_PROFILE} --cluster ${CLUSTER} --tasks ${TASK_ARN}

       aws ecs describe-tasks --profile ${AWS_PROFILE} --cluster ${CLUSTER} --tasks ${TASK_ARN} \
         --query 'tasks[0].[containers[0].exitCode,stoppedReason]' --output text

       aws logs get-log-events --profile ${AWS_PROFILE} --log-group-name ${LOG_GROUP} \
         --log-stream-name "service/service/${TASK_ARN##*/}" --query 'events[].message' --output text | tr '\t' '\n'

   Expected: exit 0, stdout `revoked`, stderr empty. Any other result or exit means: read `ops-operator.md` **Results**, then still run Delete and verify plus the poll, then stop.

4. Delete and verify:

       aws secretsmanager delete-secret --profile ${AWS_PROFILE} \
         --secret-id ${PROVISION_SECRET_NAME} --force-delete-without-recovery >/dev/null

       repeat 12; do gone=$(print -r -- "$(aws secretsmanager describe-secret --profile ${AWS_PROFILE} --secret-id ${PROVISION_SECRET_NAME} 2>&1 >/dev/null)" | grep -c ResourceNotFoundException); (( gone == 1 )) && break; sleep 5; done; print ${gone}

       unset PROVISION_SECRET_ARN TASK_ARN gone

   Expected: `1` means deletion is confirmed.

5. After Revoke: Reload console in Chrome. Lands on "Sign in" (yes/no).
6. Attempt sign-in with authenticator (a): Displays "That passkey was not accepted." (yes/no).
7. Attempt sign-in with authenticator (b): Displays "That passkey was not accepted." (yes/no).

#### O12: Refusals (owner, no session)

1. Enrolment start without Origin header:

       curl -sS -o /dev/null -w '%{http_code}\n' -X POST "https://${OPS_HOST}/v1/ops/enrolment/start" -H 'content-type: application/json' -d '{"email":"x"}'

   Expected: `403`.

2. Enrolment start with untrusted Origin header:

       curl -sS -o /dev/null -w '%{http_code}\n' -X POST "https://${OPS_HOST}/v1/ops/enrolment/start" -H 'content-type: application/json' -H 'origin: https://example.com' -d '{"email":"x"}'

   Expected: `403`.

Record status codes only.

### O13

The owner runs O13 in the proof shell. Set the proof window end timestamp:

    PROOF_END_MS=$(( $(date +%s) * 1000 ))

Pull each log group once into memory over `PRIVACY_START_MS` to `PROOF_END_MS`. Directly after each pull, `print $?` must print `0`, and the line count must not be 0:

    SERVICE_MSGS=$(aws logs filter-log-events --profile ${AWS_PROFILE} --log-group-name ${LOG_GROUP} --start-time ${PRIVACY_START_MS} --end-time ${PROOF_END_MS} --query 'events[].message' --output text | tr '\t' '\n')

    print $?

    print -r -- "${SERVICE_MSGS}" | grep -c .

    OPS_ACCESS_MSGS=$(aws logs filter-log-events --profile ${AWS_PROFILE} --log-group-name ${OPS_ACCESS_LOG_GROUP} --start-time ${PRIVACY_START_MS} --end-time ${PROOF_END_MS} --query 'events[].message' --output text | tr '\t' '\n')

    print $?

    print -r -- "${OPS_ACCESS_MSGS}" | grep -c .

    API_ACCESS_MSGS=$(aws logs filter-log-events --profile ${AWS_PROFILE} --log-group-name ${API_ACCESS_LOG_GROUP} --start-time ${PRIVACY_START_MS} --end-time ${PROOF_END_MS} --query 'events[].message' --output text | tr '\t' '\n')

    print $?

    print -r -- "${API_ACCESS_MSGS}" | grep -c .

Expected: `0` for all pipeline exit statuses, and each count > 0.

#### Value counts

Run one `grep -c -i -F --` per value per group. Each must print 0.

Note: `grep -c` prints `0` and exits 1, so under pipefail a non-zero status next to a printed `0` is expected, not a failure. Label each printed count with its group (`svc`, `ops`, `api`) and, for loops, the item number, for example `enrolment 1 svc 0`. Never print the value.

Operator email:

    print -r -- "email svc $(print -r -- "${SERVICE_MSGS}" | grep -c -i -F -- "${HELD_EMAIL}")"

    print -r -- "email ops $(print -r -- "${OPS_ACCESS_MSGS}" | grep -c -i -F -- "${HELD_EMAIL}")"

    print -r -- "email api $(print -r -- "${API_ACCESS_MSGS}" | grep -c -i -F -- "${HELD_EMAIL}")"

Local part of operator email (count only if at least 6 characters long; a shorter local part would match unrelated text, so record "skipped (short)". The full-address and at-sign counts still cover the address):

    LOCAL_PART=${HELD_EMAIL%%$'\x40'*}

    if (( ${#LOCAL_PART} >= 6 )); then
      print -r -- "local svc $(print -r -- "${SERVICE_MSGS}" | grep -c -i -F -- "${LOCAL_PART}")"
      print -r -- "local ops $(print -r -- "${OPS_ACCESS_MSGS}" | grep -c -i -F -- "${LOCAL_PART}")"
      print -r -- "local api $(print -r -- "${API_ACCESS_MSGS}" | grep -c -i -F -- "${LOCAL_PART}")"
    fi

Organisation slug and community slug:

    print -r -- "org_slug svc $(print -r -- "${SERVICE_MSGS}" | grep -c -i -F -- "${HELD_ORG_SLUG}")"

    print -r -- "org_slug ops $(print -r -- "${OPS_ACCESS_MSGS}" | grep -c -i -F -- "${HELD_ORG_SLUG}")"

    print -r -- "org_slug api $(print -r -- "${API_ACCESS_MSGS}" | grep -c -i -F -- "${HELD_ORG_SLUG}")"

    print -r -- "community_slug svc $(print -r -- "${SERVICE_MSGS}" | grep -c -i -F -- "${HELD_COMMUNITY_SLUG}")"

    print -r -- "community_slug ops $(print -r -- "${OPS_ACCESS_MSGS}" | grep -c -i -F -- "${HELD_COMMUNITY_SLUG}")"

    print -r -- "community_slug api $(print -r -- "${API_ACCESS_MSGS}" | grep -c -i -F -- "${HELD_COMMUNITY_SLUG}")"

Each generated enrolment code (unquoted array):

    i=1; for code in ${HELD_ENROLMENT_CODES}; do
      print -r -- "enrolment ${i} svc $(print -r -- "${SERVICE_MSGS}" | grep -c -i -F -- "${code}")"
      print -r -- "enrolment ${i} ops $(print -r -- "${OPS_ACCESS_MSGS}" | grep -c -i -F -- "${code}")"
      print -r -- "enrolment ${i} api $(print -r -- "${API_ACCESS_MSGS}" | grep -c -i -F -- "${code}")"
      (( i++ ))
    done

Each received email code (unquoted array):

    i=1; for code in ${HELD_EMAIL_CODES}; do
      print -r -- "email_code ${i} svc $(print -r -- "${SERVICE_MSGS}" | grep -c -i -F -- "${code}")"
      print -r -- "email_code ${i} ops $(print -r -- "${OPS_ACCESS_MSGS}" | grep -c -i -F -- "${code}")"
      print -r -- "email_code ${i} api $(print -r -- "${API_ACCESS_MSGS}" | grep -c -i -F -- "${code}")"
      (( i++ ))
    done

Literals:

    print -r -- "at svc $(print -r -- "${SERVICE_MSGS}" | grep -c -i -F -- $'\x40')"

    print -r -- "at ops $(print -r -- "${OPS_ACCESS_MSGS}" | grep -c -i -F -- $'\x40')"

    print -r -- "at api $(print -r -- "${API_ACCESS_MSGS}" | grep -c -i -F -- $'\x40')"

    print -r -- "bearer svc $(print -r -- "${SERVICE_MSGS}" | grep -c -i -F -- "Bearer")"

    print -r -- "bearer ops $(print -r -- "${OPS_ACCESS_MSGS}" | grep -c -i -F -- "Bearer")"

    print -r -- "bearer api $(print -r -- "${API_ACCESS_MSGS}" | grep -c -i -F -- "Bearer")"

    print -r -- "host_ops svc $(print -r -- "${SERVICE_MSGS}" | grep -c -i -F -- "__Host-ops")"

    print -r -- "host_ops ops $(print -r -- "${OPS_ACCESS_MSGS}" | grep -c -i -F -- "__Host-ops")"

    print -r -- "host_ops api $(print -r -- "${API_ACCESS_MSGS}" | grep -c -i -F -- "__Host-ops")"

    print -r -- "set_cookie svc $(print -r -- "${SERVICE_MSGS}" | grep -c -i -F -- "Set-Cookie")"

    print -r -- "set_cookie ops $(print -r -- "${OPS_ACCESS_MSGS}" | grep -c -i -F -- "Set-Cookie")"

    print -r -- "set_cookie api $(print -r -- "${API_ACCESS_MSGS}" | grep -c -i -F -- "Set-Cookie")"

Expected: `0` for every check.

#### Triage for an email-code count that is not 0

If any email code count is greater than 0, run triage for each code `${C}`. Print only the field names containing the code:

    i=1; for C in ${HELD_EMAIL_CODES}; do
      print "code ${i}"
      print -r -- "${SERVICE_MSGS}" | jq -rR --arg c "${C}" 'fromjson? | select(tostring | contains($c)) | [to_entries[] | select(.value | tostring | contains($c)) | .key] | join(",")' | sort | uniq -c
      (( i++ ))
    done

A match in `requestId` or `gatewayRequestId` only is cleared. Anything else is a stop.

#### Structural check, service group

Run these four checks in order:

1. Filter out fixed one-off lines:

       SERVICE_APP_MSGS=$(print -r -- "${SERVICE_MSGS}" | grep -v -x -E '[0-9]+|applied [0-9]{4}_[a-z_]+|done applied=13 total=13|created|granted|recovered|revoked')

2. Count lines that do not parse as JSON:

       print -r -- "${SERVICE_APP_MSGS}" | jq -rR 'fromjson? // "BAD"' | grep -c -x BAD

   Expected: `0`.

3. Count parsed lines with any key outside the allow-list:

       print -r -- "${SERVICE_APP_MSGS}" | jq -rR --argjson allowed '["level","message","status","duration","method","path","requestId","gatewayRequestId","hostname","reason","operation","key_kind","outcome","errorClass","errorCode","organisationId","stripeEventId","stripeEventType"]' 'fromjson? | select(. != null) | [keys[] | select(. as $k | $allowed | index($k) | not)] | select(length > 0) | length' | grep -c .

   Expected: `0`.

4. Print distinct key sets:

       print -r -- "${SERVICE_APP_MSGS}" | jq -c 'keys' | sort -u

       unset SERVICE_APP_MSGS

#### Structural check, ops access group

Print count of lines that do not parse as JSON:

    print -r -- "${OPS_ACCESS_MSGS}" | jq -rR 'fromjson? // "BAD"' | grep -c -x BAD

Expected: `0`.

Print count of lines whose `keys` are not exactly the nine `access_log_format` keys:

    print -r -- "${OPS_ACCESS_MSGS}" | jq -rR --argjson expected '["domainName","httpMethod","integrationErrorMessage","integrationStatus","requestId","responseLatency","responseLength","routeKey","status"]' 'fromjson? | select(keys != $expected) | keys' | grep -c .

Expected: `0`.

#### Positive controls

Pull service logs starting from `${PROOF_START_MS}`:

    SERVICE_PROOF_MSGS=$(aws logs filter-log-events --profile ${AWS_PROFILE} --log-group-name ${LOG_GROUP} --start-time ${PROOF_START_MS} --end-time ${PROOF_END_MS} --query 'events[].message' --output text | tr '\t' '\n')

    print -r -- "${SERVICE_PROOF_MSGS}" | jq -rR 'fromjson? | select(.message=="request" and (((.path // "") | startswith("/v1/ops/")) or .reason == "ops_route_on_other_hostname" or .reason == "other_route_on_ops_hostname")) | "\(.path) \(.status) \(.reason // "")"' | sort | uniq -c

Check that each floor is met (deviation 1):

| Route                                                                                 | Status | At least |
| :------------------------------------------------------------------------------------ | :----- | :------- |
| `/v1/ops/enrolment/start`                                                             | 204    | 2        |
| `/v1/ops/enrolment/verify`                                                            | 200    | 2        |
| `/v1/ops/enrolment/verify`                                                            | 401    | 1        |
| `/v1/ops/passkey/register/verify`                                                     | 200    | 4        |
| `/v1/ops/passkey/authenticate/verify`                                                 | 200    | 3        |
| `/v1/ops/passkey/authenticate/verify`                                                 | 401    | 3        |
| `/v1/ops/session/refresh`                                                             | 200    | 1        |
| `/v1/ops/session/end`                                                                 | 204    | 1        |
| `/v1/ops/enrolment/start`                                                             | 403    | 2        |
| any path with `reason` `ops_route_on_other_hostname` or `other_route_on_ops_hostname` | 404    | 3 (O1)   |

`GET /v1/ops/me` and `GET /` on the API host log reason `ops_route_on_other_hostname`, because `/` is an ops route, and `POST /v1/access/grants/list` on the ops host logs reason `other_route_on_ops_hostname`. Background requests to other hostnames in the staging zone can also log `ops_route_on_other_hostname`, so the count is usually above the floor.

Extra lines from retries are fine. Any control below its minimum is a stop.

Finish by unsetting all held values and runbook variables:

    unset SERVICE_MSGS OPS_ACCESS_MSGS API_ACCESS_MSGS SERVICE_PROOF_MSGS HELD_EMAIL HELD_ORG_SLUG HELD_COMMUNITY_SLUG HELD_ENROLMENT_CODES HELD_EMAIL_CODES EMAIL_CODE_TIMES PRIVACY_START_MS PROOF_START_MS O7_START_MS O7_END_MS PROOF_END_MS HARD_STOP_UTC code C now n t ASSET_PATH ASSETS LOCAL_PART TASK_ARN PROVISION_SECRET_ARN i gone

### Apply 2

The branch moves to the re-park commit (`enable_database = false`, `desired_count = 0` in `infra/regions/au/env/staging.tfvars`).

From `infra/regions/au`, remove `service_image` from the gitignored local var file:

    sed -i '' '/^service_image/d' env/staging.local.tfvars

    grep -c '^service_image' env/staging.local.tfvars

Expected: `0`.

Run before-each-apply checks against the Task 4 SHA on origin.

Initialize Terraform with the staging backend:

    terraform init -backend-config=backend/staging.hcl -lockfile=readonly

Plan to the saved file outside the repository:

    terraform plan -no-color -var-file=env/staging.tfvars -var-file=env/staging.local.tfvars -out=${PLAN_FILE} -input=false | grep --line-buffered '^Plan:'

Expected plan summary: 0 to add, 0 to change, 18 to destroy. List addresses and actions:

    terraform show -json ${PLAN_FILE} | jq -r '.resource_changes[] | select(.change.actions != ["no-op"]) | "\(.change.actions | join(" ")) \(.address)"'

Confirm all 18 addresses match the expected list in **Apply 1**, all with action `delete`.

Apply that file:

    terraform apply -input=false ${PLAN_FILE} | grep --line-buffered -E ': (Creating|Still creating|Creation complete|Modifying|Still modifying|Modification complete|Destroying|Still destroying|Destruction complete)|Apply complete' | sed -l -E 's/ \[id=[^]]+\]//'

Record the UTC completion time under **Cost clock and evidence** below.

Delete the plan file:

    rm -f ${PLAN_FILE}

Plan again to verify no changes remain:

    terraform plan -no-color -var-file=env/staging.tfvars -var-file=env/staging.local.tfvars -input=false | grep --line-buffered '^Plan:'

Expected: `Plan: 0 to add, 0 to change, 0 to destroy.`

Live read-only counts:

    aws rds describe-db-instances --profile ${AWS_PROFILE} --region ap-southeast-2 --query 'length(DBInstances)' --output text

    aws ecs list-clusters --profile ${AWS_PROFILE} --region ap-southeast-2 --query 'length(clusterArns)' --output text

Expected: `0` for both.

### Close-out

The owner completes these steps and answers yes/no:

1. Ops-site passkey entries are deleted from both authenticators (yes/no).
2. The Chrome proof profile is removed, or kept with no ops-site data (yes/no).
3. Universal Clipboard is restored if the owner uses it (yes/no).

### Cost clock and evidence

Placeholders for Tasks 3 and 5 to fill in:

- **Cost clock:**
  - Apply 1 commit SHA: `9b2cf07`
  - Apply 1 completion: 2026-10-27T05:09Z UTC
  - Hard stop (48 hours): 2026-10-29T05:09Z UTC
  - Apply 2 commit SHA: `71892aa`
  - Apply 2 completion: 2026-10-28T04:39Z UTC
  - Total unpark window: 23 h 30 min (inside the 24-hour target)
  - Calculated cost at USD 0.0468 per hour: about USD 1.10
- **Before the unpark (H0):**
  - C5 authenticator (a) kind: Google Password Manager (Chrome)
  - C5 authenticator (b) kind: Mac passkey store (iCloud Keychain)
  - C6 clean Chrome profile: yes
  - No existing ops passkeys: yes
  - Universal Clipboard disabled: yes (Handoff off)
- **Pre-checks:**
  - Deploy commit: `fd59b1e`; publish success
  - Image digest length: 71
  - Image scan status and CRITICAL count: COMPLETE, 0 critical, 0 high
  - Migration journal tags (13 tags): 13, in journal order
  - SES domain identity, DKIM, MAIL FROM: SUCCESS, SUCCESS, SUCCESS (with corrected queries; see Deviations)
  - SES production access (False): false (sandbox)
  - SES operator email verification status: SUCCESS
  - Staging parked before apply (0 RDS, 0 ECS): 0 RDS instances, 0 clusters
  - Infrastructure unchanged check: no `infra/` change since `57b2d3d`
  - Read-only plan (18 to add): saved plan 18 to add; addresses matched
- **Apply 1:**
  - Plan and apply summary (18 added, 0 changed, 0 destroyed): 18 added; completed 2026-10-27T05:09Z
  - RDS instance status: available after Apply 1, before db-bootstrap
- **One-offs:**
  - `db-bootstrap`: exit 0 (79)
  - `db-migrate`: 13 applied, done applied=13 total=13, read from the log stream; exit code not captured (shell lost)
  - `provision-owner`: exit 0, created
  - Secret deletion verified: 1
- **Running-task check:**
  - ECS service stable: yes
  - Running task image digest matches pre-check: yes
  - Environment variable names contain `OPS_HOSTNAME`, `MAIL_FROM_ADDRESS`, `SES_CONFIGURATION_SET`: yes, all three
- **Operator grant:**
  - `ops-operator` result (`granted`): exit 0, granted
  - Secret deletion verified: 1
- **Proofs O1–O12:**
  - O1: ops root 200 with CSP, COOP, X-Content-Type-Options, Referrer-Policy, HSTS, no-cache and text/html (1 each); 2 assets (js, css) 200 immutable; `/index.html`, `/favicon.ico` and traversal 404; ops `/v1/ops/me` 401; API root 404; API `/v1/ops/me` 404; tenant route on the ops host 404
  - O2: no CSP messages in Chrome (Sign in, Enrol, directory) or Safari (Sign in, Enrol, directory)
  - O3: yes, yes; email under 60 s; codes accepted; step 3 yes; (a) stored in Google Password Manager. The wrong-code test moved to O10 (see Deviations)
  - O4: duplicate refused with the page message yes; (b) stored in iCloud Keychain; Enrolment complete yes; within 15 minutes yes
  - O5: all yes (sign-in, columns, one row: implicit, au, one community, no id; header; cookie attributes; `document.cookie` false)
  - O6: Safari directory yes
  - O7: two-tab reload at 09:03:33Z; `/v1/ops/me` 401 x2, `/v1/ops/session/refresh` 200 x1, refresh 401 x0; both tabs showed the directory. Pass
  - O8: focus ring yes; Lighthouse snapshot 15/15, no failures; 200% zoom, no horizontal scroll yes
  - O9: yes, yes, yes; Sign in page Lighthouse 15/15, no failures; 200% zoom yes
  - O10: Safari alive before yes; recover exit 0, recovered, deletion verified 1; Safari Sign in after yes; Chrome (a) not accepted yes; wrong-code message "Those codes were not accepted..." yes; correct codes, step 3 yes; duplicate refused yes; (b) Enrolment complete yes; within 15 minutes yes; sign-in with (a) reached the directory yes
  - O11: revoke exit 0, revoked, deletion verified 1; reload shows Sign in yes; (a) not accepted yes; (b) not accepted yes
  - O12: no Origin 403; untrusted Origin 403 (run from the assistant side, status codes only)
- **O13 (log hygiene):**
  - Log pulls exit statuses and line counts: exit 0; service 2527, ops access 454, api access 26
  - Value counts (service, ops access, api access all 0): all 0 in all three: email, org slug, community slug, enrolment code (1 counted; see Deviations), email codes 1 and 2, at-sign, Bearer, `__Host-ops`, Set-Cookie. No triage needed
  - Structural checks (service allow-list key sets, ops access 9 keys): service not_json 0, outside_allow_list 0, 5 key sets, all allowed; ops access not_json 0, not_nine_keys 0
  - Positive control counts: enrolment/start 204 x2, enrolment/verify 200 x2, enrolment/verify 401 x2, register/verify 200 x4, authenticate/verify 200 x6, authenticate/verify 401 x3, refresh 200 x1, session/end 204 x1, enrolment/start 403 x2, cross-host 404 x10 (`/` with `ops_route_on_other_hostname` x8, `/v1/ops/me` with `ops_route_on_other_hostname` x1, `/v1/access/grants/list` with `other_route_on_ops_hostname` x1). All floors met
- **Email codes count:**
  - Total email codes requested: 2 (enrolment/start 204 x2)
- **Spot interruptions, retries and deviations:**
  1. Spot interruptions: none. The service started one task after Apply 1 and stayed in steady state (read-only check before Apply 2).
  2. Pre-check 7's SES command used the wrong identity name and the wrong field for production access. Corrected read-only queries were used.
  3. The editor's terminal panel lost the proof shell three times. The approved rule (**General rules → Shell loss**) was to stop and re-park; the owner chose to continue, an owner-approved deviation. Enrolment code 1 was lost with the shell, so O13 counts only the O10 enrolment code. A retrospective check covers code 1: across all three log groups over the full privacy window (2026-10-27T05:09Z to after Apply 2), a count-only scan for any 32-character base32-shaped token, in either case, found service 0 (3409 lines), ops access 0 (465) and api access 0 (305). The pattern was first shown to match a freshly generated code in three positions. No enrolment code reached the logs. The privacy window and proof window starts were reconstructed from AWS timestamps (05:09:00Z and 07:35:30Z). The slugs were held again from the directory, and email code 1 from the mailbox.
  4. The wrong-code test moved from O3 to O10.
  5. The O7 evidence is from the first and real window, the two-tab reload at 09:03:33Z, read by the assistant. A later timing window the owner set at 20:00Z, 11.6 hours after the 08:23Z sign-in and past the 8-hour absolute session limit, showed refresh 401 x3. That is correct behaviour for an expired session. Chrome and Safari were signed in again before O8 and O10.
  6. The operator address's local part is 5 characters, below the runbook's 6-character minimum, so it was not counted on its own. The full address and the at-sign counted 0.
  7. `GET /` on the API host logs path `/` with reason `ops_route_on_other_hostname` (404), not `unmatched` with no reason. There were 8 such lines over the run, mostly background traffic: 4 on the API host and 4 on another hostname in the staging zone, all 404.
  8. Extra attempts: one enrolment/verify 400 during O3 (08:12Z, during a shell loss), and two enrolment/verify 401s in O10 (the wrong-code test and one failed paste) before the 200.
  9. The browser's automatic `/favicon.ico` request shows a 404 in the Console.
  10. O12 was run by the owner's assistant (status codes only), although its heading says the owner runs it.
- **O14: Verified-on-staging record:**
  - `ops-identity-primitives`: verified on staging by O5, O6 and O10
  - `ops-operator-identity`: verified on staging by O3–O6, O10 and O11
  - `ops-console-api`: verified on staging by O1, O5, O7, O9 and O12
  - `ops-operator-oneoff`: verified on staging by the Grant, O10 and O11
  - `ops-console-ui`: verified on staging by O2–O9
- **Apply 2 (re-park):**
  - `service_image` removed from local file: count 0; the apply worktree was at `71892aa` and clean
  - Plan and apply summary (0 added, 0 changed, 18 destroyed): saved plan 0 to add, 0 to change, 18 to destroy, all 18 actions delete at the same 18 addresses as Apply 1; applied 0 added, 0 changed, 18 destroyed (service 1m54s, database 1m52s)
  - Follow-up plan (no changes): No changes, exit 0
  - Live read-only check after (0 RDS, 0 ECS): 0 RDS instances, 0 ECS clusters, 0 RDS snapshots; the provision secret name is free
- **Close-out:**
  - Ops passkey entries deleted from both authenticators: Google Password Manager yes; iCloud Keychain yes
  - Chrome proof profile cleaned: deleted yes; Safari site data removed yes
  - Universal Clipboard restored: yes (Handoff back on)
- **Findings:**
  1. Pre-check 7's SES commands named the wrong identity and the wrong production-access field. The runbook now queries the `mail.${ZONE_NAME}` identity and `ProductionAccessEnabled`.
  2. The editor's terminal panel lost the proof shell three times. The runbook now requires a standalone terminal app for the proof shell.
  3. A later O7 timing window was set at 20:00Z, 11.6 hours after sign-in and past the 8-hour absolute session limit. The runbook now says O7 runs within 8 hours of the O5 sign-in, and that a proof started more than 8 hours after a browser's last sign-in begins with a fresh sign-in.
  4. The 8-hour session limit was observed live: refresh succeeded 40 minutes after sign-in (09:03Z), and was refused 11.6 hours after sign-in (20:00Z, refresh 401 x3). That shows the session expires; the exact 8-hour boundary is pinned by the unit test, not by this run.
  5. The operator address's local part was 5 characters, below the 6-character minimum. The runbook now records a short local part as skipped rather than as a finding, because the full-address and at-sign counts still cover it.
  6. `GET /` on the API host logs reason `ops_route_on_other_hostname`, because `/` is an ops route; the runbook said it logged path `unmatched` with no reason. The text is corrected. All three O1 cross-host requests log a reason, so the floor is 3, as the plan says; it was met with 10.
  7. The spec's floor for `/v1/ops/passkey/authenticate/verify` 200 is 4; the runbook's 3 is right (plan deviation 1). The run logged 6.

## Admin screens proof

This section is the operator path for the admin screens proof on staging (`docs/specs/2026-11-09-admin-screens-proof.md`, plan `docs/plans/2026-11-09-admin-screens-proof.md`). The human owner runs every apply, ECS one-off, secret step, and Stripe dashboard step. The developer types every email address, sign-in code, slug, U2's id, and synthetic Checkout value into the browser. The reviewer agent drives the proof profile through playwriter under spec A8 and A9, and is read-only on AWS. Nothing in an agent task calls AWS.

**Deviations from the spec:**

1. P1's build check verifies that the served `index.html` names exactly the one `assets/index-*.js` in the bucket (which publish `--delete` sync holds for the latest build), because CI builds inside `admin-publish` and does not upload an artefact.
2. P1's host count runs over B1 across sign-in and billing, not on the signed-out page. Requests made while on Stripe Checkout are not counted.
3. P3 webhook check verifies `checkout.session.completed` is `processed` with no `errorCode`, and stops on `failed` or any `errorCode`, because unlinked apply results are logged as `ignored` rather than `unlinked`.

### General rules

The opening paragraph of **Staging proof run** and **Stripe billing proof → General rules** applies: the owner applies, the assistant is read-only, and a failed proof or a second failure on one step is a stop and a re-park.

Stop after any failed proof, or after a second failure on the same step (AGENTS.md section 12). Then re-park before further attempts. The 24-hour target and 48-hour hard stop are measured from Apply 1 completion to the start of the re-park apply; the owner runs the re-park at that hard stop even if proofs remain.

Start gate: Apply 1 starts only when the owner and the developer can run H1–H9 in one sitting of about 4–8 hours.

Browser work runs in the sessions in the **Browser sessions** table below, in one tab, and every reload is at `/`. Deep links return 403 on reload, so every screen change is navigation inside the app.

The theme is set through the stored preference `community-hub.theme`, then a reload at `/`. The width comes from the viewport size. There is no media emulation (spec A10).

The reviewer agent prints no page text, URL, `sessionStorage`, request target or id (spec A9). Scripts print only booleans, counts, HTTP statuses, and role-query results.

One-offs never overlap. A Spot interruption is not a failure; rerun that step once. Every `filter-log-events` call carries `--start-time`.

Before any command that uses a held value, run `setopt pipefail`.

Shell variables and placeholders only. Never paste an account id, ARN, hostname, email address, code, token, slug, or IP address into evidence. Say "the api hostname", "the auth hostname", and "the admin hostname". Values that come from AWS at run time are held in shell variables and never recorded. In zsh write `${VAR}:text`, not `$VAR:text`. Do not put an inline `#` comment inside a command string. One pasteable command per indented block. Evidence rules: counts, statuses, and yes/no facts only.

New prose writes an at-sign as `$'\x40'`.

Millisecond timestamps use `$(( $(date +%s) * 1000 ))`.

### Shell variables

Hold these in the shell. Never record their values.

| Variable                     | Meaning                                                                                          |
| ---------------------------- | ------------------------------------------------------------------------------------------------ |
| `${AWS_PROFILE}`             | Apply and one-off profile (default `ch-admin`)                                                   |
| `${ZONE_NAME}`               | Apex hosted zone name from `staging_zone_id`                                                     |
| `${ADMIN_HOST}`              | Admin hostname (`admin.${ZONE_NAME}`)                                                            |
| `${API_HOST}`                | Tenant API hostname (`au.api.${ZONE_NAME}`)                                                      |
| `${AUTH_HOST}`               | Auth hostname (`auth.au.${ZONE_NAME}`)                                                           |
| `${WEBHOOKS_HOST}`           | Webhooks hostname (`webhooks.au.${ZONE_NAME}`)                                                   |
| `${DEPLOY_SHA}`              | Commit SHA of latest `main` containing `cfcf3f7`                                                 |
| `${DIGEST}`                  | ECR image digest for `${DEPLOY_SHA}` (an image digest, which may be recorded)                    |
| `${RUN_ID}`                  | GitHub Actions run id for the publish workflow run                                               |
| `${PROVISION_SECRET_NAME}`   | The one fixed secret name (`${name}-provision-owner`)                                            |
| `${BILLING_SECRET_ID}`       | Billing secret identifier / ARN in Secrets Manager (never recorded)                              |
| `${SECRETS_KEY_ARN}`         | KMS customer-managed key ARN for Secrets Manager encryption                                      |
| `${DB_INSTANCE_ID}`          | RDS database instance identifier (`ch-staging-postgres`)                                         |
| `${CLUSTER}`                 | ECS cluster name for staging (`ch-staging`)                                                      |
| `${SERVICE}`                 | ECS service name for staging (`ch-staging`)                                                      |
| `${SERVICE_TASK_DEFINITION}` | Service task definition family (`ch-staging`)                                                    |
| `${OPS_TASK_DEFINITION}`     | Ops task definition family (`ch-staging-db-ops`)                                                 |
| `${SUBNET}`                  | Staging public subnet id (from Terraform / describe; never recorded)                             |
| `${TASK_SECURITY_GROUP}`     | Task security group id (from Terraform / describe; never recorded)                               |
| `${TASK_ARN}`                | ECS task ARN for running one-off tasks (never recorded)                                          |
| `${LOG_GROUP}`               | Service log group `/community-hub/ch-staging/service` (streams use prefixes `service`, `db-ops`) |
| `${API_ACCESS_LOG_GROUP}`    | API access log group `/community-hub/ch-staging/api-access`                                      |
| `${OPS_ACCESS_LOG_GROUP}`    | Ops access log group `/community-hub/ch-staging/ops-access`                                      |
| `${PLAN_FILE}`               | Saved plan file path outside the repository (never committed; deleted after apply)               |
| `${HELD_U1_EMAIL}`           | Verified U1 operator/owner email entered at silent prompt (never recorded)                       |
| `${HELD_U2_EMAIL}`           | Verified U2 email entered at silent prompt (never recorded)                                      |
| `${HELD_ORG_SLUG}`           | Organisation synthetic slug (`proof-$(openssl rand -hex 4)`)                                     |
| `${HELD_COMMUNITY_SLUG}`     | Community synthetic slug (`proof-$(openssl rand -hex 4)`)                                        |
| `${PROOF_EMAIL}`             | Synthetic email for Checkout (`proof-billing$'\x40'example.com`)                                 |
| `${PROOF_NAME}`              | Synthetic name for Checkout (`Proof$(openssl rand -hex 4)`)                                      |
| `${WINDOW_START_MS}`         | Proof window start in epoch milliseconds (set before B1; never recorded)                         |
| `${HARD_STOP_UTC}`           | Apply 1 completion plus 48 hours                                                                 |

Initialize shell tracking variables:

    setopt pipefail

    ADMIN_HOST="admin.${ZONE_NAME}"

    HELD_ORG_SLUG="proof-$(openssl rand -hex 4)"

    HELD_COMMUNITY_SLUG="proof-$(openssl rand -hex 4)"

    PROOF_EMAIL=proof-billing$'\x40'example.com

    PROOF_NAME="Proof$(openssl rand -hex 4)"

Prompt for verified email addresses in lowercase without echo:

    read -rs "HELD_U1_EMAIL?Verified U1 email: "

    print

    read -rs "HELD_U2_EMAIL?Verified U2 email: "

    print

Every held variable stays set until the final `unset`.

### Before the unpark (owner and developer, parked)

The owner and developer verify these conditions while staging is parked. Answer yes/no for each item. Stop if any answer is no.

1. **SES recipient verification (owner, own shell):** both A4 addresses (`${HELD_U1_EMAIL}` and `${HELD_U2_EMAIL}`) show `VerificationStatus` `SUCCESS`. Status only; neither address is printed or recorded:

        aws sesv2 get-email-identity --profile ${AWS_PROFILE} --region ap-southeast-2 --email-identity "${HELD_U1_EMAIL}" --query 'VerificationStatus' --output text 2>/dev/null

        aws sesv2 get-email-identity --profile ${AWS_PROFILE} --region ap-southeast-2 --email-identity "${HELD_U2_EMAIL}" --query 'VerificationStatus' --output text 2>/dev/null

   Expected: `SUCCESS` for both.

2. **Stripe dashboard and webhook secret (owner):**
   - The four checks in **Stripe billing proof → Stripe dashboard (owner, test mode, while parked)** pass (Customer Portal, retry schedule, webhook endpoint on `${WEBHOOKS_HOST}` at `/v1/stripe/webhook` with the events in `STRIPE_WEBHOOK_EVENTS`, and restricted key permissions).
   - The owner checks under **Stripe billing proof → Webhook secret (owner, while parked)** print `true` for both the `whsec_` and `rk_test_` checks. Answer yes/no only.

3. **Browser profile (developer):**
   - A dedicated Brave profile exists, used only for this run.
   - Its only extension is playwriter.
   - Brave Shields is off for `https://${ADMIN_HOST}`.

### Pre-checks

Hold `${DEPLOY_SHA}` as the latest `main` commit that contains `cfcf3f7`:

    git fetch origin

    DEPLOY_SHA=$(git rev-parse origin/main)

    git merge-base --is-ancestor cfcf3f7 ${DEPLOY_SHA} && print ok

Expected: `ok`.

Run pre-checks (assistant and owner; any failure is a stop before spend):

1. **Branch ancestors (assistant):** confirm branch contains origin/main and `${DEPLOY_SHA}`:

        git merge-base --is-ancestor origin/main HEAD && git merge-base --is-ancestor ${DEPLOY_SHA} HEAD && print ok

   Expected: `ok`. The branch must contain `origin/main`, with linear history, and no pushed commit is rewritten.

2. **Infrastructure unchanged (assistant):** confirm `infra/` has no commit between `57b2d3d` and `${DEPLOY_SHA}`:

        git log --oneline 57b2d3d..${DEPLOY_SHA} -- infra/

   Expected: prints nothing.

3. **Latest build:** `admin-publish` runs on every push to `main`, so `${DEPLOY_SHA}` must be the newest `main` push run, and that run succeeded:

        [[ "$(gh run list --workflow ci.yml --branch main --event push --limit 1 --json headSha,conclusion --jq '.[0].headSha + " " + .[0].conclusion')" == "$(git rev-parse ${DEPLOY_SHA}) success" ]] && print yes || print no

   Expected: `yes`. A successful run means `publish` and `admin-publish` both passed.

4. **Image digest (assistant; record digest length only, never the registry host):**

        DIGEST=$(aws ecr describe-images --profile ${AWS_PROFILE} --region ap-southeast-2 --repository-name ch-staging/service --image-ids imageTag=${DEPLOY_SHA} --query 'imageDetails[0].imageDigest' --output text)

        print ${#DIGEST}

   Expected: `71`.

5. **Scan status and CRITICAL count (assistant):**

        aws ecr describe-image-scan-findings --profile ${AWS_PROFILE} --region ap-southeast-2 --repository-name ch-staging/service --image-id imageTag=${DEPLOY_SHA} --query '{status:imageScanStatus.status,critical:imageScanFindings.findingSeverityCounts.CRITICAL || `0`}' --output json

   Expected: `COMPLETE` and `0` critical findings.

6. **Migration journal tags at `${DEPLOY_SHA}` (assistant; expect the 19 tags `0000_schemas` to `0018_wise_starfox` in journal order):**

        git show ${DEPLOY_SHA}:packages/db/drizzle/meta/_journal.json | jq -r '.entries[].tag'

7. **SES domain checks (assistant, read-only, no address):**

        aws sesv2 get-email-identity --profile ${AWS_PROFILE} --region ap-southeast-2 --email-identity "mail.${ZONE_NAME}" --query '{Identity:VerificationStatus,Dkim:DkimAttributes.Status}' --output json

        aws sesv2 get-email-identity --profile ${AWS_PROFILE} --region ap-southeast-2 --email-identity "mail.${ZONE_NAME}" --query 'MailFromAttributes.MailFromDomainStatus' --output text

        aws sesv2 get-account --profile ${AWS_PROFILE} --region ap-southeast-2 --query 'ProductionAccessEnabled' --output text

   Expected: domain identity and DKIM status `SUCCESS`, MAIL FROM domain status `SUCCESS`, production access `False` (sandbox).

8. **A3 admin build target (owner, own shell, never printed):** Each origin must equal its host exactly, with no trailing slash, because the admin builds `${origins.api}${path}` (`apps/admin/src/api.ts:99`) and the service refuses a write from any origin that is not exactly the admin app's:

        [[ "$(gh variable get ADMIN_API_ORIGIN)" == "https://${API_HOST}" ]] && print yes || print no

        [[ "$(gh variable get ADMIN_AUTH_ORIGIN)" == "https://${AUTH_HOST}" ]] && print yes || print no

   Expected: `yes` twice. If either is `no`, the owner sets it and reruns `admin-publish`, and A1 names that run.

9. **Served build (owner):** The served `index.html` names a script that is in the bucket, which the publish sync (`--delete`) holds for the latest build only (Deviation 1):

        terraform -chdir=infra/regions/au init -backend-config=backend/staging.hcl -lockfile=readonly >/dev/null && print yes || print no

        ADMIN_BUCKET=$(terraform -chdir=infra/regions/au output -raw admin_bucket)

        SERVED=$(curl -fsS "https://${ADMIN_HOST}/index.html" 2>/dev/null | grep -oE 'assets/index-[A-Za-z0-9_-]+\.js' | sort -u)

        [[ $(print -r -- "${SERVED}" | wc -l) -eq 1 && -n "${SERVED}" ]] && aws s3 ls --profile ${AWS_PROFILE} "s3://${ADMIN_BUCKET}/${SERVED}" >/dev/null 2>&1 && print yes || print no

        unset ADMIN_BUCKET SERVED

   Expected: `yes`.

10. **Confirm staging is still parked (assistant; read-only counts):**

        aws rds describe-db-instances --profile ${AWS_PROFILE} --region ap-southeast-2 --query 'length(DBInstances)' --output text

        aws ecs list-clusters --profile ${AWS_PROFILE} --region ap-southeast-2 --query 'length(clusterArns)' --output text

    Expected: `0` for both.

11. **Write `service_image` line into `staging.local.tfvars`:**
    From `infra/regions/au`, the owner writes the `service_image` line into `env/staging.local.tfvars` using the block in **SES sign-in proof → Apply 1**, and confirms the count check prints 1:

        grep -c '^service_image' env/staging.local.tfvars

    Expected: `1`.

12. **Read-only plan without the lock (assistant):**
    From `infra/regions/au` on the pushed Task 2 SHA, after the owner has written the `service_image` line:

        terraform init -backend-config=backend/staging.hcl -lockfile=readonly

        terraform plan -lock=false -no-color -var-file=env/staging.tfvars -var-file=env/staging.local.tfvars -out=${PLAN_FILE} -input=false | grep --line-buffered '^Plan:'

    Expected: `Plan: 18 to add, 0 to change, 0 to destroy.`

    List addresses from the plan:

        terraform show -json ${PLAN_FILE} | jq -r '.resource_changes[] | select(.change.actions != ["no-op"]) | "\(.change.actions | join(" ")) \(.address)"'

    Confirm all 18 addresses match the expected list in **Apply 1** below.

        rm -f ${PLAN_FILE}

Stop if any pre-check fails. Push the Task 2 commit after the reviewer accepts both Task 1 and Task 2.

### Apply 1

Follow the procedure in **Ops console proof → Apply 1**, with these values:

- The branch moves to the unpark commit (`enable_database = true`, `desired_count = 1` in `infra/regions/au/env/staging.tfvars`).
- The `service_image` line in `staging.local.tfvars` is reused from **Pre-checks**.
- Run before-each-apply checks against the Task 2 SHA on origin.
- Plan to `${PLAN_FILE}`: confirm exactly the 18 addresses listed in **Ops console proof → Apply 1** (8 `module.rds[0]`, 4 `db_ops`, 6 `module.ingress`). Any other address is a stop.
- Apply the plan file:

        terraform apply -input=false ${PLAN_FILE} | grep --line-buffered -E ': (Creating|Still creating|Creation complete|Modifying|Still modifying|Modification complete|Destroying|Still destroying|Destruction complete)|Apply complete' | sed -l -E 's/ \[id=[^]]+\]//'

- Record the UTC completion time under evidence. Set `HARD_STOP_UTC` to 48 hours later. Rate: USD 0.0468 per hour.
- Delete the plan file: `rm -f ${PLAN_FILE}`.
- Wait until RDS instance is `available`:

        aws rds describe-db-instances --profile ${AWS_PROFILE} --db-instance-identifier ${DB_INSTANCE_ID} --query 'DBInstances[0].DBInstanceStatus' --output text

  Expected: `available`.

### One-offs

Run the one-off tasks in order on the freshly unparked database. Each step ends with the three **After a db-ops-container one-off** commands or their `service`-container equivalent.

Note: U1's bootstrap roles (`org_owner` and `community_admin` via `bootstrapOwner`) map to the full permission catalogue (`packages/policy/src/decide.ts:19,23`), which includes `people.view`, `people.manage`, `people.restricted.read`, and `service_times.manage`. No role step is needed for U1.

1. **`db-bootstrap` and `db-migrate`:**
   - Run `db-bootstrap` as in **Ops console proof → One-offs**: exit 0, stdout exactly one integer (`max_connections`), stderr empty.
   - Run `db-migrate` as in **Ops console proof → One-offs**: exit 0, stdout 19 `applied <tag>` lines for `0000_schemas` to `0018_wise_starfox` in journal order, then `done applied=19 total=19`, with stderr empty.

2. **`provision-owner` for U1:**
   As in the create step under **Ops console proof → One-offs** (runbook :3076), including its "Confirm secret name is free" command (:3065), with `${HELD_U1_EMAIL}` in place of `${HELD_EMAIL}`:
   - Confirm secret name is free:

         print -r -- "$(aws secretsmanager describe-secret --profile ${AWS_PROFILE} --secret-id ${PROVISION_SECRET_NAME} 2>&1 >/dev/null)" | grep -c ResourceNotFoundException

     Expected: `1`.

   - Create the provision secret:

         jq -n --arg o "${HELD_ORG_SLUG}" --arg c "${HELD_COMMUNITY_SLUG}" --arg e "${HELD_U1_EMAIL}" \
           '{organisationSlug: $o, communitySlug: $c, email: $e}' \
           | aws secretsmanager create-secret --profile ${AWS_PROFILE} \
             --name ${PROVISION_SECRET_NAME} --kms-key-id ${SECRETS_KEY_ARN} \
             --secret-string file:///dev/stdin >/dev/null

   - Run `provision-owner.js` as in **Ops console proof → One-offs**:

         PROVISION_SECRET_ARN=$(aws secretsmanager describe-secret --profile ${AWS_PROFILE} \
           --secret-id ${PROVISION_SECRET_NAME} --query 'ARN' --output text)

         TASK_ARN=$(aws ecs run-task \
           --profile ${AWS_PROFILE} \
           --cluster ${CLUSTER} \
           --task-definition ${SERVICE_TASK_DEFINITION} \
           --launch-type FARGATE \
           --network-configuration "awsvpcConfiguration={subnets=[${SUBNET}],securityGroups=[${TASK_SECURITY_GROUP}],assignPublicIp=ENABLED}" \
           --overrides "{\"containerOverrides\":[{\"name\":\"service\",\"command\":[\"node\",\"/app/provision-owner.js\"],\"environment\":[{\"name\":\"PROVISION_SECRET_ARN\",\"value\":\"${PROVISION_SECRET_ARN}\"}]}]}" \
           --query 'tasks[0].taskArn' --output text)

         aws ecs wait tasks-stopped --profile ${AWS_PROFILE} --cluster ${CLUSTER} --tasks ${TASK_ARN}

         aws ecs describe-tasks --profile ${AWS_PROFILE} --cluster ${CLUSTER} --tasks ${TASK_ARN} --query 'tasks[0].[containers[0].exitCode,stoppedReason]' --output text

         aws logs get-log-events --profile ${AWS_PROFILE} --log-group-name ${LOG_GROUP} --log-stream-name "service/service/${TASK_ARN##*/}" --query 'events[].message' --output text | tr '\t' '\n'

     Expected: exit 0, stdout `created`, stderr empty. `already_bootstrapped` is a stop.

   - Delete and verify secret:

         aws secretsmanager delete-secret --profile ${AWS_PROFILE} \
           --secret-id ${PROVISION_SECRET_NAME} --force-delete-without-recovery >/dev/null

         repeat 12; do gone=$(print -r -- "$(aws secretsmanager describe-secret --profile ${AWS_PROFILE} --secret-id ${PROVISION_SECRET_NAME} 2>&1 >/dev/null)" | grep -c ResourceNotFoundException); (( gone == 1 )) && break; sleep 5; done; print ${gone}

         unset PROVISION_SECRET_ARN TASK_ARN gone

     Expected: `1`. The owner passes `${HELD_COMMUNITY_SLUG}` privately to the developer.

3. **`billing-admin` one-offs:**
   Run from **Stripe billing proof → One-offs**:
   - `billing-admin settings` with `GST_BPS=1000`, `INCLUSIVE=true`, `TRIAL_DAYS=30`, `GRACE_DAYS=7`, `NOTE="admin-screens-proof"`: exit 0, stdout starts with `tax_rate `.
   - `billing-admin plan` with `PLAN_KEY=starter`, `LOOKUP_KEY=starter_monthly`, `TRIAL_ELIGIBLE=true`, and `ENTITLEMENTS="module.engagement,module.forms,module.content,module.giving,people.directory,people.households,groups.basic,communications.email,giving.one_off"`: exit 0, stdout `plan_set`.
   - `billing-admin seed-test-catalogue` once: exit 0, stdout `seeded`.
   - `billing-admin mode ${HELD_ORG_SLUG} self_serve`: exit 0, stdout `none`.

### Running-task check (assistant)

Follow **Ops console proof → Running-task check**:

Wait until the ECS service is stable:

    aws ecs wait services-stable --profile ${AWS_PROFILE} --cluster ${CLUSTER} --services ${SERVICE}

Check that the running task's image digest matches the pre-checked digest:

    SERVICE_TASK_ARN=$(aws ecs list-tasks --profile ${AWS_PROFILE} --cluster ${CLUSTER} --service-name ${SERVICE} --desired-status RUNNING --query 'taskArns[0]' --output text)

    aws ecs describe-tasks --profile ${AWS_PROFILE} --cluster ${CLUSTER} --tasks "${SERVICE_TASK_ARN}" --query 'tasks[0].containers[0].imageDigest' --output text

Expected: equals `${DIGEST}`.

Check container environment variable names:

    TASK_DEF_ARN=$(aws ecs describe-services --profile ${AWS_PROFILE} --cluster ${CLUSTER} --services ${SERVICE} --query 'services[0].taskDefinition' --output text)

    aws ecs describe-task-definition --profile ${AWS_PROFILE} --task-definition "${TASK_DEF_ARN}" --query 'taskDefinition.containerDefinitions[?name==`service`].environment[].name' --output text

Expected: output lists all four of `ADMIN_ORIGIN`, `BILLING_SECRET_ARN`, `MAIL_FROM_ADDRESS`, and `SES_CONFIGURATION_SET` (names only; never print values).

    unset SERVICE_TASK_ARN TASK_DEF_ARN

### M13–M18 (owner)

Run the M13–M18 schema and permission validation task on family `${OPS_TASK_DEFINITION}`, container `db-ops`:

    TASK_ARN=$(aws ecs run-task \
      --profile ${AWS_PROFILE} \
      --cluster ${CLUSTER} \
      --task-definition ${OPS_TASK_DEFINITION} \
      --launch-type FARGATE \
      --network-configuration "awsvpcConfiguration={subnets=[${SUBNET}],securityGroups=[${TASK_SECURITY_GROUP}],assignPublicIp=ENABLED}" \
      --overrides '{"containerOverrides":[{"name":"db-ops","command":["node","--input-type=module","-e","import{createDirectSql}from'\''@community-hub/db'\'';import{readFileSync}from'\''node:fs'\'';try{const pem=readFileSync('\''/app/certs/rds-ap-southeast-2-bundle.pem'\'','\''utf8'\'');const e=process.env;const sql=createDirectSql({host:e.PGHOST,port:Number(e.PGPORT),database:e.PGDATABASE,user:'\''identity'\'',password:e.PGPASSWORD_IDENTITY,ca:pem});const T=[['\''usage_facts_daily'\'',1,1,0,0,1,'\''*'\''],['\''groups'\'',1,1,0,0,1,'\''*'\''],['\''group_members'\'',1,1,1,0,1,'\''*'\''],['\''persons'\'',1,1,0,0,0,'\''age_basis,birthday_md,date_of_birth,email,email_bidx,family_name,given_name,household_id,phone,phone_bidx,version'\''],['\''households'\'',1,1,0,0,0,'\''label,version'\''],['\''household_keys'\'',1,1,0,0,0,'\'''\''],['\''life_events'\'',1,1,0,0,0,'\''event_date,event_type,notes,place,version'\''],['\''service_times'\'',1,1,0,0,0,'\''content_html,updated_at,version'\'']];let bad=0;const out=[];for(const [n,rls,frc,del,trn,upd,cols] of T){const k=await sql`select c.oid::int o,c.relrowsecurity r,c.relforcerowsecurity f from pg_class c join pg_namespace s on s.oid=c.relnamespace where s.nspname='\''app'\'' and c.relname=${n} and c.relkind='\''r'\''`;if(k.length!==1){bad++;out.push(n+'\'' exists false'\'');continue;}const o=k[0].o;const p=await sql`select has_table_privilege('\''app'\'',${o}::oid,'\''DELETE'\'') d,has_table_privilege('\''app'\'',${o}::oid,'\''TRUNCATE'\'') t,has_table_privilege('\''app'\'',${o}::oid,'\''UPDATE'\'') u`;const a=await sql`select a.attname::text n,has_column_privilege('\''app'\'',${o}::oid,a.attnum,'\''UPDATE'\'') u from pg_attribute a where a.attrelid=${o}::oid and a.attnum>0 and not a.attisdropped order by a.attname`;const got=a.filter(x=>x.u).map(x=>x.n).join('\'','\'');const want=cols==='\''*'\''?a.map(x=>x.n).join('\'','\''):cols;const ok=[k[0].r===!!rls,k[0].f===!!frc,p[0].d===!!del,p[0].t===!!trn,p[0].u===!!upd,got===want];const m=ok.filter(x=>!x).length;bad+=m;out.push(n+'\'' '\''+ok.map(x=>x?1:0).join('\'''\''));}const v=await sql`select count(*)::int c from pg_attribute a join pg_class c on c.oid=a.attrelid join pg_namespace s on s.oid=c.relnamespace where s.nspname='\''app'\'' and a.attname='\''version'\'' and c.relname in ('\''persons'\'','\''households'\'') and not a.attisdropped`;if(v[0].c!==2)bad++;out.push('\''version_columns '\''+v[0].c);const g=await sql`select count(*)::int c from pg_trigger t join pg_class c on c.oid=t.tgrelid join pg_namespace s on s.oid=c.relnamespace where s.nspname='\''app'\'' and c.relname='\''persons'\'' and t.tgname='\''persons_before_update'\'' and not t.tgisinternal`;if(g[0].c!==1)bad++;out.push('\''trigger '\''+g[0].c);const d=await sql`select pg_get_constraintdef(x.oid) d from pg_constraint x join pg_class c on c.oid=x.conrelid join pg_namespace s on s.oid=c.relnamespace where s.nspname='\''app'\'' and c.relname='\''custom_role_permissions'\'' and x.conname='\''custom_role_permissions_permission'\''`;const has=d.length===1&&['\''people.view'\'','\''people.manage'\'','\''service_times.manage'\''].every(w=>d[0].d.includes(w));if(!has)bad++;out.push('\''permission_check '\''+(has?1:0));out.push('\''mismatches '\''+bad);for(const l of out)console.log(l);if(bad!==0){await sql.end({timeout:1});process.exit(1);}await sql.end({timeout:1});}catch{console.error('\''fail'\'');process.exit(1);}"]}]}' \
      --query 'tasks[0].taskArn' --output text) && print ${#TASK_ARN}

Next run the three **After a db-ops-container one-off** commands:

    aws ecs wait tasks-stopped --profile ${AWS_PROFILE} --cluster ${CLUSTER} --tasks ${TASK_ARN}

    aws ecs describe-tasks --profile ${AWS_PROFILE} --cluster ${CLUSTER} --tasks ${TASK_ARN} --query 'tasks[0].[containers[0].exitCode,stoppedReason]' --output text

    aws logs get-log-events --profile ${AWS_PROFILE} --log-group-name ${LOG_GROUP} --log-stream-name "db-ops/db-ops/${TASK_ARN##*/}" --query 'events[].message' --output text | tr '\t' '\n'

Expected output: exit 0, exactly twelve lines in order:

    usage_facts_daily 111111
    groups 111111
    group_members 111111
    persons 111111
    households 111111
    household_keys 111111
    life_events 111111
    service_times 111111
    version_columns 2
    trigger 1
    permission_check 1
    mismatches 0

Each table line's six digits are, in order: RLS, FORCE, `DELETE`, `TRUNCATE`, table `UPDATE`, and the column `UPDATE` set, each `1` when matching the expected migration grant state.

### Browser sessions B0–B5

Browser work runs in sessions of 14 minutes or less in one tab, with every reload at `/`. At the time of this proof, access tokens lasted 15 minutes and the admin never refreshed them (spec A12). Since [ADR 0049](../adr/0049-staff-session-length.md) a staff session ends after 2 hours without use and 12 hours at most. If a session is not complete at 13 minutes, work stops and resumes in the next session.

**Code count rule:** Codes are capped at 5 per address per rolling 60 minutes. U1 signs in for B1–B5 and B7 (6 codes); U2 signs in for B6 and B8 (2 codes). The developer records request times. No address requests a 5th code within 60 minutes of its first in a window: B5 starts at least 60 minutes after B1's code; B7 starts at least 60 minutes after B2's code. Reserve sessions B4b and B5b each use one U1 code under the same rule. If a code does not arrive, wait out the 60-minute window; never resend.

**Second step:** every sign-in below is an email code followed by the second step (**SES sign-in proof → Second step**): the owner, not the developer, types the current authenticator code on "Confirm it's you". It costs no email code, so the code count rule is unchanged. U1's first sign-in (B1) and U2's first sign-in (B6) also set the app up by hand, on "Set up two-step sign-in". The developer does not reload between the email code and the second step: a reload loses the restricted token and costs another email code, which counts toward the cap. A code works once, so when two sign-ins by the same user are close together, the owner waits for the app to show the next code.

**Expected 4xx (not failures, subtracted from failed-request counts):**

- Browser `GET /favicon.ico` on the admin host (admin ships no favicon).
- For U2 in B6: 403 responses to people and household reads before grant, and whatever `/v1/access/capabilities` and `/v1/billing/status` return to a user without a grant (5xx is a stop).
- Any 401 after a token expires at a session's end.

**Browser sessions table:**

| #        | User | Work list                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             | Proofs           |
| -------- | ---- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------- |
| B0       | —    | Baseline: the developer opens `/` on the admin host in the proof profile. The agent records the console baseline (count of messages, by source host only) and sign-in's axe result (recorded, not required to be 0; spec A10) before sign-in.                                                                                                                                                                                                                                                                                                                                         | Baseline         |
| B1       | U1   | Sign in; type the slug; open General Settings → Billing; subscribe. The developer types the Stripe test card and the synthetic Checkout values by hand, declining every autofill. While the tab is on the admin origin (from sign-in to the click that opens Checkout, and again from arrival at `/?billing=done`, `apps/api/src/billing-routes.ts:254`), the agent records the distinct request hosts other than the admin host (count), the methods of requests to the API and auth hosts, CSP violations and CORS failures. Nothing is counted while the tab is on Stripe's pages. | P1, P2, P3 (1–2) |
| B2       | U1   | After the webhook check: sign in at `/` (email code, then the authenticator code); record `state` and `planKey` from the billing status response and stop unless `ok` and `starter`; the three nav items show; add the six adults in All Contacts; create the three households; add each household's adults.                                                                                                                                                                                                                                                                          | P3 (5), P4       |
| B3       | U1   | Add the two minors; link the guardian; add the two life events; save the Mass Times text, navigate away and back.                                                                                                                                                                                                                                                                                                                                                                                                                                                                     | P4, P6           |
| B4       | U1   | The A10 views at 1280px, light; P5 checks and screenshots; positive control: Family Details for `Tolland household` shows Pip Tolland and the guardian link (booleans).                                                                                                                                                                                                                                                                                                                                                                                                               | P5               |
| B5       | U1   | The A10 views at 375px, dark; P5 checks and screenshots; Users & Roles role-query assertions (no screenshot).                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | P5               |
| B4b, B5b | U1   | Reserve: only the unfinished part of B4 or B5.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | P5               |

**Synthetic data (spec A7):**

| Household           | Adults                      | Minors                                  | Links and events                                                                                                                                            |
| ------------------- | --------------------------- | --------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `Tolland household` | Mira Tolland, Owen Tolland  | Pip Tolland, date of birth `2016-03-14` | Guardian link Mira Tolland → Pip Tolland (all four rights). Life events: Mira, marriage, `2012-09-08`, place "Riverside chapel"; Pip, baptism, `2016-06-01` |
| `Barrah household`  | Hester Barrah, Ilan Barrah  | Wren Barrah, no date of birth           | —                                                                                                                                                           |
| `Vessey household`  | Corin Vessey, Tamsin Quarle | —                                       | —                                                                                                                                                           |

- Mass Times text: heading "Sunday" and line "Mass at 9:00 am".
- Custom role: key `proof_people`, permissions `people.view` and `people.manage` only.
- U2's added adult: Rafe Lindqvist.
- P7 minor-name test strings: `Pip Tolland`, `Wren Barrah`, `Pip`, `Wren`, `2016-03-14`.

**Expected results for B0–B5:**

- **B0 Baseline:** Console message count by source host recorded. Sign-in axe violations recorded.
- **B1 (P1, P2, P3 1–2):**
  - Published build (P1): served `index.html` names the one `assets/index-*.js` script in the bucket; exactly two distinct request hosts other than the admin host (API host and auth host; count 2); methods `POST` plus `OPTIONS` preflights; 0 CSP violations; 0 CORS failures.
  - Sign-in (P2): U1 signs in by email code from `/`, then sets up the authenticator app by hand on "Set up two-step sign-in" (U1's first sign-in); shell loads the community.
  - Checkout (P3 1–2): General Settings → Billing → subscribe; test card `4242 4242 4242 4242` and synthetic Checkout values; Checkout redirects to `/?billing=done`; admin strips query; "Payment received, your plan will appear shortly" shows once.
- **Webhook check (between B1 and B2, assistant):**
  Set `WINDOW_START_MS` before B1. Within 5 minutes of Checkout, check webhook outcomes in the service logs as in **Stripe billing proof → S4**:

      aws logs filter-log-events --profile ${AWS_PROFILE} --log-group-name ${LOG_GROUP} --start-time ${WINDOW_START_MS} --query 'events[].message' --output text | tr '\t' '\n' | jq -rR 'fromjson? | select(.message=="webhook") | "\(.stripeEventType) \(.outcome) \(.errorCode // "-")"' | sort | uniq -c

  Check key sets:

      aws logs filter-log-events --profile ${AWS_PROFILE} --log-group-name ${LOG_GROUP} --start-time ${WINDOW_START_MS} --query 'events[].message' --output text | tr '\t' '\n' | jq -rR 'fromjson? | select(.message=="webhook") | "\(.stripeEventType) \(keys | tostring)"' | sort -u

  Expected: `checkout.session.completed` shows `processed` with no `errorCode`; key set has exactly `["level","message","operation","organisationId","outcome","stripeEventId","stripeEventType"]`; any `failed` line or `errorCode` is a stop (Deviation 3). Stripe dashboard shows 2xx for deliveries.

- **B2 (P3 5, P4):**
  - Sign in at `/` (email code, then the authenticator code); `/v1/billing/status` returns `state` `ok` and `planKey` `starter` (stop unless both match).
  - All Contacts, Family Records, and Mass Times show in navigation.
  - Add 6 adults in All Contacts; create 3 households; add adults to households: all writes answer 2xx.
- **B3 (P4, P6):**
  - Add 2 minors; link guardian Mira → Pip (all 4 rights); add 2 life events: all writes answer 2xx.
  - Mass Times (P6): save text, navigate away and back, text persists.
- **B4 (P5, 1280px light):**
  - Views: General Settings and Billing, Module Toggles, Mass Times, All Contacts (Adults and Minors), Contact Details, Family Records, Family Details, and open forms.
  - Every shell screen: 0 axe violations, 0 counted console errors, 0 failed requests (minus expected 4xx).
  - Positive control: Family Details for `Tolland household` shows Pip Tolland and the guardian link (booleans true).
  - Screenshots captured with sidebar Community picker hidden by injected CSS.
- **B5 (P5, 375px dark):**
  - Same views at 375px dark: 0 axe violations, no sideways scroll, 0 counted console errors, 0 failed requests.
  - Users & Roles assertions (role queries only, no screenshot): one `h1`; grant, custom-role, built-in-role, and user-link lists render as `listitem`s; Revoke, Delete custom role, Create custom role, and Grant buttons present for U1; 0 axe violations; no sideways scroll.

### U2 (B6, H6, B7, B8)

Follow the restricted caller proof procedure:

1. **B6 (U2 first sign-in):**
   - Developer opens `/` in the proof profile and signs in as U2 (`${HELD_U2_EMAIL}`): the email code, then "Set up two-step sign-in", where the owner sets up the authenticator app by hand and types the code.
   - U2 has no grant. Confirm U2 sees no people screen.
   - Expected: U2 sees no people navigation item and cannot open people screens.
   - U2 signs out.

2. **A6 one-off (owner):**
   Owner runs the identity login query on `${OPS_TASK_DEFINITION}`, container `db-ops`:

       TASK_ARN=$(aws ecs run-task \
         --profile ${AWS_PROFILE} \
         --cluster ${CLUSTER} \
         --task-definition ${OPS_TASK_DEFINITION} \
         --launch-type FARGATE \
         --network-configuration "awsvpcConfiguration={subnets=[${SUBNET}],securityGroups=[${TASK_SECURITY_GROUP}],assignPublicIp=ENABLED}" \
         --overrides '{"containerOverrides":[{"name":"db-ops","command":["node","--input-type=module","-e","import{createDirectSql}from'\''@community-hub/db'\'';import{readFileSync}from'\''node:fs'\'';try{const pem=readFileSync('\''/app/certs/rds-ap-southeast-2-bundle.pem'\'','\''utf8'\'');const e=process.env;const sql=createDirectSql({host:e.PGHOST,port:Number(e.PGPORT),database:e.PGDATABASE,user:'\''identity'\'',password:e.PGPASSWORD_IDENTITY,ca:pem});const c=await sql`select count(*)::int c from identity.users`;if(c[0].c!==2){console.log('\''count '\''+c[0].c);await sql.end({timeout:1});process.exit(1);}const r=await sql`select id::text id from identity.users order by id desc limit 1`;console.log('\''count 2'\'');console.log(r[0].id);await sql.end({timeout:1});}catch{console.error('\''fail'\'');process.exit(1);}"]}]}' \
         --query 'tasks[0].taskArn' --output text) && print ${#TASK_ARN}

   The owner alone runs the three **After a db-ops-container one-off** commands:

       aws ecs wait tasks-stopped --profile ${AWS_PROFILE} --cluster ${CLUSTER} --tasks ${TASK_ARN}

       aws ecs describe-tasks --profile ${AWS_PROFILE} --cluster ${CLUSTER} --tasks ${TASK_ARN} --query 'tasks[0].[containers[0].exitCode,stoppedReason]' --output text

       aws logs get-log-events --profile ${AWS_PROFILE} --log-group-name ${LOG_GROUP} --log-stream-name "db-ops/db-ops/${TASK_ARN##*/}" --query 'events[].message' --output text | tr '\t' '\n'

   Expected: exit 0, stdout `count 2` followed by U2's UUID on the next line.
   The owner reports the exit code and the `count 2` line only. The owner passes U2's UUID privately to the developer.

   Before `${TASK_ARN}` is reused, the owner deletes that task's log stream and verifies:

       aws logs delete-log-stream --profile ${AWS_PROFILE} --log-group-name ${LOG_GROUP} --log-stream-name "db-ops/db-ops/${TASK_ARN##*/}"

       aws logs describe-log-streams --profile ${AWS_PROFILE} --log-group-name ${LOG_GROUP} --log-stream-name-prefix "db-ops/db-ops/${TASK_ARN##*/}" --query 'length(logStreams)' --output text

   Expected: describe prints `0`. Record yes.

3. **B7 (U1 grants role to U2):**
   - Developer signs in as U1 at `/`: the email code, then the owner types the current authenticator code.
   - Opens Users & Roles. Creates custom role `proof_people` with `people.view` and `people.manage` only (no `people.restricted.read`).
   - Checks that U2's id is not on the owner's grant line.
   - Pastes U2's id into Users & Roles → Grant with role `proof_people`.
   - Users & Roles assertions: grant list has one more item than before; assertions pass (P7 step 3).
   - U1 signs out. A reload at `/` asks for sign-in (P9).

4. **B8 (U2 restricted checks and adult add):**
   - Developer signs in as U2 at `/`: the email code, then the owner types the current authenticator code.
   - P7 checks:
     - All Contacts has no Minors button.
     - Family Records shows the alert "Household names and children are hidden for your role."
     - Every household cell holds the restricted marker labelled "Household name hidden for your role".
     - Every `households/list` response row has `label: null`.
     - Every `people/list` item U2 receives has `isMinor` false.
     - The `households/read` response for `Tolland household` has no `minors` key and no guardian link to a minor.
     - Family Details shows no minor, no guardian row, and no date of birth.
     - None of the minor-name strings (`Pip Tolland`, `Wren Barrah`, `Pip`, `Wren`, `2016-03-14`) appears in page text (`innerText.includes` per string).
     - Contact Details, Family Records, and Family Details pass the A10 checks at 1280px light and 375px dark (0 axe violations, no sideways scroll, 0 counted console errors, 0 unexpected failed requests). Captured with Community picker and target-household select hidden.
   - P8 write as U2:
     - U2 adds adult Rafe Lindqvist. The write answers 2xx, and Rafe Lindqvist appears.
   - P9 sign out:
     - U2 signs out. A reload at `/` asks for sign-in.

### Abort or hard stop

1. Stop the proofs.
2. If a test subscription exists, cancel it and check its delivery, as in **Close-out** step 1.
3. Remove the `service_image` line from the local file and check it, as in **Close-out** step 3.
4. Make the re-park commit (`enable_database = false` and `desired_count = 0`, equal to `main`'s file) and push it after review.
5. Run **Apply 2**.

The hard stop is 48 hours after Apply 1 completion, and the owner runs the re-park at that time even if proofs remain.

### Close-out

1. **Cancel subscription and delivery check (owner and assistant):**
   - In Stripe dashboard: owner cancels the test subscription immediately.
   - Within 5 minutes, assistant checks service logs as in **Stripe billing proof → S9**:

         aws logs filter-log-events --profile ${AWS_PROFILE} --log-group-name ${LOG_GROUP} --start-time ${WINDOW_START_MS} --query 'events[].message' --output text | tr '\t' '\n' | jq -rR 'fromjson? | select(.message=="webhook") | "\(.stripeEventType) \(.outcome) \(.errorCode // "-")"' | grep 'customer.subscription.deleted'

     Expected: `customer.subscription.deleted processed -`.

   - Owner checks Stripe dashboard: delivery answered 2xx (yes/no). Cancelling before re-park ensures Stripe does not retry against a parked host.

2. **Evidence and re-park commits:**
   - Record proof evidence (Task 3 commit).
   - Re-park commit (Task 4): `enable_database = false` and `desired_count = 0` in `infra/regions/au/env/staging.tfvars`.

3. **Remove `service_image` line:**
   The owner removes the `service_image` line from `infra/regions/au/env/staging.local.tfvars` and checks, from `infra/regions/au`:

       grep -c '^service_image' env/staging.local.tfvars

   Expected: `0`.

4. **Apply 2.** Run the re-park apply below.

### Apply 2

Follow **Ops console proof → Apply 2** from `infra/regions/au` on the pushed Task 4 SHA:

1. Initialize Terraform with the staging backend:

        terraform init -backend-config=backend/staging.hcl -lockfile=readonly

2. Plan to the saved file outside the repository:

        terraform plan -no-color -var-file=env/staging.tfvars -var-file=env/staging.local.tfvars -out=${PLAN_FILE} -input=false | grep --line-buffered '^Plan:'

   Expected: `Plan: 0 to add, 0 to change, 18 to destroy.`

   Confirm the 18 destroyed addresses match the same addresses created in Apply 1:

        terraform show -json ${PLAN_FILE} | jq -r '.resource_changes[] | select(.change.actions != ["no-op"]) | "\(.change.actions | join(" ")) \(.address)"'

3. Apply that file:

        terraform apply -input=false ${PLAN_FILE} | grep --line-buffered -E ': (Destroying|Still destroying|Destruction complete)|Apply complete' | sed -l -E 's/ \[id=[^]]+\]//'

4. Delete the plan file:

        rm -f ${PLAN_FILE}

5. Confirm staging is parked (read back):

        aws rds describe-db-instances --profile ${AWS_PROFILE} --region ap-southeast-2 --query 'length(DBInstances)' --output text

        aws ecs list-clusters --profile ${AWS_PROFILE} --region ap-southeast-2 --query 'length(clusterArns)' --output text

   Expected: `0` for both.

6. Unset held values:

        unset HELD_U1_EMAIL HELD_U2_EMAIL HELD_ORG_SLUG HELD_COMMUNITY_SLUG PROOF_EMAIL PROOF_NAME DIGEST WINDOW_START_MS

        print ${#HELD_U1_EMAIL} ${#HELD_U2_EMAIL} ${#HELD_ORG_SLUG} ${#HELD_COMMUNITY_SLUG}

   Expected: `0 0 0 0`.

7. Confirm plan is empty:

        terraform plan -no-color -var-file=env/staging.tfvars -var-file=env/staging.local.tfvars -input=false

   Expected: `No changes. Your infrastructure matches the configuration.`

8. Record the re-park (Task 5).

### Evidence

- **Pre-checks (before the unpark):**
  - publish and admin-publish: success for b5b017d. Latest build: yes.
  - Image scan: COMPLETE, 0 critical, 0 high.
  - Served build: yes (the served index names the one script in the bucket).
  - A3: API origin yes, auth origin yes.
  - SES: domain identity, DKIM and MAIL FROM SUCCESS. Production access false, so SES was in sandbox. Both sign-in addresses SUCCESS.
  - Stripe dashboard checks: not recorded.
  - Parked before Apply 1: 0 RDS instances, 0 clusters.
- Deploy b5b017d3ab745cf4339892ab591c04607c2146b3 (contains cfcf3f7). Digest sha256:d838fb83e69d0c60744caf04153a6e393cb08f48e9108f22da331d1e7610dae1. Scan: 0 critical, 0 high. 19 migration tags.
- Apply 1 at `8a9e016` (the Task 2 commit): plan 18 to add, and the 18 printed addresses matched (module.rds[0] 8, module.ingress 6, db_ops 4). 18 added. Cost clock start about 2026-11-09T22:05Z. Hard stop about 2026-11-11T22:05Z (cost clock start plus 48 hours).
- One-offs, all exit 0:
  - bootstrap ok; migrate done applied=19 total=19; provision created, secret deleted yes.
  - billing: tax_rate, plan_set, seeded, none.
- Running-task check: 1 of 1 running; ADMIN_ORIGIN, BILLING_SECRET_ARN, MAIL_FROM_ADDRESS and SES_CONFIGURATION_SET present.
- M13–M18: all eight tables 111111, version_columns 2, trigger 1, permission_check 1, mismatches 0.
- B0: 1 console message (admin host, favicon 404). Sign-in: 0 axe violations.
- P1: served index names the one bucket script. Request hosts other than admin: 2 (API and auth). Plus the single Checkout navigation request, which is the click that opens Checkout. Methods: POST. 0 CSP violations, 0 CORS failures. In B1, one duplicate request to start the email code was cancelled by the browser (net::ERR_ABORTED); the request that counted returned 204. Console errors in B1: favicon only.
- P2: U1 signed in by code.
- P3: Checkout returned and showed "Payment received" once, with the query stripped.
- S4: checkout.session.completed processed -, key set exact. customer.subscription.created and invoice.paid were ignored. Stripe dashboard delivery status: not recorded (the result is from the service log).
- P3(5): status ok / starter.
- P4: 6 adults (201), 3 households (201), 6 adds to households (200), 2 minors (201), guardian Mira→Pip with all four rights, 2 life events (201).
- P6: Mass Times saved (200) and persisted after navigating away and back.
- P5:
  - 1280px light: 16 views and forms, 0 axe violations, no sideways scroll, 0 failed requests. Positive control (Pip and the guardian link shown) true. Mass Times showed 1 color-contrast result while still loading and 0 on the recheck.
  - 375px dark: 16 views and forms, same results. U1 console errors at both widths: favicon only.
  - Both widths covered the same 16 views (16 screenshots each). Billing is inside General Settings, not a separate view. B2–B5 finished about 12 minutes after B1's code, inside the 15-minute access token.
  - Users & Roles: one h1; lists as listitems; Revoke, Create custom role and Grant present; 0 axe violations; no sideways scroll.
- P7:
  - B6: U2 has no people nav. The expected 403s on capabilities, billing status and grants list, with no 5xx.
  - A6: count 2, log stream deleted (0).
  - B7: proof_people created (people.view and people.manage only) and granted (200). Grants went from 2 to 3. Delete custom role present. 0 axe at 1280 and 375. U2's id was compared with the owner's grant line before the grant and was not on it.
  - B8: no Minors button; alert text shown; the exact text "Household name hidden for your role" in all 3 cells, as an aria-label, a title or visible text; whether it is the accessible name: not recorded.
  - households/list: 3 rows, label null. people/list: 6 items, isMinor false.
  - Tolland read (the household with the minor Pip): no minors key, guardians empty, label null. Barrah read as U2: not recorded.
  - Tolland Family Details: no minor, guardian or date of birth. Minor strings (Pip Tolland, Wren Barrah, Pip, Wren, 2016-03-14): 0 of 5 in All Contacts, Family Records and Tolland Family Details. 2018-07-02 and Barrah Family Details as U2: not recorded.
  - Contact Details, Family Records and Family Details: 0 axe at 1280 light and 375 dark, no sideways scroll, 0 failed requests. Console errors: favicon, plus one each time U2 loaded the shell, from the grants list 403 (the follow-up in the pull request).
- P8: Rafe Lindqvist created (201) and shown.
- P9: U1 and U2 sign-out, then a reload asks for sign-in.
- S9: customer.subscription.deleted processed -, HTTP 200.
- Screenshots kept: 39. The script hid the community picker in all 39. All 39 were checked by text recognition for addresses, slugs, hostnames and ids, and none was found; 8 were also checked by eye.
- **Deviations (run by the project owner):**
  - Abdus ran the run in place of the developer. The browser was a separate Playwright-driven Chrome for Testing window, not the playwriter profile. The sign-in page's CSP blocks injecting axe any other way.
  - B2–B5 ran inside the B1 sign-in. U1 used 2 codes in total (B1 and B7), and U2 used 2 (B6 and B8). These are email codes: the run was before `Two-factor for staff`, so no sign-in had a second step.
  - The Add minor form requires a date of birth and pre-selects a guardian. So Wren Barrah has the date 2018-07-02, and Hester was auto-selected with no rights ticked.
  - P1: Playwright doesn't see CORS preflights, so OPTIONS isn't counted. 0 CORS failures were logged.
  - The restricted alert renders with role="status", not role="alert". Its text is exact.
  - Users & Roles has no user-link list because no links exist, so it was recorded as not present.
  - Apply 2 ran from main (b5b017d), which is already parked, not from the Task 4 SHA. Task 4 commits the parked file (`eb52f64`).
- **Verified on staging:**
  - `usage-facts`: verified on staging by M13 only (has no admin screen)
  - `Groups`: verified on staging by M14 only (has no admin screen)
  - `All Contacts admin`: verified on staging by M15, P4, P5, P7 and P8
  - `Family Records`: verified on staging by M16, P4, P5 and P7
  - `Life events`: verified on staging by M17, P4 and P5
  - `Mass Times`: verified on staging by M18, P5 and P6
  - `admin-screens-restyle`: verified on staging by B0, P1, P2, P3, P4, P5, P6, P7, P8 and P9
- **Re-park (Apply 2):**
  - Apply 2 ran from `main` at `b5b017d`, which was already parked. The Task 4 commit `eb52f64` makes `staging.tfvars` equal to `main`'s byte for byte.
  - Subscription cancelled; S9 answered 2xx.
  - `service_image` lines: 0.
  - Apply 2: plan 18 to destroy, with the same counts by group as Apply 1 (4, 6 and 8); the addresses were not compared one by one. 0 added, 0 changed, 18 destroyed.
  - Plan file removed: yes. RDS: 0. Clusters: 0. Held variable lengths: 0 0 0 0. Final plan: No changes.
  - Cost clock end: about 2026-11-10T00:25Z. Up for about 2 hours 20 minutes (clock start about 2026-11-09T22:05Z), so about USD 0.11 at USD 0.0468 an hour. The total is computed from the hourly rate, not read from a bill.

## People and two-factor proof

This section is the operator path for the people and two-factor proof on staging (`docs/specs/2026-12-03-people-and-2fa-proof.md`, plan `docs/plans/2026-12-03-people-and-2fa-proof.md`). It closes open items C1 to C9 (`Contact delete`, `Family Records parity`, `Add Adult create`, `User invitations`, `Users & Roles people details`, `Children's data access`, `Two-factor for staff`, `Staff 2FA recovery`, `Staff 2FA set-up code`) and checks migrations `0019` to `0026` (M19 to M26) plus live proofs P1 to P15 and checks B10 and B13.

The project owner runs every apply, ECS one-off, secret step, SES check, Stripe check, and ops console step. The reviewer agent is read-only on AWS and drives the developer's Brave proof profile through playwriter under spec B9. The developer creates the proof profile, authenticates with the authenticator app and Windows Hello, opens the emailed invitation link in tab B, and types addresses, codes, the community slug, and synthetic Checkout values. The implementer writes only repo commits.

**Deviations from the spec:**

1. Passkey registration moves into S1, and P7 anchors to S7's own passkey sign-in. This keeps U1 to two email codes (S1, S8); S2 proves the first passkey-only sign-in (P6), and S7 waits more than 5 and at most 9 minutes after its own passkey sign-in for P7.
2. `access.permission.denied` in B13: after U2 accepts in P9, the admin opens Users & Roles and calls `POST /v1/access/grants/list`, which writes one `access.permission.denied` row (`apps/admin/src/accept-invitation.tsx:147`, `apps/admin/src/users-roles.tsx:523,630`, `apps/api/src/access-routes.ts:870-872`).
3. B13's two-organisation scoping check relies on the existing policy suite (`packages/db/test/audit-events.integration.test.ts:1064-1088`); Appendix B checks live counts for this run's organisation.
4. Synthetic phone numbers are not committed (spec B11 forbids any phone number in this runbook or the PR). The developer keeps the three reserved ACMA drama-range values for A-U2 and H-3's emergency contacts in a private note.
5. P15's call-back check: because A-U2's synthetic phone cannot receive a call, the owner calls the developer back on the number he already holds and used in S1 (spec O3), recorded yes/no without the number.
6. Three Views in P7: S7 performs three Views (Tilly's name, the baptism place, Kit's name), matching spec B13's count of three `people.minor.field_viewed` rows.

### General rules

The opening paragraph of **Staging proof run** and **Admin screens proof → General rules** applies: the owner applies, the assistant is read-only, and a failed proof or a second failure on the same step is a stop and a re-park before further attempts.

The 24-hour target and 48-hour stop are measured from Apply 1 completion to the start of the re-park apply (`USD 0.0468` per hour: about `USD 1.12` at 24 hours, `USD 2.25` at 48 hours). At the 48-hour limit the owner re-parks even if proofs remain.

Browser work runs in the **Browser sessions** table below. Tab A is U1; tab B is U2, opened as a new tab at `/` and never duplicated from tab A (isolated session storage). Every reload is at `/`, because deep links return 403 on reload. The theme uses `community-hub.theme` in browser storage followed by a reload at `/`, and viewport width comes from browser size (no media emulation). The `second_factor` session lives in page memory only (`apps/admin/src/second-factor.tsx:13-16`), so no reload happens during sign-in.

The reviewer agent never reads or prints a set-up code, TOTP secret or QR, backup code, email code, invitation link or fragment, access token, sign-out handle, request URL, page text, session storage, or internal id, and never captures set-up, backup-code, TOTP-setup, sign-in second-factor, Users & Roles, or ops console screens (spec B9, B10, B11).

One-offs never overlap: `ops-operator` and `provision-owner` share `${PROVISION_SECRET_NAME}` and are never run at the same time. A Spot interruption is not a failure (rerun once). Every `filter-log-events` call carries `--start-time`.

Unchanged steps refer by subsection name to **Ops console proof**, **Stripe billing proof**, **Admin screens proof**, **Apply product migrations**, **Provision the first owner**, **Row counts**, [`ops-operator.md`](ops-operator.md), and [`ops-second-factor-reset.md`](ops-second-factor-reset.md). This run uses `${DEPLOY_SHA}` containing `ff7a54e`, 27 migration tags (`0000_schemas` to `0026_hot_centennial`), and CI jobs `publish` and `admin-publish`.

Before any command that uses a held value, run `setopt pipefail`. One pasteable zsh command per indented block, `${VAR}` (`${VAR}:text`, never `$VAR:text`), no inline `#` comments inside command strings, new prose writes an at-sign as `$'\x40'`, and millisecond timestamps use `$(( $(date +%s) * 1000 ))`. Evidence records counts, statuses, HTTP codes, booleans, SHAs, digests, resource addresses, and yes/no facts only.

### Shell variables

Reuse **Admin screens proof → Shell variables** and **Ops console proof → Shell variables**. Hold all values in the shell and never print or record them:

| Variable                  | Meaning                                                                         |
| ------------------------- | ------------------------------------------------------------------------------- |
| `${HELD_U1_EMAIL}`        | Verified U1 first-owner email entered at silent prompt (never recorded)         |
| `${HELD_U2_EMAIL}`        | Verified U2 invitee email entered at silent prompt (never recorded)             |
| `${HELD_OP_EMAIL}`        | Verified OP `platform_security` email entered at silent prompt (never recorded) |
| `${OPS_HOST}`             | Ops hostname (`ops.au.${ZONE_NAME}`)                                            |
| `${ADMIN_HOST}`           | Admin hostname (`admin.${ZONE_NAME}`)                                           |
| `${HELD_ORG_SLUG}`        | Organisation synthetic slug (`proof-$(openssl rand -hex 4)`)                    |
| `${HELD_COMMUNITY_SLUG}`  | Community synthetic slug (`proof-$(openssl rand -hex 4)`)                       |
| `${ORG_SLUG}`             | Held equal to `${HELD_ORG_SLUG}` for Appendix B (never recorded)                |
| `${PROOF_EMAIL}`          | Synthetic email for Checkout (`proof-billing$'\x40'example.com`)                |
| `${PROOF_NAME}`           | Synthetic name for Checkout (`Proof$(openssl rand -hex 4)`)                     |
| `${HELD_ENROLMENT_CODES}` | zsh array holding OP's generated enrolment code                                 |
| `${DEPLOY_SHA}`           | Commit SHA of latest `main` containing `ff7a54e`                                |
| `${DIGEST}`               | ECR image digest for `${DEPLOY_SHA}` (length 71; digest may be recorded)        |
| `${WINDOW_START_MS}`      | Proof window start in epoch milliseconds (set before S2; never recorded)        |
| `${HARD_STOP_UTC}`        | Apply 1 completion plus 48 hours                                                |

Initialize shell variables and prompt silently for the three held email addresses:

    setopt pipefail

    ADMIN_HOST="admin.${ZONE_NAME}"

    OPS_HOST="ops.au.${ZONE_NAME}"

    HELD_ENROLMENT_CODES=()

    HELD_ORG_SLUG="proof-$(openssl rand -hex 4)"

    HELD_COMMUNITY_SLUG="proof-$(openssl rand -hex 4)"

    PROOF_EMAIL=proof-billing$'\x40'example.com

    PROOF_NAME="Proof$(openssl rand -hex 4)"

    read -rs "HELD_U1_EMAIL?Verified U1 email: "

    print

    read -rs "HELD_U2_EMAIL?Verified U2 email: "

    print

    read -rs "HELD_OP_EMAIL?Verified OP email: "

    print

Every held variable stays set until the closing `unset` at close-out.

### Before the unpark (owner and developer, parked)

**Already passed on 2026-12-03 (owner; recorded, no re-check needed unless changed):**

- SES recipient verification: 3 of 3 addresses (`${HELD_U1_EMAIL}`, `${HELD_U2_EMAIL}`, `${HELD_OP_EMAIL}`) showed status `SUCCESS` (owner O2).
- Billing secret (`${BILLING_SECRET_ID}`): holds test-mode values (`whsec_` and `rk_test_` checks `true`, owner O5).

**Still due before the unpark (yes/no, stop on any no):**

1. **Stripe dashboard (owner, test mode, parked):** the four checks in **Stripe billing proof → Stripe dashboard** pass.
2. **Developer proof setup:** a dedicated Brave profile exists with playwriter as its only extension, Brave Shields off for `https://${ADMIN_HOST}`, and no saved addresses or cards; the phone authenticator app and Windows Hello are ready; the three synthetic phone values sit only in the developer's private note.
3. **Owner authenticators:** two distinct user-verified authenticators are ready for OP enrolment, with no existing ops-site passkey.

### Pre-checks

Hold `${DEPLOY_SHA}` as the latest `main` commit containing `ff7a54e`:

    git fetch origin

    DEPLOY_SHA=$(git rev-parse origin/main)

    git merge-base --is-ancestor ff7a54e ${DEPLOY_SHA} && print ok

Expected: `ok`.

Run all pre-checks before spend (assistant and owner; any failure is a stop):

1. **Branch ancestors (assistant):**

       git merge-base --is-ancestor origin/main HEAD && git merge-base --is-ancestor ${DEPLOY_SHA} HEAD && print ok

   Expected: `ok` (linear history; if `origin/main` moved, rebase before Apply 1 — the last rebase).

2. **Infrastructure diff from `57b2d3d` (assistant):**

       git log --oneline 57b2d3d..${DEPLOY_SHA} -- infra/

   Expected: prints **only** `bf3f7d3` (adds `ADMIN_ORIGIN` to the task-definition environment). Stop if any other commit appears.

3. **Latest `main` build for `publish` and `admin-publish` (assistant):** run **Admin screens proof → Pre-checks** step 3 for `${DEPLOY_SHA}` -> `yes` (both `publish` and `admin-publish` succeeded and `${DEPLOY_SHA}` is the newest `main` push run).

4. **Image digest and scan (assistant):** run **Admin screens proof → Pre-checks** steps 4–5 for `${DEPLOY_SHA}` -> digest length `71`, scan `COMPLETE`, `CRITICAL` `0`.

5. **Migration journal tags at `${DEPLOY_SHA}` (assistant):**

       git show ${DEPLOY_SHA}:packages/db/drizzle/meta/_journal.json | jq -r '.entries[].tag'

   Expected: 27 tags in order, `0000_schemas` to `0026_hot_centennial`.

6. **SES domain checks (assistant, read-only):** as in **Admin screens proof → Pre-checks** step 7 (domain identity and DKIM `SUCCESS`, MAIL FROM `SUCCESS`, account production access `False`).

7. **A3 admin build targets (owner, own shell, yes/no only, never printed):** run **Admin screens proof → Pre-checks** step 8 (`ADMIN_API_ORIGIN` matches `https://${API_HOST}`, `ADMIN_AUTH_ORIGIN` matches `https://${AUTH_HOST}`) -> `yes` twice.

8. **Served build (owner):** as in **Admin screens proof → Pre-checks** step 9 -> `yes`.

9. **Confirm staging is parked (assistant):** as in **Admin screens proof → Pre-checks** step 10 (`0` RDS instances, `0` ECS clusters).

10. **Write `service_image` in `infra/regions/au/env/staging.local.tfvars` (owner):** from `infra/regions/au`, write `service_image` using **SES sign-in proof → Apply 1**, then confirm count `1`:

        grep -c '^service_image' env/staging.local.tfvars

    Expected: `1`.

11. **Lockless plan (assistant):** from `infra/regions/au` on the pushed unpark commit as in **Admin screens proof → Pre-checks** step 12 -> `Plan: 18 to add, 0 to change, 0 to destroy.`, matching the 18 addresses in **Ops console proof → Apply 1**.

### Apply 1

Follow **Ops console proof → Apply 1** with `enable_database = true` and `desired_count = 1` in `infra/regions/au/env/staging.tfvars` and `service_image` in `staging.local.tfvars` (sets the B1 digest in the same plan as `bf3f7d3`, per **Apply order for `Two-factor for staff`**). Confirm the exact 18 addresses (8 `module.rds[0]`, 4 `db_ops`, 6 `module.ingress`). Record the UTC completion time and set `${HARD_STOP_UTC}` to 48 hours later (`USD 0.0468` per hour). Delete `${PLAN_FILE}` and wait until `${DB_INSTANCE_ID}` is `available`.

### Running-task check (assistant)

Wait for ECS service stability, then confirm **every** running task reports `${DIGEST}` (**Apply order for `Staff 2FA set-up code`**, spec B3):

    aws ecs wait services-stable --profile ${AWS_PROFILE} --cluster ${CLUSTER} --services ${SERVICE}

    TASK_ARNS=($(aws ecs list-tasks --profile ${AWS_PROFILE} --cluster ${CLUSTER} --service-name ${SERVICE} --desired-status RUNNING --query 'taskArns[]' --output text))

    aws ecs describe-tasks --profile ${AWS_PROFILE} --cluster ${CLUSTER} --tasks ${TASK_ARNS} --query 'tasks[].containers[0].imageDigest' --output text

Expected: at least one digest, and every running task reports `${DIGEST}`. **Stop** if any running task reports another digest.

Then run the names-only environment query in **Admin screens proof → Running-task check** and confirm `ADMIN_ORIGIN`, `BILLING_SECRET_ARN`, `MAIL_FROM_ADDRESS`, `SES_CONFIGURATION_SET`, and `OPS_HOSTNAME` appear (names only; never print values).

    unset TASK_ARNS

### One-offs

Run these numbered steps in order. Each one-off ends with the three **After** commands (**Staging proof run → One-off network** / **Admin screens proof → M13–M18**). Never run `ops-operator` and `provision-owner` at the same time (shared `${PROVISION_SECRET_NAME}`): each must create, run, force-delete, and verify deletion before the next starts.

**Stop rule for marking:** do **not** run step 5 (`provision-owner`) unless **Running-task check** showed every running task on `${DIGEST}` **and** step 2 (`db-migrate`) printed `done applied=27 total=27`.

1. **`db-bootstrap` (owner):** as in **Ops console proof → One-offs**: exit `0`, stdout one integer (`max_connections`), stderr empty.

2. **`db-migrate` (owner):** as in **Ops console proof → One-offs**: exit `0`, stdout 27 `applied <tag>` lines (`0000_schemas` to `0026_hot_centennial`), then `done applied=27 total=27`, stderr empty. **Stop** unless `done applied=27 total=27`.

3. **M19–M26 catalogue check (owner):** run on family `${OPS_TASK_DEFINITION}`, container `db-ops`:

       TASK_ARN=$(aws ecs run-task \
         --profile ${AWS_PROFILE} \
         --cluster ${CLUSTER} \
         --task-definition ${OPS_TASK_DEFINITION} \
         --launch-type FARGATE \
         --network-configuration "awsvpcConfiguration={subnets=[${SUBNET}],securityGroups=[${TASK_SECURITY_GROUP}],assignPublicIp=ENABLED}" \
         --overrides '{"containerOverrides":[{"name":"db-ops","command":["node","--input-type=module","-e","import { createDirectSql } from '\''@community-hub/db'\''; import { readFileSync } from '\''node:fs'\''; function sqlstate(err) { if (typeof err !== '\''object'\'' || err === null) return undefined; let c = err; if (typeof c.code !== '\''string'\'') { if (typeof c.cause !== '\''object'\'' || c.cause === null) return undefined; c = c.cause; } if (typeof c.code !== '\''string'\'' || !/^[0-9A-Z]{5}$/.test(c.code)) return undefined; if (c.name !== '\''PostgresError'\'' && !('\''severity'\'' in c)) return undefined; return c.code; } const e = process.env; let sql; try { if (!e.PGHOST || !e.PGPORT || !e.PGDATABASE || !e.PGPASSWORD_IDENTITY) { console.error('\''env'\''); process.exitCode = 1; } else { const pem = readFileSync('\''/app/certs/rds-ap-southeast-2-bundle.pem'\'', '\''utf8'\''); sql = createDirectSql({ host: e.PGHOST, port: Number(e.PGPORT), database: e.PGDATABASE, user: '\''identity'\'', password: e.PGPASSWORD_IDENTITY, ca: pem, }); let bad = 0; const out = []; const rec = (name, actual, expected) => { if (actual !== expected) bad += 1; out.push(`${name} ${actual} ${expected}`); }; const getTable = async (schema, table) => { const rows = await sql` select c.oid::text as o, c.relrowsecurity as r, c.relforcerowsecurity as f from pg_class c join pg_namespace s on s.oid = c.relnamespace where s.nspname = ${schema} and c.relname = ${table} and c.relkind = '\''r'\'' `; return rows.length === 1 ? rows[0] : null; }; const updCols = async (role, oid) => { const cols = await sql` select a.attname::text as n, has_column_privilege(${role}, ${oid}::oid, a.attnum, '\''UPDATE'\'') as u from pg_attribute a where a.attrelid = ${oid}::oid and a.attnum > 0 and not a.attisdropped order by a.attname `; const got = cols.filter((x) => x.u).map((x) => x.n).join('\'','\''); return got === '\'''\'' ? '\''none'\'' : got; }; const inv = await getTable('\''app'\'', '\''invitations'\''); if (inv === null) { rec('\''app.invitations_privs'\'', '\''missing'\'', '\''1100'\''); rec( '\''app.invitations_upd_cols'\'', '\''missing'\'', '\''accepted_user_id,closed_at,custom_role_id,expires_at,last_sent_at,person_id,resend_count,status,token_hash'\'', ); } else { const p = await sql` select has_table_privilege('\''app'\'', ${inv.o}::oid, '\''UPDATE'\'') as u, has_table_privilege('\''app'\'', ${inv.o}::oid, '\''TRUNCATE'\'') as t `; const actual = `${inv.r ? 1 : 0}${inv.f ? 1 : 0}${p[0].u ? 1 : 0}${p[0].t ? 1 : 0}`; rec('\''app.invitations_privs'\'', actual, '\''1100'\''); rec( '\''app.invitations_upd_cols'\'', await updCols('\''app'\'', inv.o), '\''accepted_user_id,closed_at,custom_role_id,expires_at,last_sent_at,person_id,resend_count,status,token_hash'\'', ); } const mem = await getTable('\''app'\'', '\''organisation_members'\''); if (mem === null) { rec('\''app.organisation_members_privs'\'', '\''missing'\'', '\''11000'\''); rec('\''app.organisation_members_upd_cols'\'', '\''missing'\'', '\''none'\''); } else { const p = await sql` select has_table_privilege('\''app'\'', ${mem.o}::oid, '\''UPDATE'\'') as u, has_table_privilege('\''app'\'', ${mem.o}::oid, '\''DELETE'\'') as d, has_table_privilege('\''app'\'', ${mem.o}::oid, '\''TRUNCATE'\'') as t `; const actual = `${mem.r ? 1 : 0}${mem.f ? 1 : 0}${p[0].u ? 1 : 0}${p[0].d ? 1 : 0}${p[0].t ? 1 : 0}`; rec('\''app.organisation_members_privs'\'', actual, '\''11000'\''); rec('\''app.organisation_members_upd_cols'\'', await updCols('\''app'\'', mem.o), '\''none'\''); } for (const [tbl, con] of [ ['\''community_role_grants'\'', '\''community_role_grants_member_fk'\''], ['\''organisation_role_grants'\'', '\''organisation_role_grants_member_fk'\''], ['\''user_links'\'', '\''user_links_member_fk'\''], ]) { const fks = await sql` select x.convalidated as v from pg_constraint x join pg_class c on c.oid = x.conrelid join pg_namespace s on s.oid = c.relnamespace join pg_class rc on rc.oid = x.confrelid join pg_namespace rs on rs.oid = rc.relnamespace where s.nspname = '\''app'\'' and c.relname = ${tbl} and x.conname = ${con} and x.contype = '\''f'\'' and rs.nspname = '\''app'\'' and rc.relname = '\''organisation_members'\'' `; const actual = fks.length === 1 ? `1,${fks[0].v ? 1 : 0}` : `${fks.length},na`; rec(`fk_${con}`, actual, '\''1,0'\''); } for (const [tbl, expected] of [ [ '\''persons'\'', '\''age_basis,birthday_md,date_of_birth,deleted_at,deleted_by,email,email_bidx,family_name,given_name,household_id,phone,phone_bidx,source,status,version'\'', ], ['\''households'\'', '\''deleted_at,deleted_by,emergency_contacts,label,status,version'\''], ]) { const t = await getTable('\''app'\'', tbl); if (t === null) { rec(`app.${tbl}_upd_cols`, '\''missing'\'', expected); } else { rec(`app.${tbl}_upd_cols`, await updCols('\''app'\'', t.o), expected); } } for (const fn of [ '\''purge_deleted_persons'\'', '\''purge_deleted_households'\'', '\''user_in_other_organisation'\'', '\''record_support_factor_reset'\'', ]) { const fns = await sql` select p.oid::text as o, p.prosecdef as sd, r.rolname as owner from pg_proc p join pg_namespace s on s.oid = p.pronamespace join pg_roles r on r.oid = p.proowner where s.nspname = '\''app'\'' and p.proname = ${fn} `; if (fns.length !== 1) { rec(`fn_${fn}`, `${fns.length},0,0,0`, '\''1,1,1,0'\''); } else { const pub = await sql` select has_function_privilege('\''public'\'', ${fns[0].o}::oid, '\''EXECUTE'\'') as x `; const actual = `1,${fns[0].sd ? 1 : 0},${fns[0].owner === '\''migrator'\'' ? 1 : 0},${pub[0].x ? 1 : 0}`; rec(`fn_${fn}`, actual, '\''1,1,1,0'\''); } } for (const [tbl, roles, expected] of [ ['\''setup_codes'\'', ['\''app'\'', '\''platform'\'', '\''public'\''], '\''000'\''], ['\''support_reset_records'\'', ['\''identity'\'', '\''app'\'', '\''platform'\'', '\''public'\''], '\''0000'\''], ]) { const t = await getTable('\''identity'\'', tbl); if (t === null) { rec(`identity.${tbl}_privs`, '\''missing'\'', expected); } else { const bits = []; for (const role of roles) { const p = await sql` select has_table_privilege(${role}, ${t.o}::oid, '\''SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER,MAINTAIN'\'') as tp, has_any_column_privilege(${role}, ${t.o}::oid, '\''SELECT,INSERT,UPDATE,REFERENCES'\'') as cp `; bits.push(p[0].tp || p[0].cp ? '\''1'\'' : '\''0'\''); } rec(`identity.${tbl}_privs`, bits.join('\'''\''), expected); } } for (const [schema, tbl, role] of [ ['\''identity'\'', '\''second_factor_events'\'', '\''identity'\''], ['\''identity'\'', '\''operator_events'\'', '\''identity'\''], ['\''app'\'', '\''audit_events'\'', '\''app'\''], ]) { const t = await getTable(schema, tbl); if (t === null) { rec(`${schema}.${tbl}_privs`, '\''missing'\'', '\''0000'\''); } else { const p = await sql` select has_table_privilege(${role}, ${t.o}::oid, '\''UPDATE'\'') as tu, has_any_column_privilege(${role}, ${t.o}::oid, '\''UPDATE'\'') as cu, has_table_privilege(${role}, ${t.o}::oid, '\''DELETE'\'') as d, has_table_privilege(${role}, ${t.o}::oid, '\''TRUNCATE'\'') as t `; const actual = `${p[0].tu ? 1 : 0}${p[0].cu ? 1 : 0}${p[0].d ? 1 : 0}${p[0].t ? 1 : 0}`; rec(`${schema}.${tbl}_privs`, actual, '\''0000'\''); } } for (const line of out) console.log(line); console.log(`mismatches ${bad}`); if (bad !== 0) process.exitCode = 1; } } catch (err) { const code = sqlstate(err); console.error(code ? `fail ${code}` : '\''fail'\''); process.exitCode = 1; } finally { if (sql) await sql.end({ timeout: 1 }).catch(() => undefined); }"]}]}' \
         --query 'tasks[0].taskArn' --output text) && print ${#TASK_ARN}

   Next: run the three **After a db-ops-container one-off** commands (**Row counts** / **Admin screens proof → M13–M18**).

   Expected: exit `0`, M19–M26 checks (`app.invitations`, `app.organisation_members`, three `0020` FKs marked not validated, `app.persons` and `app.households` column `UPDATE` sets, four `SECURITY DEFINER` functions owned by `migrator` with no `PUBLIC` execute, `identity.setup_codes`, `identity.support_reset_records`, and immutable event tables), ending with `mismatches 0`. **Stop** if exit is not `0` or `mismatches` is not `0`.

       unset TASK_ARN

4. **`ops-operator` grant for OP with `platform_security` (owner):** follow [`ops-operator.md`](ops-operator.md) (**Grant an operator**) and **Ops console proof → Grant, Recover and Revoke** with `OPERATOR_EMAIL=${HELD_OP_EMAIL}` and `ROLE_KEYS=platform_security`:
   - Confirm secret name is free (not-found check prints `1`).
   - Generate `${ENROLMENT_CODE}` offline, append to `${HELD_ENROLMENT_CODES}`, and clear terminal scrollback (`Cmd-K` or `printf '\033c'`).
   - Create provision secret with `action` `grant`, `${HELD_OP_EMAIL}`, `platform_security`, and `${ENROLMENT_CODE}`, then `unset OPERATOR_EMAIL ROLE_KEYS ENROLMENT_CODE`.
   - Run `/app/ops-operator.js` on `${SERVICE_TASK_DEFINITION}` (`service` container) and the three **After** commands: exit `0`, stdout `granted`, stderr empty.
   - Force-delete `${PROVISION_SECRET_NAME}` and poll until gone (`1`); `unset PROVISION_SECRET_ARN TASK_ARN gone`.
   - **P2 Operator enrolment (owner, within 24 hours of grant):** on `https://${OPS_HOST}/`, OP enters `${HELD_OP_EMAIL}` (1 `operator_enrolment` email code), pastes `${HELD_ENROLMENT_CODES[-1]}` via `pbcopy` and clears clipboard immediately (`pbcopy < /dev/null`), registers two distinct user-verified passkeys (`passkey_registered` 2, `activated` 1), and signs in on the ops console. Owner records yes and passkey count `2`. Ops sessions last 8 hours: OP signs in again with a passkey before P3's issue and before P15 if 8 hours have elapsed.

5. **`provision-owner` for U1 (owner):** **Stop** unless **Running-task check** showed every running task on `${DIGEST}`, step 2 printed `done applied=27 total=27`, and step 4's secret deletion confirmed `1`. Follow **Provision the first owner** and **Admin screens proof → One-offs** step 2 using `${HELD_ORG_SLUG}`, `${HELD_COMMUNITY_SLUG}`, and `${HELD_U1_EMAIL}`:
   - Confirm secret name is free (`1`), create secret, run `/app/provision-owner.js` on `${SERVICE_TASK_DEFINITION}` (`service` container) + three **After** commands.
   - Expected: exit `0`, stdout `created`, stderr empty. **Stop** if `already_bootstrapped`, `in_use`, or non-zero exit (still run **Delete and verify** first).
   - Force-delete `${PROVISION_SECRET_NAME}`, poll until gone (`1`), `unset PROVISION_SECRET_ARN TASK_ARN gone`.
   - Owner passes `${HELD_COMMUNITY_SLUG}` privately to the developer.

6. **`billing-admin` one-offs (owner):** run in order using the blocks in **Stripe billing proof → One-offs** and **Admin screens proof → One-offs** step 3:
   - `billing-admin settings`: `GST_BPS=1000`, `INCLUSIVE=true`, `TRIAL_DAYS=30`, `GRACE_DAYS=7`, `NOTE="people-and-2fa-proof"` -> exit `0`, stdout starts with `tax_rate ` (never record the id).
   - `billing-admin plan`: `PLAN_KEY=starter`, `LOOKUP_KEY=starter_monthly`, `TRIAL_ELIGIBLE=true`, `ENTITLEMENTS="module.engagement,module.forms,module.content,module.giving,people.directory,people.households,groups.basic,communications.email,giving.one_off"` -> exit `0`, stdout `plan_set`.
   - `billing-admin seed-test-catalogue` (once): exit `0`, stdout `seeded`.
   - `billing-admin mode ${HELD_ORG_SLUG} self_serve`: exit `0`, stdout `none`.

### Synthetic data (spec B7)

Added through the admin UI after P4. Every household carries a label. No phone number (synthetic included) is written here; the developer keeps the three reserved ACMA drama-range values for A-U2 and H-3's emergency contacts in a private note.

| Household             | Adults                                                    | Minors                                                     | Links, events, contacts                                                                                                                                                      |
| --------------------- | --------------------------------------------------------- | ---------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| H-1 `Ashgrove family` | Nell Ashgrove (A-G), Bram Ashgrove                        | Tilly Ashgrove (`2017-05-02`), Kit Ashgrove (`2019-11-20`) | Guardian links Nell -> Tilly, Nell -> Kit; life event: Tilly, baptism, `2017-08-06`, place "Hillside hall"                                                                   |
| H-2 `Corran family`   | Leda Corran, Silas Corran                                 | —                                                          | —                                                                                                                                                                            |
| H-3 `Pellow family`   | Ivo Pellow, Maren Pellow                                  | —                                                          | Life event: Ivo, marriage, `2010-04-17`, place "Harbour chapel"; emergency contacts (S11): Juno Rees (friend, private note phone), Otto Vane (neighbour, private note phone) |
| (no household)        | Dara Quill (A-D), Rowan Ferrin (A-U2, private note phone) | —                                                          | —                                                                                                                                                                            |

- Mass Times: bold line "Sunday" and paragraph "Mass at 9:30 am" (`packages/contracts/src/service-times.ts:30`).
- Custom role key `p_view_manage_run`: permissions `people.view`, `people.manage` only (not `people.restricted.read`).
- P13 adult: `Tess Marlow` (into H-3).
- P10 minor-name strings: `Tilly Ashgrove`, `Kit Ashgrove`, `Tilly`, `Kit`, `2017-05-02`, `2019-11-20`.
- Ticket references: made-up test ticket in the owner's ticket system matching `^[A-Za-z0-9-]{3,32}$`; never recorded in this runbook or evidence.

### Browser sessions S0–S14

At the time of this proof, access tokens lasted 15 minutes with no refresh ([ADR 0049](../adr/0049-staff-session-length.md) changed that for staff). Every work list finishes within 14 minutes; at 13 minutes stop and move remaining work to a new row (`S11b`, etc.) starting with its own passkey sign-in. At every factor set-up choose **the authenticator app** (TOTP), never a passkey (`email-otp.ts:186-190`); passkey registration runs in S1 behind a fresh TOTP check. Between two TOTP uses for the same user, wait for the next 30-second code (`second-factor.ts:983-987`). No row opens the All Contacts Minors tab, keeping `people.person.listed_minors` at 0. Mail checks run **between** sessions after the tab user signs out. Set `WINDOW_START_MS` before S2:

    WINDOW_START_MS=$(( $(date +%s) * 1000 ))

**Email-code budget:** capped at 5 starts per address and purpose per rolling 60 minutes (`email-otp.ts:57`; at cap, returns 204 and sends nothing — wait out the window rather than failing). U1 uses 2 starts (`S1`, `S8`; `S2`–`S7`, `S9`–`S11`, `S13`, `S14` use passkey). U2 uses up to 5 (`S9b`, `S12`, `S13`, `S13b`, `S14`; `S13` starts at least 60 minutes after `S9b`'s code). Any restart costs 1 more under the same rule. OP uses 1 `operator_enrolment` code in P2.

**Browser sessions table:**

| #    | Tab, user, sign-in           | Work list                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 | Proofs        |
| ---- | ---------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------- |
| S0   | A, signed out                | Baseline at `/`: console messages by source host (count); P1 served build check. OP: ops host answers sign-in page (yes/no).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | P1            |
| S1   | A, U1, email code            | OP already signed in on **Issue set-up code** ([`ops-second-factor-reset.md`](ops-second-factor-reset.md) **Issue a set-up code**; re-signs in with passkey if 8 hours passed since P2) with test ticket ready. U1 asks for email code; set-up code screen shows (boolean). One wrong code: refused. OP calls developer back on the number he holds, issues, gives code by phone. U1 enters it, sets up TOTP, ticks backup-code box (no capture). **P3 14-min box ends here.** Within 14 minutes of that confirm: Settings → Security, fresh TOTP check, register Windows Hello passkey. Sign out.                                                                                                                                                                                                                                                                                                                                        | P3, P6 (part) |
| —    | between                      | Developer: "set-up code issued" mail arrived (yes/no).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    | P3            |
| S2   | A, U1, passkey only          | Passkey-only sign-in reaches shell (P6). Billing: subscribe using Stripe's test card and synthetic Checkout values (`${PROOF_EMAIL}`, `${PROOF_NAME}`). Returns to `/?billing=done`, stripped on load. Sign out.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | P6, P4        |
| —    | between                      | Assistant checks webhook in service logs per **Stripe billing proof → S4** (`--start-time ${WINDOW_START_MS}`): `checkout.session.completed` `processed`, no `errorCode`, within 5 minutes.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               | P4            |
| S3   | A, U1, passkey               | `/v1/billing/status` `ok` and `starter`, else stop; three nav items (`people.directory`, `people.households`, `module.engagement`) show. Add 8 adults; create H-1 to H-3 with labels; place 6 adults. Every write 2xx (count).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            | P4, P5        |
| S4   | A, U1, passkey               | Add Tilly and Kit to H-1 with guardian Nell; add the two life events; save Mass Times text, navigate away and back. Every write 2xx.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | P5            |
| S5   | A, U1, passkey               | Captures at 1280px light: Settings → Security; Family Details for H-1 (child values hidden); All Contacts. Checks on each.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                | B10           |
| S6   | A, U1, passkey               | Same captures at 375px dark (theme `community-hub.theme` set once, reload at `/`).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | B10           |
| S7   | A, U1, passkey               | Wait >5 and <=9 minutes after sign-in (Deviation 1). H-1: values hidden before View; View Tilly's name (record if fresh prompt asked; TOTP); View baptism place (fresh check, TOTP); View Kit's name straight after (asks again: third View, TOTP). Three 200 Views (Deviation 6). Sign out.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | P7            |
| S8   | A, U1, email + backup        | Email code + one backup code; child View refused (`recovery_session`); Settings → Security shows 9 backup codes left. Sign out.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           | P8            |
| S9   | A, U1, passkey               | Create `p_view_manage_run`; invite U2 linked to Rowan Ferrin; pending list shows it. Sign out.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            | P9            |
| —    | between                      | Developer: invitation arrived (yes/no); opens link in new tab B (never duplicated from A).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                | P9            |
| S9b  | B, U2, email code            | U2 signs in, authenticator app, clicks Accept, no reload (if reload happens, reopen link once; else stop). Admin opens Users & Roles (Deviation 2).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       | P9            |
| S10  | A, U1, passkey               | Pending list no longer shows invitation; U2 row shows name, email, phone (booleans), no "Awaiting set-up code"; U1 row has none. Delete Dara Quill; under Deleted filter, captures at both viewports (1280px light, switch to dark + reload at `/`, 375px dark); restore Dara. Delete Rowan Ferrin: 409.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  | P10, P11, B10 |
| S11  | A, U1, passkey               | H-2 inactive and back; hide H-2; under Deleted filter, captures at both viewports; restore H-2. Save H-3 two emergency contacts, navigate away, read back; capture H-3 with emergency contacts panel open and phone values masked, at both viewports. Delete H-1: 409. Add Adult → Tess Marlow into H-3: 2xx, shows in H-3 and All Contacts (no retry on non-2xx); capture Add Adult form at both viewports. If past 13 minutes, move remaining captures to S11b.                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | P12, P13, B10 |
| S11b | A, U1, passkey               | Only if S11 passed 13 minutes: finish remaining S11 captures in the same order. Sign out.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 | B10           |
| S12  | B, U2, email + TOTP          | All Contacts: no Minors button. Family Records list only (open no household detail): hidden-name alert, every household cell restricted, an Adults count and an open-detail "View household" button only (no child count, no reveal View control; `apps/admin/src/family-records.tsx:2626-2660`), none of P10's minor-name strings in page text (whole-word, case-sensitive). Sign out.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | P10           |
| S13  | B, U2, email; A, U1, passkey | B: U2 signs in (email, TOTP). A at once: U1 signs in; wait >5 min (record if fresh prompt shows); Users & Roles → Reset two-factor for U2 (fresh TOTP), at most 10 min after U2 sign-in. B (<15 min after U2 sign-in; else re-run): open All Contacts -> 401 and signed-out state; record token age. U1 signs out.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | P14           |
| —    | between                      | Developer: "reset by admin" mail arrived (yes/no).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | P14           |
| S13b | B, U2, email code            | Sent to set-up (not verify); authenticator app again; reaches shell. Sign out.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            | P14           |
| S14  | B, U2, email; A, U1, passkey | Before reset booleans: U2 holds no `community_admin`; U2 has no passkey. OP re-signs in with passkey if 8 hours passed since P2. Following [`ops-second-factor-reset.md`](ops-second-factor-reset.md): **Check who is asking** (calls developer on number he holds, Deviation 5; U1 confirms by another channel — yes/no each); **Cancel pending Community Admin invitations** and step 2 recorded not applicable. In **Steps on the ops screen**, OP resets U2 with **Mark for set-up code** ticked. Clock: **t0** A: U1 passkey sign-in; **t0 + 1 to 4 min** B: U2 email code -> set-up code screen shows (boolean); **t0 + >5 min and <=10 min after B sign-in** A: U2 shows "Awaiting set-up code" (boolean), Issue set-up code (record if fresh prompt shows; TOTP), developer enters it in B and sets up TOTP. Miss any bound -> stop and restart after budget allows. Both sign out; reload at `/` asks for sign-in. OP signs out. | P15           |
| —    | between                      | Developer: "reset by support" mail arrived (yes/no).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | P15           |

**Expected 4xx (not failures, subtracted from failed-request counts):**

- `GET /favicon.ico` on the admin host.
- The 409 refusals in S10 (`Rowan Ferrin`) and S11 (`H-1`).
- The recovery-session child View refusal in S8 (`403 recovery_session`).
- S9b `POST /v1/access/grants/list` 403 (Deviation 2).
- 401 responses after a 15-minute token expiry or after S13's reset.
- `403 fresh_required`, one per fresh-check prompt shown by the UI (`apps/admin/src/child-view.tsx:216`, `apps/admin/src/users-roles.tsx:698,810`): expected 3 in S7, 1 in S13, 1 in S14 (each recorded with its prompt; a `fresh_required` without a prompt counts as a failure).
- Every other 4xx or 5xx counts. `people.permission.denied` and `people.person.listed_minors` stay `0`.

**Capture rules and masks (B10, spec A10/A11):**

- Views captured as U1 at 1280px light and 375px dark: Settings → Security (S5/S6), Family Details for H-1 with child values hidden (S5/S6), All Contacts (S5/S6), All Contacts Deleted filter with Dara Quill (S10), Family Records Deleted filter with H-2 (S11), Family Details for H-3 with emergency contacts panel open (S11), Add Adult form (S11). (`S11b` takes any overflow captures from S11.)
- Never capture Users & Roles or its invitations panel (`users-roles.tsx:240-266,991`, `invitations.tsx:678`), sign-in second-factor screens, set-up code, backup-code, TOTP-setup, or ops console screens.
- Before every capture, inject CSS hiding `#community-picker-input` (`apps/admin/src/community.tsx:89`), `#move-adult-target` (`apps/admin/src/family-records.tsx:2192`), emergency-contacts inputs `input[id*="-phone-"]` (`apps/admin/src/emergency-contacts-panel.tsx:695`), and the read-view phone `span` (`apps/admin/src/emergency-contacts-panel.tsx:164`) inside the emergency contacts panel (`packages/ui/src/panel.tsx:31-32`, `apps/admin/src/family-records.tsx:2618`): `section[data-slot="panel"]:last-of-type [data-slot="panel-body"] ul > li > span:last-child`. Also hide the cells of the All Contacts Phone column (8 cells in this run) before every capture of All Contacts, including its Deleted filter; the 375px card layout shows no phone values, but the masker still runs. If phone values cannot be masked, leave the emergency contacts panel closed and record a deviation.
- Reviewer checks every image shows no phone digits or forbidden identifiers before keeping it. Each kept capture has 0 axe violations (with contrast), no sideways scroll at 375px, 0 counted console errors, and 0 unexpected failed requests (admin, API, auth hosts only).

### B13 audit counts (owner)

Run after S14 finishes (and before close-out/re-park). The owner's reviewer reads the exact command below before the owner runs it (spec O4). Hold `ORG_SLUG` equal to `${HELD_ORG_SLUG}` in the shell:

    ORG_SLUG="${HELD_ORG_SLUG}"

    TASK_ARN=$(aws ecs run-task \
      --profile ${AWS_PROFILE} \
      --cluster ${CLUSTER} \
      --task-definition ${OPS_TASK_DEFINITION} \
      --launch-type FARGATE \
      --network-configuration "awsvpcConfiguration={subnets=[${SUBNET}],securityGroups=[${TASK_SECURITY_GROUP}],assignPublicIp=ENABLED}" \
      --overrides '{"containerOverrides":[{"name":"db-ops","command":["node","--input-type=module","-e","import { createDirectSql } from '\''@community-hub/db'\''; import { readFileSync } from '\''node:fs'\''; function sqlstate(err) { if (typeof err !== '\''object'\'' || err === null) return undefined; let c = err; if (typeof c.code !== '\''string'\'') { if (typeof c.cause !== '\''object'\'' || c.cause === null) return undefined; c = c.cause; } if (typeof c.code !== '\''string'\'' || !/^[0-9A-Z]{5}$/.test(c.code)) return undefined; if (c.name !== '\''PostgresError'\'' && !('\''severity'\'' in c)) return undefined; return c.code; } const e = process.env; let pSql; let aSql; let iSql; try { if ( !e.PGHOST || !e.PGPORT || !e.PGDATABASE || !e.ORG_SLUG || !e.PGPASSWORD_PLATFORM || !e.PGPASSWORD_APP || !e.PGPASSWORD_IDENTITY ) { console.error('\''env'\''); process.exitCode = 1; } else { const pem = readFileSync('\''/app/certs/rds-ap-southeast-2-bundle.pem'\'', '\''utf8'\''); const mk = (user, password) => createDirectSql({ host: e.PGHOST, port: Number(e.PGPORT), database: e.PGDATABASE, user, password, ca: pem, }); pSql = mk('\''platform'\'', e.PGPASSWORD_PLATFORM); const orgs = await pSql` select id::text as id from platform.organisations where slug = ${e.ORG_SLUG} `; await pSql.end({ timeout: 1 }); pSql = undefined; if (orgs.length !== 1) { console.error('\''org'\''); process.exitCode = 1; } else { const orgId = orgs[0].id; aSql = mk('\''app'\'', e.PGPASSWORD_APP); const auditRows = await aSql.begin(async (tx) => { await tx`select set_config('\''app.org_id'\'', ${orgId}, true)`; return tx` select action, count(*)::int as c from app.audit_events group by action order by action `; }); await aSql.end({ timeout: 1 }); aSql = undefined; iSql = mk('\''identity'\'', e.PGPASSWORD_IDENTITY); const sfRows = await iSql` select event, count(*)::int as c from identity.second_factor_events group by event order by event `; const opRows = await iSql` select action, count(*)::int as c from identity.operator_events group by action order by action `; await iSql.end({ timeout: 1 }); iSql = undefined; for (const r of auditRows) console.log(`app.audit_events ${r.action} ${r.c}`); for (const r of sfRows) console.log(`identity.second_factor_events ${r.event} ${r.c}`); for (const r of opRows) console.log(`identity.operator_events ${r.action} ${r.c}`); } } } catch (err) { const code = sqlstate(err); console.error(code ? `fail ${code}` : '\''fail'\''); process.exitCode = 1; } finally { for (const s of [pSql, aSql, iSql]) { if (s) await s.end({ timeout: 1 }).catch(() => undefined); } }"],"environment":[{"name":"ORG_SLUG","value":"'"${ORG_SLUG}"'"}]}]}' \
      --query 'tasks[0].taskArn' --output text) && print ${#TASK_ARN}

Next: run the three **After a db-ops-container one-off** commands (**Row counts** / **Admin screens proof → M13–M18**).

    unset ORG_SLUG TASK_ARN

Expected: exit `0`, printing table, action/event name, and integer count only (no id, target, or timestamp). Pass rule: equality for fixed rows; `>= 1` for reads; run-log count for conditional rows; any unlisted action or event fails the run until the owner amends the plan's table before evidence is written.

**Appendix C: expected counts and verified writers:**

| Table / action or event                                                                                                                                                                                                                                                                         | Expected                                              | Source                                                                                                                         | Writer (`file:line`)                                                                                                                                                                                 |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| operator `granted`                                                                                                                                                                                                                                                                              | 2                                                     | H7, then the recover (Amendment A2)                                                                                            | `modules/core/identity/infrastructure/operator.ts:193-199`, `modules/core/identity/infrastructure/operator.ts:310-345`                                                                               |
| operator `revoked`                                                                                                                                                                                                                                                                              | 1                                                     | recover (Amendment A2)                                                                                                         | `modules/core/identity/infrastructure/operator.ts:310-345`                                                                                                                                           |
| operator `recovery_regrant`                                                                                                                                                                                                                                                                     | 1                                                     | recover (Amendment A2)                                                                                                         | `modules/core/identity/infrastructure/operator.ts:310-345`                                                                                                                                           |
| operator `enrolment_started`                                                                                                                                                                                                                                                                    | run log (1 normally)                                  | H8; a restart writes another                                                                                                   | `modules/core/identity/infrastructure/operator.ts:455-460`                                                                                                                                           |
| operator `passkey_registered`                                                                                                                                                                                                                                                                   | 2                                                     | H8                                                                                                                             | `modules/core/identity/infrastructure/operator.ts:773-778`                                                                                                                                           |
| operator `activated`                                                                                                                                                                                                                                                                            | 1                                                     | H8                                                                                                                             | `modules/core/identity/infrastructure/operator.ts:482-488`                                                                                                                                           |
| operator `setup_code_issue`                                                                                                                                                                                                                                                                     | 1                                                     | S1                                                                                                                             | `modules/core/identity/infrastructure/setup-code.ts:469-475`                                                                                                                                         |
| operator `second_factor_reset`                                                                                                                                                                                                                                                                  | 1                                                     | S14                                                                                                                            | `modules/core/identity/infrastructure/second-factor-reset.ts:265-272`                                                                                                                                |
| operator `signed_in`, `signed_out`                                                                                                                                                                                                                                                              | run log                                               | OP sessions                                                                                                                    | `modules/core/identity/infrastructure/operator.ts:878-883,1016-1021`                                                                                                                                 |
| `setup_code_issued_by_support`                                                                                                                                                                                                                                                                  | 1                                                     | S1                                                                                                                             | `modules/core/identity/infrastructure/setup-code.ts:482-490`                                                                                                                                         |
| `setup_code_issued`                                                                                                                                                                                                                                                                             | 1                                                     | S14 (admin issue)                                                                                                              | `modules/core/identity/infrastructure/setup-code.ts:418-420`                                                                                                                                         |
| `setup_code_accepted`                                                                                                                                                                                                                                                                           | 2                                                     | S1, S14                                                                                                                        | `modules/core/identity/infrastructure/setup-code.ts:315`                                                                                                                                             |
| `totp_enrolled`                                                                                                                                                                                                                                                                                 | 4                                                     | S1, S9b, S13b, S14                                                                                                             | `modules/core/identity/infrastructure/second-factor.ts:573,583`                                                                                                                                      |
| `backup_codes_generated`                                                                                                                                                                                                                                                                        | 4                                                     | each TOTP set-up                                                                                                               | `modules/core/identity/infrastructure/second-factor.ts:593,1208,1548`                                                                                                                                |
| `passkey_enrolled`                                                                                                                                                                                                                                                                              | 1                                                     | S1                                                                                                                             | `modules/core/identity/infrastructure/second-factor.ts:1536`                                                                                                                                         |
| `backup_code_used`                                                                                                                                                                                                                                                                              | 1                                                     | S8                                                                                                                             | `modules/core/identity/infrastructure/second-factor.ts:720`                                                                                                                                          |
| `reset_by_admin`                                                                                                                                                                                                                                                                                | 1                                                     | S13                                                                                                                            | `modules/core/identity/infrastructure/second-factor-reset.ts:239-241`                                                                                                                                |
| `reset_by_support`                                                                                                                                                                                                                                                                              | 1                                                     | S14                                                                                                                            | `modules/core/identity/infrastructure/second-factor-reset.ts:299-302`                                                                                                                                |
| `verify_failed`                                                                                                                                                                                                                                                                                 | run log (S14: 4)                                      | S14 set-up code: the plan expected 1 wrong try, this run had 4 (B13 total in this run: 4); plus any other typo                 | `modules/core/identity/infrastructure/setup-code.ts:339`, `modules/core/identity/infrastructure/second-factor.ts:743,1103,1672,1782`                                                                 |
| `access.owner.bootstrapped`                                                                                                                                                                                                                                                                     | 1                                                     | H9                                                                                                                             | `modules/core/access/infrastructure/grants.ts:420-425`                                                                                                                                               |
| `access.custom_role.created`                                                                                                                                                                                                                                                                    | 1                                                     | S9                                                                                                                             | `modules/core/access/infrastructure/custom-roles.ts:102-107`                                                                                                                                         |
| `access.invitation.created`, `access.invitation.accepted`                                                                                                                                                                                                                                       | 1 each                                                | S9, S9b                                                                                                                        | `modules/core/access/infrastructure/invitations.ts:256-261,871-876`                                                                                                                                  |
| `access.role.granted`, `access.user.linked`                                                                                                                                                                                                                                                     | 1 each                                                | S9b                                                                                                                            | `modules/core/access/infrastructure/grants.ts:530-536,674-680` (`granted`), `:317-322` (`linked`)                                                                                                    |
| `access.second_factor.reset`                                                                                                                                                                                                                                                                    | 1                                                     | S13                                                                                                                            | `modules/core/access/infrastructure/second-factor-reset.ts:117-122`                                                                                                                                  |
| `access.setup_code.issued`                                                                                                                                                                                                                                                                      | 1                                                     | S14                                                                                                                            | `modules/core/access/infrastructure/second-factor-reset.ts:149-155`                                                                                                                                  |
| `access.second_factor.reset_started_by_support`                                                                                                                                                                                                                                                 | 1                                                     | S14                                                                                                                            | `packages/db/drizzle/0025_hard_black_bird.sql:129-139` (via `apps/api/src/ops-routes.ts:729`)                                                                                                        |
| `access.role.revoked_by_support`                                                                                                                                                                                                                                                                | absent                                                | U2 holds no `community_admin`                                                                                                  | `packages/db/drizzle/0025_hard_black_bird.sql:178-188` (via `apps/api/src/ops-routes.ts:729`)                                                                                                        |
| `access.permission.denied`                                                                                                                                                                                                                                                                      | run-log count of U2 Users & Roles loads (this run: 8) | U2 loads Users & Roles with a community set: `grants/list` is refused and writes one; `users/list` is not called (Deviation 2) | `apps/api/src/access-routes.ts:871`; `apps/admin/src/users-roles.tsx:522-554,618-632`                                                                                                                |
| `people.minor.field_viewed`                                                                                                                                                                                                                                                                     | 3                                                     | S7                                                                                                                             | `modules/core/access/infrastructure/minor-view.ts:194-200`                                                                                                                                           |
| `people.permission.denied`, `people.person.listed_minors`                                                                                                                                                                                                                                       | absent                                                | S12 opens neither                                                                                                              | `apps/api/src/people-routes.ts:301`, `modules/core/people/infrastructure/list-persons.ts:619-624`                                                                                                    |
| `engagement.service_times.saved`                                                                                                                                                                                                                                                                | 1                                                     | S4                                                                                                                             | `modules/features/engagement/infrastructure/service-times.ts:140-145`                                                                                                                                |
| `people.household.created`                                                                                                                                                                                                                                                                      | 3                                                     | S3                                                                                                                             | `modules/core/people/infrastructure/household.ts:255-260`                                                                                                                                            |
| `people.household.status_changed`                                                                                                                                                                                                                                                               | 2                                                     | S11                                                                                                                            | `modules/core/people/infrastructure/household-status.ts:90-95`                                                                                                                                       |
| `people.household.deleted`, `people.household.restored`                                                                                                                                                                                                                                         | 1 each                                                | S11                                                                                                                            | `modules/core/people/infrastructure/household-delete.ts:116-121,188-193`                                                                                                                             |
| `people.household.emergency_contacts_updated`                                                                                                                                                                                                                                                   | 1                                                     | S11                                                                                                                            | `modules/core/people/infrastructure/emergency-contacts.ts:221-226`                                                                                                                                   |
| `people.person.deleted`, `people.person.restored`                                                                                                                                                                                                                                               | 1 each                                                | S10                                                                                                                            | `modules/core/people/infrastructure/person-delete.ts:181-186,249-254`                                                                                                                                |
| `people.guardian.linked`                                                                                                                                                                                                                                                                        | 2                                                     | S4                                                                                                                             | `modules/core/people/infrastructure/guardian.ts:159-164`                                                                                                                                             |
| `people.life_event.created`                                                                                                                                                                                                                                                                     | 2                                                     | S4                                                                                                                             | `modules/core/people/infrastructure/life-event.ts:421-426`                                                                                                                                           |
| `people.person.created`                                                                                                                                                                                                                                                                         | 11                                                    | S3 8 adults, S4 2 minors, S11 Tess                                                                                             | `modules/core/people/infrastructure/person.ts:311-317`                                                                                                                                               |
| `people.person.household_moved`                                                                                                                                                                                                                                                                 | 7                                                     | S3 6 placements, S11 Add Adult into H-3                                                                                        | `modules/core/people/infrastructure/household-members.ts:132-138,260-266`                                                                                                                            |
| `people.household.read`, `people.person.read`, `people.household.listed`, `people.household.listed_deleted`, `people.person.listed`, `people.person.listed_deleted`, `people.life_event.listed`, `access.users.listed`, `access.invitations.listed`, `people.household.emergency_contacts_read` | `>= 1` each                                           | page loads                                                                                                                     | `household.ts:332,625`, `person.ts:402`, `household-list.ts:174,287`, `list-persons.ts:510,299`, `life-event.ts:217,296`, `access-routes.ts:1064`, `invitations.ts:335`, `emergency-contacts.ts:108` |

**Must be absent (0):** `totp_removed`, `passkey_removed` (a reset deletes credentials without an event); operator `sign_in_refused`; `people.household.updated`, `people.person.updated`, `people.person.status_changed`, `people.person.purged`, `people.household.purged`, `people.life_event.updated`; `access.user.unlinked`, `access.role.revoked`, `access.custom_role.deleted`; `access.invitation.voided` and `access.invitation.revoked` (S14's cancel step is not applicable); plus the `absent` rows above.

### Close-out and Apply 2

1. **Cancel Stripe test subscription (owner and assistant, before re-park):** owner cancels the test subscription immediately in the Stripe dashboard; within 5 minutes assistant runs **Stripe billing proof → S9** (`filter-log-events` with `--start-time ${WINDOW_START_MS}`) -> `customer.subscription.deleted processed -`; owner confirms 2xx delivery in Stripe dashboard (yes/no).
2. **Evidence and re-park commits:** Task 3 commits runbook evidence (`### Evidence (YYYY-MM-DD)`); Task 4 commits the re-park (`enable_database = false`, `desired_count = 0`, byte-equal to `origin/main`).
3. **Remove `service_image` (owner):** remove `service_image` from `infra/regions/au/env/staging.local.tfvars` (`grep -c '^service_image' env/staging.local.tfvars` -> `0`).
4. **Apply 2 (owner):** follow **Admin screens proof → Apply 2** on the pushed Task 4 SHA -> `0 to add, 0 to change, 18 to destroy` matching Apply 1's 18 addresses; record UTC completion and cost clock (hours and USD at `0.0468`/hr); read back `0` RDS instances and `0` ECS clusters; `terraform plan` shows `No changes`.
5. **Unset held values (owner and assistant):**

       unset HELD_U1_EMAIL HELD_U2_EMAIL HELD_OP_EMAIL HELD_ORG_SLUG HELD_COMMUNITY_SLUG ORG_SLUG PROOF_EMAIL PROOF_NAME DIGEST WINDOW_START_MS HARD_STOP_UTC HELD_ENROLMENT_CODES

       print ${#HELD_U1_EMAIL} ${#HELD_U2_EMAIL} ${#HELD_OP_EMAIL} ${#HELD_ORG_SLUG} ${#HELD_COMMUNITY_SLUG}

   Expected: `0 0 0 0 0`.

6. **Developer close-out (spec B5; yes/no each):**
   - U1's ten paper backup codes destroyed (yes/no).
   - Both U1 and U2 TOTP entries deleted from the authenticator app (yes/no).
   - U1's Windows Hello passkey for the staging relying party deleted (yes/no).
   - Dedicated Brave proof profile cleared or removed (yes/no).

### Rollback and abort / hard stop

- **If U1 is locked out during the run:** OP support-resets U1 with **Mark for set-up code** ticked and issues a set-up code ([`ops-second-factor-reset.md`](ops-second-factor-reset.md)); U1 signs in, re-grants itself `community_admin` in Users & Roles (`grants.ts:90-103`), and repeats S7, S10, and S11; Appendix C expected counts are adjusted and the deviation recorded.
- **If OP loses both passkeys:** owner runs **Recover an operator** ([`ops-operator.md`](ops-operator.md), ADR 0015).
- **Stop triggers or 48-hour limit:** stop on any pre-check failure, unexpected plan address, running task off the B1 digest when `provision-owner` is due, unexpected one-off output (`already_bootstrapped`, `in_use`, non-zero `mismatches`, unlisted Appendix B line), failed P-check, U2 view holding a minor-name string, unmasked capture identifier, or the 48-hour limit. Stop proofs, cancel any active test subscription and check `customer.subscription.deleted` delivery before re-park, remove `service_image`, commit the re-park (`staging.tfvars` byte-equal to `origin/main`), and run **Apply 2**.

### Evidence (2026-12-05 to 2026-12-06)

Counts, statuses, HTTP codes, booleans, SHAs, digests, resource addresses, cost clock, and yes/no answers only (spec B9, B11). Times are UTC. Browser steps ran through playwriter on the developer's usual Brave profile (playwriter the only extension, no saved addresses or cards), not a dedicated profile. The assistant had no AWS credentials of its own: the owner ran the AWS pre-checks, Apply 1, the one-offs and the Stripe pre-checks; the owner's assistant ran Apply 2, B13 and the Stripe cancel in the owner's terminal at the owner's request (Deviation 12). Amendments A1 and A2 of the plan apply. Images are not committed.

**Owner pre-checks (before the unpark):**

- Pre-checks 1, 2, 3, 5 (assistant, git and gh): yes; the owner rechecked: yes.
- Pre-check 4: digest length `71`, scan `COMPLETE`, `CRITICAL` `0`. Pre-check 6: SES 3 of 3 `SUCCESS`, production access `False`. Pre-check 7: yes twice. Pre-check 8: yes. Pre-check 9: RDS `0`, ECS clusters `0`. Pre-check 10: count `1`. Pre-check 11: `Plan: 18 to add, 0 to change, 0 to destroy.`, addresses match, plan file deleted.
- Stripe 1: yes. Stripe 2: no at first (retries ended in cancel); the owner set "mark unpaid" and confirmed it after a reload; the payments-requiring-confirmation rule was set to the same value. Stripe 3: yes (six event types, read via the API). Stripe 4: not read back before step 6 (status not reported when asked); read later: yes for every required permission, but the key is broader than needed (the whole Billing group at Write, so Invoices Write rather than Read). The owner accepts it; tightening is a follow-up. Test-mode keys were visible on the API keys page during the check; the owner accepts, no rotation.

**Apply 1 and one-offs:**

- Apply 1 completed `2026-12-05T04:41:18Z`; 24 h target `2026-12-06T04:41:18Z`; hard stop `2026-12-07T04:41:18Z`.
- Running-task check: service stable, running `1`, pending `0`, the task on `${DIGEST}`, `HEALTHY`; the five environment names present.
- One-off 1 (`db-bootstrap`): exit `0`, one integer. One-off 2 (`db-migrate`): exit `0`, 27 applied, `done applied=27 total=27`. One-off 3 (M19 to M26): exit `0`, `mismatches 0`. One-off 4 (`ops-operator` grant): exit `0`, `granted`, secret deleted `1`. One-off 5 (`provision-owner`, digest checked first): exit `0`, `created`, secret deleted `1`. One-off 6 (`billing-admin`): a `tax_rate` line (id not recorded), `plan_set`, `seeded`, `none`.
- P2: OP enrolled with two passkeys and signed in to the ops console: yes (after the recover, Deviation 1).

**Browser sessions:**

- S0 (tab A, signed out): `Sign in` shown `1`; the served index names `1` `assets/index-*.js` (`1` script tag); requests `14`, all to the admin host; console errors `1` (`GET /favicon.ico` 403, expected; earlier proofs saw 404); CSP `0`, CORS `0`, failed `0`. OP: the ops host showed its sign-in page and the OP passkey sign-in worked: yes (owner, 2026-12-06).
- S1 (U1, email code, about 06:31 to 06:44Z): email start `1` (U1 budget `1` of `5`); verify `400` once (a set-up code typed into the email-code field), then `200`; set-up code screen shown: yes (inferred from `204` on the set-up code POST straight after verify); set-up code `204`; TOTP start `200`, confirm `200` (inside 14 minutes of the email code, P3); fresh check `204`; passkey register options `200`, verify `204`; Security shows Passkey `1`, unused backup codes `10`; signed out, reload at `/` asks for sign-in; CSP `0`, CORS `0`.
- S2 (U1, passkey only, 11:51 to 12:03): authenticate options `200`, verify `200`, no email code (P6: yes). Community box: two wrong values first, each `3` x `403` (billing status, grants list, capabilities), typed wrongly and expected as refusals. Then billing status `200` "No active subscription", plans `200` Starter with trial. Start subscription at `11:57:26Z`; Checkout showed the test-mode badge; synthetic values and the test card. Returned `12:01:55Z` to `/?billing`, stripped to `/` (P4 part: yes). CSP `0`, CORS `0`. Signed out.
- Between S2 and S3, owner webhook check (reported 2026-12-06): `checkout.session.completed` processed with no `errorCode`, `invoice.paid` processed, `customer.subscription.created` ignored; the key sets match exactly; all three at `12:01:50` to `12:01:51Z`, 4 to 5 s before the browser return at `12:01:55Z`: inside the 5-minute bound.
- S3 (U1, passkey sign-in `12:09:24Z`, out about `12:20:30Z`, inside 14 minutes): billing UI Active / Starter (status `200`); nav shows Mass Times (engagement), All Contacts, Family Records: `3` items, yes. Adults: `8` x `people/create` `201`. Households: `3` x `households/create` `201` (Ashgrove, Corran, Pellow family); `6` x `members/move-adult` `200`. No 4xx on any write. The recorder was lost after a playwriter session reset at `12:19Z`, so console and 4xx counts for S3 are partial. The Minors tab was not opened.
- S4 (U1, passkey `12:21:29Z`, out about `12:24:45Z`): add-minor `201` x `2` (Tilly, Kit; guardian Nell; default rights Consent and View); the household page shows both as Child 1 and Child 2 with name, date of birth, email and phone all Hidden (no View clicked); `life-events/create` `201` x `2`; Mass Times save `200` with the bold "Sunday" line and the "Mass at 9:30 am" paragraph, and after navigating away and back the stored HTML is the same. All writes 2xx.
- S5 (U1, passkey `12:29:28Z`, out about `12:32Z`; light via colour-scheme emulation, because the app follows the system and `community-hub.theme` was unset): three captures at 1280px, listed below. Console errors: only the favicon 4xx (`2`); failed requests `0`.
- S6 (U1, passkey, about `12:32Z`; dark set once with the header Dark mode button, reload at `/`, viewport 375): Security and H-1 Family Details captured. The All Contacts full-page screenshot timed out twice (the tab was in the background and Brave does not paint hidden tabs); the 14-minute window passed, so S6 was signed out without the third capture.
- S6b (U1, passkey, signed in about `14:30Z`, out `14:38:44Z`): All Contacts at 375 dark captured (the Phone masker found `1` element; the card layout shows no phone values; 0 axe, no sideways scroll); Security (0 axe, no sideways) and H-1 Family Details (0 axe, no sideways, `12` Hidden, `0` minor-name strings) re-checked. All three S6 images reviewed by eye: no phone, email, community box or child values visible. Kept.
- S7 (U1, passkey; "set" about `14:44Z`, out `14:55:46Z`): H-1 opened with `12` Hidden before any View. First View (Child 1 name) at t0 + `312` s (more than 5 minutes after sign-in): `minors/view` `403` -> fresh prompt (TOTP) -> fresh `204` -> `minors/view` `200`. Baptism place: `life-events/view` `403` -> prompt (TOTP) -> `204` -> `200`. Child 2 name straight after: asked again (`403` -> TOTP -> `204` -> `200`). Totals: `3` view `200`, `3` fresh `204`, `3` view `403` (each a fresh-check demand), `0` other errors. Fresh prompt shown on the first View: yes. Per-View fresh check confirmed (the third View asked again).
- S8 (U1, email code and one backup code; signed out `14:59:15Z`): H-1 opened (`12` Hidden); View Child 1 name -> `minors/view` `403` with reason `recovery_session` (checked twice, no fresh prompt offered); values stayed Hidden (`12`). Settings -> Security shows "Unused backup codes: 9": yes.
- S9 (U1, passkey; out `15:03:49Z`): one assistant mis-click submitted the empty custom-role form -> `custom-roles` `400` (validation, nothing created). `p_view_manage_run` created with `people.view` and `people.manage` only (`people.restricted.read` unticked): `200`, shown in the invite role list. Invitation for U2 with that role, contact Rowan Ferrin picked from search: `201`; Pending invitations shows `1` row with that role. Not captured.
- S9b (tab B, U2, email code and authenticator set-up, by the developer; the assistant observed only through him because tab B was in another Brave window that playwriter could not attach): invitation mail arrived: yes; Accept clicked once with no reload: yes; U2 reached the shell with nav All Contacts and Family Records (grant effective); Users & Roles shows "You cannot manage roles" (Deviation 2 of the section). The status code was not observed by the assistant; the B13 count confirms it.
- S10 (U1, passkey; out `15:13:02Z`): Users & Roles: pending invitations `0` rows; users list `3` entries; U2's entry has name yes, email yes, phone yes, role `p_view_manage_run`, "Awaiting set-up code" no; U1's entry (`community_admin`) has none; none on the page (booleans only, not captured). Dara Quill delete `200` (confirm dialog "Delete contact"); the Deleted filter lists Dara with a permanent-delete date; restore `200`, Dara back in the list. Delete Rowan Ferrin (linked to U2): `409`, alert shown, Rowan still listed, dialog cancelled. Captures: see below.
- S11 (U1, passkey; "set" about `15:16Z`, out `15:22:43Z`, about 7 minutes, no S11b needed): H-2 active switch off `200` and on `200`; H-2 Delete family `200`, the Deleted filter lists Corran with a permanent-delete date; H-2 restored `200`. H-3 emergency contacts: Juno Rees (Friend) and Otto Vane (Neighbour), phone values typed by the developer from the private note (a first Save with an empty second phone gave client validation and no request; after typing, save `200`); after navigating away (list, All Contacts, Family Records) and back, both names, both relationships and both phone values are present (booleans). Delete H-1: `409`, alert shown, household still listed. Add Adult -> Create new adult Tess Marlow (no email, phone or date of birth): `members/add-adult` `201`; Tess is in H-3 once and in All Contacts. Errors in the session: only the two expected `409`s.
- S12 (tab B, U2, email code and TOTP, tab B attached to playwriter after a second click; out `15:29:29Z`): All Contacts Minors button `0` (Adults list `9` rows including Tess). Family Records list only (no detail opened): hidden-name alert present (mentions hidden and restricted); `3` rows, each Household cell restricted ("Household name hidden for your role"), Adults column a count, no household names in the main area; reveal View controls `0` (the `3` "View household" buttons are open-detail buttons whose labels carry no name); P10 minor-name strings (whole word, case-sensitive) in page text: `0` of `6`. No 4xx or 5xx in tab B.
- S13 (B: U2 email code and TOTP, signed in about `16:16:30Z`; A: U1 passkey about `16:17:45Z`; tab A detached from playwriter once after sign-in and the developer re-clicked the extension, same signed-in tab): A, Users & Roles, U2's "Reset two-factor" clicked at `16:23:18Z` (more than 5 minutes after U1's sign-in); confirm -> `second-factor/reset` `403` -> fresh prompt shown: yes -> U1 TOTP -> fresh `204` -> reset `204` at `16:24:15Z` (about 7 m 45 s after U2's sign-in, inside 10 minutes). B at about `16:24:2xZ` (token age about 8 minutes, under 15): All Contacts -> API `401`; the page shows "Sign in required" and a Sign in link, `0` rows (the header Account button is still drawn). U1 signed out `16:24:48Z`. Between S13 and S13b, "reset by admin" mail arrived: yes.
- S13b (tab B, U2 email code; out `16:27:32Z`): U2 went through authenticator set-up again (a new entry) and reached the shell (Account and nav present, no "Sign in required"). Set-up versus verify screen: the developer does not remember; the new entry he added indicates set-up, and the B13 `totp_enrolled` count (`4`) is the proof. The developer paused at about `16:35Z` with all tabs signed out.
- S14 (2026-12-06): OP reset U2 on the ops screen with Mark for set-up code ticked; the screen answered "Done. They have been signed out of the admin." at about `02:29Z`; "Cancel pending Community Admin invitations" step 2: not applicable. The "reset by support" mail arrived at `02:29:12Z` (it was grouped in another thread; an earlier note that it was missing is withdrawn). Browser (new playwriter session after an overnight relay restart; tabs A and B in the proof window): t0 U1 passkey `02:34:10Z`; B U2 email code at t0 + `122` s (`02:36:12Z`): set-up code screen shown: yes. A at t0 + `321` s: U2's entry shows "Awaiting set-up code" yes, `community_admin` no, U2 has no passkey (TOTP only). Issue set-up code `02:39:38Z` -> `users/setup-code` `403` -> fresh prompt shown: yes -> U1 TOTP -> fresh `204` -> `setup-code` `200` at `02:40:45Z` (6 m 35 s after t0, 4 m 33 s after B's sign-in). The developer read the code from tab A; the assistant did not. B: `second-factor/setup-code` `400` x `4` (02:41:45, 02:42:27, 02:42:38, 02:42:52; the plan expected 1; "That code is not valid" each time), then `204` at `02:43:31Z` (the issued code still worked after 4 wrong tries); TOTP start `200`, confirm `200` at `02:43:57Z` (7 m 45 s after B's sign-in, inside 10 minutes). Both tabs signed out by `02:44:58Z`; reload at `/` shows signed out with Sign in in both tabs. U2's mail: sign-in code about `02:35Z`, "set-up code was issued" at `02:40:46Z` (matches the issue time), "authenticator app was set up" at `02:43:57Z` (matches the confirm).

**Captures (14 kept, images not committed):** each with 0 axe violations (wcag2a/aa, 21a/aa, best-practice), no sideways scroll, the community box masked, and every image reviewed by eye before it was kept.

- S5, 1280px light: Settings -> Security; H-1 Family Details (full height, `12` Hidden, `0` minor-name strings); All Contacts (the Phone column cells hidden, `8` cells).
- S6 and S6b, 375px dark: the same three views (Security, H-1 Family Details, All Contacts).
- S10: `S10-contacts-deleted-1280-light` and `S10-contacts-deleted-375-dark` (All Contacts, Deleted filter, Dara listed). The first 1280 attempt came out dark because the header theme button is a toggle and dark was stored; it was deleted and retaken after toggling to light (body background checked light). For 375: toggle to dark, reload at `/`.
- S11: Family Records Deleted filter with H-2 (1280 light and 375 dark); H-3 with the emergency contacts panel open (1280 light and 375 dark; `3` masked nodes, no digits visible); the Add Adult form filled with a name only (1280 light and 375 dark; the 375 form was cancelled, not submitted). Theme: toggle to light at 1280, toggle to dark and reload at `/` before 375.

**End batch (2026-12-06; run by the owner's assistant in the owner's terminal at the owner's request, not by the owner):**

- B13 (Appendix B): exit `0`; the fixed rows match the Appendix C table with Amendment A2; the run-log rows are `enrolment_started` `2`, `signed_in` `2`, `signed_out` `1`, `verify_failed` `4`; the reads are `>= 1`; the absent rows are absent; no unlisted line. `access.permission.denied` is `8` (the table said `1` plus run-log revisits; reconciled in Findings).
- Stripe: the owner's assistant cancelled the test subscription through the Stripe API (test account) at `02:58:10Z`; `customer.subscription.deleted` processed at `02:58:11Z` with no `errorCode`; no pending deliveries, read from that event's `pending_webhooks` = `0` (not from the dashboard).

**Task 4 pins (re-park, done before S14 at the owner's request, so Task 4 ran before Task 3):**

- `staging.tfvars` restored byte-equal to `origin/main` (diff `0` lines; `main` had not moved); files under `env/` naming `service_image`: `0`. The six parked tests pass (`.superpowers/sdd/t4-parked.log`).
- Pin 1b (`desired_count = 1` only): all six fail. Pin 1c (`service_image = "x"` added): all six fail. The file was restored after each (diff `0`).
- Pin 2 (a scratch copy of `infra/`, Terraform 1.11.4, no AWS credentials, `init -backend=false`): baseline `cell.tftest.hcl` `16` passed including `prod_database_off_fails`. Weakening the `infra/regions/au/main.tf:69` precondition to `... || true`: `prod_database_off_fails` FAILS (`Missing expected failure`). Weakening the `main.tf:77` check assert likewise: FAILS. The scratch copy was discarded; the worktree was untouched.

**Deviations:**

1. Amendment A2: the first OP enrolment code was lost from the clipboard before use; the owner ran `ops-operator recover` once (exit `0`, `recovered`, secret deleted `1`) and OP enrolled with the new code. Appendix C now expects operator `granted` `2`, `revoked` `1`, `recovery_regrant` `1`.
2. S1a: the one wrong set-up code step was skipped (the developer entered the real code first); it moved to S14, where U2 made `4` wrong tries instead of 1.
3. S1b: OP did not call back in S1; the set-up code had been given to the developer before S1, and it appeared in a screenshot in the assistant chat before it was used (consumed within minutes).
4. S1c: the passkey was saved on the developer's Android phone via hybrid (QR and Bluetooth), not Windows Hello (not set up on the PC); user verification was the phone lock. Close-out: delete from the phone.
5. Batching: `WINDOW_START_MS` was fixed at Apply 1 completion, and the S2 `checkout.session.completed` check moved to the end batch (bound read from timestamps against the payment time); S3's billing status `ok` and `starter` was the live gate.
6. Page-text excerpts in S1 to S4: some playwriter checks printed page text (UI labels, synthetic names; emails and ids masked) to find controls, against the runbook rule never to read page text. Secrets were not read from the page, but see the Incident note for the set-up code. From S5 on, booleans and counts only.
7. S6 to S6b: S6 ran out of its window before the third capture; S6b took it.
8. S9b: tab B was in another Brave window that playwriter could not attach, so the assistant observed only through the developer.
9. S14a: the OP ran the reset without the "Check who is asking" call-back to the developer (Deviation 5 of the section not exercised), and U1's other-channel confirmation was not done: both recorded no.
10. Task 4 ran before Task 3 at the owner's request (plan order swapped).
11. S14 set-up code: `4` wrong tries (the plan expected 1).
12. AGENTS.md §6: an agent ran the park apply (Apply 2), B13 and the Stripe cancel, at the owner's request in the owner's terminal.
13. Browser: the developer's usual Brave profile was used instead of a run-only profile (playwriter the only extension); the Brave profile close-out is therefore not recorded.
14. U1's passkey was saved on the developer's Android phone instead of Windows Hello (see Deviation 4).
15. The S2 webhook check moved to the owner's end batch (see Deviation 5); the owner read it between S2 and S3.

**Incident note:** the S1 set-up code appeared in a screenshot in the assistant chat (Deviation 3) and was also posted in a Slack direct message. It was single-use and was consumed minutes later, on staging. The project owner knows. The database is destroyed. The code is not recorded here.

**Findings:**

- The capture mask list missed the All Contacts Phone column: the first All Contacts capture showed U2's synthetic phone and was deleted at once, then retaken with the Phone column cells hidden. The runbook capture rules now name that column.
- The S12 wording "child count only, no View control" did not match the shipped list: it shows an Adults count and an open-detail "View household" button, with no child count and no reveal View (`apps/admin/src/family-records.tsx:2626-2660`). The evidence matches the intent (no names, counts only, no value reveal). The S12 row now says so.
- `access.permission.denied` is one `grants/list` refusal per U2 Users & Roles load with a community set. The admin calls `users/list` only after `grants/list` succeeds (`apps/admin/src/users-roles.tsx:522-554`); `grants/list` is refused for U2 (`apps/api/src/access-routes.ts:871`), so `users/list` is never called. The load runs on each community or version change (`apps/admin/src/users-roles.tsx:618-632`). This run: `8`, across S9b, S12, S13 and S13b; the per-visit split was not observed. S14 had none. Appendix C now says so. This replaces the earlier "2 per load" wording.
- Narrowed claims. Where a proof passed, these exceptions stand with it. P3: the call-back before the code was not done in S1, the wrong-code step moved to S14, and U1's "set-up code issued" mail was not recorded. P15: the call-back and U1's other-channel confirmation were not done (S14a). P14: "sent to set-up" is inferred from the B13 `totp_enrolled` count (`4`), not observed. P1: only what S0 recorded stands (requests `14`, all to the admin host); no host list was recorded.
- The Stripe restricted key is broader than needed (Invoices Write): a follow-up for the owner.
- Windows: `terraform test -filter` needs `tests\cell.tftest.hcl` (the forward-slash form ran `0` tests); a bare `condition = true` weakening is rejected by Terraform as an invalid expression, so the weakening keeps a variable reference.
- After the reload, `/sign-in` on the admin host answers the CloudFront `403` (the known deep-link follow-up); the runs reopened at `/`.

**Apply 2 and close-out (2026-12-06):**

- Apply 2 at `a14c0fa` (the pushed Task 4 SHA), run by the owner's assistant in the owner's terminal at the owner's request: `service_image` count `0`; plan `0 to add, 0 to change, 18 to destroy`, the same 18 addresses as Apply 1; `18` destroyed; completed `2026-12-06T03:03:36Z`.
- Read-back: RDS instances `0`, ECS clusters `0`. Post-apply plan: `No changes` (exit `0`). The held values were deleted. Staging is parked.
- Cost clock: `2026-12-05T04:41:18Z` to `2026-12-06T03:03:36Z` is `22.37` h (22 h 22 m 18 s), `USD 1.05` at `0.0468` per hour, inside the 24 h target.
- Developer close-out: paper and saved U1 backup codes destroyed: yes; U1 and U2 authenticator (TOTP) entries deleted: yes; U1 passkey deleted from the phone: yes. Brave profile cleared or removed: not recorded (the run used the developer's usual profile, not a dedicated one).

## Milestone proof (harness)

This section runs `tooling/proof` against the staging hostname (AGENTS.md section 6, `docs/specs/2026-12-06-staging-proof-harness.md`, `docs/specs/2026-12-07-proof-run-automation.md`, `docs/specs/2026-12-24-day-one-proof.md`). The owner's assistant may run staging steps in the owner's terminal, and the owner approves each apply and each one-off before it runs. Production applies and one-offs stay owner-only, and this section never touches production. The runbook records only the applies and their dates. Run evidence goes in the pull request body.

Shell variables and placeholders only, as above. Never print the account id, zone, URLs or inbox bucket name: print lengths instead. In zsh write `${VAR}:text`, not `$VAR:text`. Start with `setopt pipefail`. Do not put an inline `#` comment inside a command string.

### Order of a proof

1. `pnpm proof rehearse`, a local rehearsal that needs no staging and no AWS. It must pass twice in a row.
2. Pre-checks (read-only).
3. The unpark apply, then the one-offs on the empty database.
4. `pnpm proof go`, the staging proof. While it runs, start **The ops console sitting**. `go` stops once and waits for the owner. If a journey fails, resume it. If `go` itself is broken, `pnpm proof run` is the manual fallback.
5. Finish the sitting. Park, and record the evidence.

The rehearsal is not a proof. It finds harness bugs before the unpark. The staging run is the milestone proof.

### Pre-checks (read-only)

1. The latest `main` image and the admin build: run **Staging proof run → Pre-checks** for the SHA being proved. Stop if publish failed, the scan is not `COMPLETE`, or `CRITICAL` is above 0.
2. No receipt rule set is active yet in the account and Region. Before the first apply the count must be `0`. A count of `2` means another set is active: stop and ask the project owner, because only one can be active.

   aws ses describe-active-receipt-rule-set --profile ${AWS_PROFILE} --region ap-southeast-2 --query 'length(keys(@))' --output text

3. After the first apply only. The active set is the proof inbox (expected `true`), the inbox DKIM is `SUCCESS`, and SES's set-up test object reached the bucket (expected a count of `1` or more):

   aws ses describe-active-receipt-rule-set --profile ${AWS_PROFILE} --region ap-southeast-2 --query 'Metadata.Name == `ch-staging-proof`' --output text

   aws sesv2 get-email-identity --profile ${AWS_PROFILE} --region ap-southeast-2 --email-identity "inbox.${ZONE_NAME}" --query 'DkimAttributes.Status' --output text

   aws s3api list-objects-v2 --profile ${AWS_PROFILE} --region ap-southeast-2 --bucket ${PROOF_INBOX_BUCKET} --prefix mail/ --query 'length(Contents || `[]`)' --output text

### Still to set up, for the phone proof

- **Push.** Leave `enable_push` out of the variable file: a task can't start with the empty secret. The switch is then stored off. The switch, the question before publishing, the inbox and real sending are proved with the phones, after [`push-setup.md`](push-setup.md).
- **Giving.** GivingJar's test service is deployed by its own runbook, with one test client and core's staging API address on that client's allowed list. The Stripe sandbox has a Connect endpoint with exactly the events in `STRIPE_CONNECT_EVENTS` (`apps/api/src/giving-webhook.ts`). The owner types the values of `ch-staging-giving` at hidden prompts. Until then run `go --without giving`.

After the first unpark since the parked apply of 2026-12-25, the service's log must not show `send_brake_on` with an error class.

### Unpark apply

The chunk's approved spec must say why staging is unparked, the extra cost and how long it stays up (AGENTS.md section 6). Commit `enable_database = true` and `desired_count = 1` in `infra/regions/au/env/staging.tfvars`. `service_image` stays only in the gitignored file, set to the digest from the pre-check. Run **Before each apply** against that commit. From `infra/regions/au`:

    setopt pipefail

    PLAN_FILE=$(mktemp -u)

    terraform init -backend-config=backend/staging.hcl -lockfile=readonly

    terraform plan -var-file=env/staging.tfvars -var-file=env/staging.local.tfvars -out=${PLAN_FILE} -input=false | grep --line-buffered '^Plan:'

`${PLAN_FILE}` is a path outside this repository. Check the Plan line against what the chunk's spec expects, and stop if it differs. Then apply that file, delete it, and plan again. The second plan must show no changes. Record the SHA and the UTC completion time: the cost clock runs from here to the start of the park apply.

    terraform apply -input=false ${PLAN_FILE}

    rm -f ${PLAN_FILE}

    terraform plan -var-file=env/staging.tfvars -var-file=env/staging.local.tfvars -detailed-exitcode -input=false >/dev/null

### One-offs, once per unpark

A database that was just unparked is empty. Run these once, in this order, each checked as in its own procedure. `go` makes the owner itself. The operator grant for the ops console sitting is separate (**Ops console proof → One-offs**), and the project owner runs it.

1. `db-bootstrap`, then `db-migrate`, as in **Ops console proof → One-offs**. Check the exit codes there.
2. The billing one-offs, from **Stripe billing → billing-admin commands**:
   - `settings` (tax rate and trial days, as in **Stripe billing proof**);
   - `plan starter --lookup-key starter_monthly --trial-eligible true --entitlements module.engagement,module.forms,module.content,module.giving,module.records,module.volunteers,module.membership,module.commerce,people.directory,people.households,groups.basic,communications.email,giving.one_off,mobile.listing,communications.push`;
   - `seed-test-catalogue`.

The Stripe test-mode webhook must also be configured for staging, as in **Stripe billing proof** (an endpoint on the webhooks hostname at `/v1/stripe/webhook`, with its `whsec_` signing secret on the billing secret). Without it `billing-checkout` fails after the checkout, because the subscription never shows as Active.

Check two things in the Stripe sandbox before the unpark, because `billing-checkout` needs both. On 2026-12-26 both were missing:

- the endpoint sends every event in `STRIPE_WEBHOOK_EVENTS`;
- a setup-fee Price with the `setup_fee` lookup key exists (**Plan prices in the ops console**, step 3).

### Rehearse

    pnpm proof rehearse [--only <journey>] [--keep]

It needs Docker, `openssl` and the repository's dependencies, and no AWS or staging. It builds the API and its packages first (turbo, cached) and prints `build` if that fails. `go`, `run` and the other commands need no build. It starts a local stack (TLS Postgres, the real API and admin build, a mail sink and a fake Stripe Checkout, all on `.localhost` names), seeds billing, provisions an owner, adds the second parish, does the owner's part of giving with the stand-ins, runs every journey, then resumes from `engagement-public` against the state it just wrote, and tears the stack down. Its report is marked `target: local`. Fix every harness failure here before the unpark. A product finding (axe, console, requests) gets its own `fix/` pull request.

It prints two counts and fails above either limit:

- `emails: <total>` by kind: at most 80 by the end of `payments`, and 140 for a full run. Staging's SES sandbox sends 200 emails a day. Membership emails, the shop's staff alert, list email and news wait once 100 have gone out in 24 hours. So the journeys that need them run early, and a second full `go` never starts on the same day: use `--resume`.
- `invitations: <total>`: at most 20 with the resume, because the product allows 20 for one community in an hour. Journeys share staff users to stay within it.

On 30 December 2026 a full rehearsal sent 67 emails by the end of `payments` and 96 in all, the resume 7 more, with 18 invitations.

| Word printed       | Meaning and what to do                                                    |
| ------------------ | ------------------------------------------------------------------------- |
| `docker`           | Docker is not running or not installed. Start it and run again.           |
| `openssl`          | The `openssl` command is missing. Install it and run again.               |
| `port-busy <port>` | A host port the stack needs is taken. Stop whatever holds it, then rerun. |
| `hostname`         | A stack hostname does not end in `.localhost`. It is refused: do not use. |

### Go

    pnpm proof go [--keep] [--only <journey>] [--without giving]

`go` takes no typed values. It needs only the owner's AWS profile (ap-southeast-2). It derives the account, zone, URLs and inbox bucket, runs the pre-flight checks, makes the owner with a one-off, runs the journeys and sets the self-serve billing mode itself at the billing step. It prints only lengths, booleans and result words, for example `provision: created`, `secret deleted=true` and `mode: none`, then the journey table. The set-up code is made in memory, travels only in a short-lived encrypted secret, and is never printed or saved. The secret is force-deleted afterwards, on failure and on Ctrl-C too.

The 21 journeys, in order: `auth-owner`, `auth-invite-passkey`, `auth-backup`, `auth-reset`, `billing-readonly`, `billing-checkout`, `office`, `list-email`, `membership`, `shop`, `giving`, `payments`, `settings`, `people-contacts`, `people-family`, `people-children`, `pictures`, `engagement-mass-times`, `engagement-public`, `forms-public`, `app-member`. A failed journey is recorded with a masked screenshot, and the run goes on. The process exits non-zero if any journey failed. `--only <name>` runs the owner journey, the named journey and the journey it needs.

Before `payments`, `go` prints `emails sent in the last 24 hours:` with AWS's own count, also on a resume. Above about 80, expect the receipts and the alert to wait. `go` only prints the count: it does not stop at a limit, as a rehearsal does.

**The owner's part.** Before the first of `giving`, `payments` and `app-member` that runs, `go` prints `waiting for the owner:` with what is still missing, and how to add it. It checks every 15 seconds for at most 30 minutes.

- `second parish`: add a community to the run's organisation in the ops console, with exactly the slug `go` prints.
- `giving set-up`: `go` opens Stripe's test set-up page in a window. The owner fills it in with Stripe's published test values. The window closes by itself, and opens again if the set-up is not finished.
- `Stripe emails off`: the owner switches off Stripe's emails to donors for that account in Stripe, then an operator confirms it in the ops console.

What is still missing after 30 minutes is reported as `needs set-up`, and the process exits non-zero. Add it, then resume from that journey. `--without giving` reports `giving` and `payments` as `left out`, which is not a failure.

**GivingJar.** `giving` and `payments` need its test service, a value in `ch-staging-giving`, and `membership_payments_enabled` and `shop_payments_enabled` on in `staging.tfvars`. Its first deployment is the owner's, by `docs/runbooks/deploy-test.md` in its own repository. Without it, use `--without giving`.

If a journey fails, or the run is interrupted, the evidence folder is kept, with its `state.json`. Resume from the failed journey without making a new owner:

    pnpm proof go --resume <journey> --out <folder>

`<folder>` is the `ch-proof-<run>` folder under `PROOF_OUT` or the temp folder. `--resume` does not combine with `--only`. A resumed identity that has used 4 email-code starts in the last hour waits for a free start and prints the wait. Never loop a failing journey.

| Word printed                  | Meaning and what to do                                                                                                             |
| ----------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| `bucket-not-unique`           | Not exactly one `ch-staging-proof-inbox-` bucket. Check the unpark apply.                                                          |
| preflight words               | A named pre-flight refusal, for example `zone-is-production`, `account-mismatch`, `cluster-no-running-task`. Fix as named.         |
| `inbox-domain-not-configured` | The staging task does not set `PROOF_INBOX_DOMAIN`. Apply the current Terraform and wait for the new task.                         |
| `secret-name-busy`            | The fixed provision secret still exists after 60 s. Another run may be using it. Wait, then check it by hand. Do not delete blind. |
| `proof`, `proof_code`         | `provision-owner` refused the proof request, or could not store the code. Check the task's environment and the logs.               |
| `provision-failed <word>`     | `provision-owner` printed another word. Read that word's meaning in **Provision the first owner**.                                 |
| `secret-not-deleted`          | The provision secret is still there after 60 s. Delete it and stop. Do not continue until it is gone.                              |
| `mode-failed <word>`          | The self-serve step did not print `none`. The billing journeys and their dependants are skipped. Check the organisation.           |
| `needs set-up`                | The owner's part was not there. Add it, then `--resume` from that journey.                                                         |
| `resume-only`                 | `--resume` was given with `--only`. Use one or the other.                                                                          |
| `resume-owner`                | `auth-owner` cannot be resumed. A failed owner journey needs a fresh `go`.                                                         |
| `resume-unknown`              | The journey name is not in the default list.                                                                                       |
| `state-missing`               | No usable `state.json` in that folder. Check `--out`. If it is gone, start a fresh `go`.                                           |
| `state-mode`                  | `state.json` is not mode 0600. Do not loosen it: start a fresh `go`.                                                               |
| `state-repo`                  | The folder is not mode 0700, or is inside the repository. Use the original folder.                                                 |
| `state-zone`                  | The state was written for another zone or target. Use the folder from this staging run.                                            |

### The ops console sitting

The steps are listed under **The ops console sitting** in the spec of the proof being run, and are done in the owner's Chrome. The assistant fills in and clicks. The owner approves each passkey prompt. Write each step down as passed or failed in the pull request.

- The operator's own steps can start as soon as staging is up.
- The second parish, and Stripe's emails, come after `billing-checkout` has passed, so that `go` finds both when it waits.
- A refund made in Stripe comes after `giving`.

### Run (manual fallback)

If `go` itself is broken, run `pnpm proof preflight`, make the owner by hand, and then `pnpm proof run --keep`. The manual steps (a fresh `proof-owner-<run>@inbox.${ZONE_NAME}` owner through **Provision the first owner**, the ops console set-up code, and `billing-admin mode <organisation> self_serve` at the harness pause) are described in `docs/specs/2026-12-06-staging-proof-harness.md`; `run` still pauses and asks for them. `run` takes the inputs from `PROOF_ACCOUNT_ID`, `PROOF_ZONE`, `PROOF_API_URL`, `PROOF_ADMIN_URL` and `PROOF_INBOX_BUCKET`, or hidden prompts, and it reads no file. The owner signs in by email code 4 times in a run, and the server allows 5 starts in an hour for one address, so use a fresh owner for each full run.

### Evidence, the stored message and park

The evidence folder is a temp folder outside the repository, mode 0700 (under `PROOF_OUT` if set). `state.json` in it is mode 0600 and never holds the set-up code. For `go`, `rehearse` and `run`, the folder is deleted at exit only after a run in which every journey finished and `--keep` was not given. A failed or interrupted run keeps it. Open screenshots from that folder only, and delete the folder when the diagnosis is done. `pnpm proof report` prints the table of the newest kept run.

First run only: open one received sign-in message from the inbox bucket and confirm it carries the `Authentication-Results`, `X-SES-Spam-Verdict` and `X-SES-Virus-Verdict` headers. Print only whether each is present (yes or no), never the message. The harness fails closed if a header is missing.

Paste the report table into the pull request body, and nothing else from the run. It holds journey names, results, durations, counts and a **Problems** list (axe rule, impact, count, screen path with ids as `:id`, up to three cleaned selectors, failed requests by method, path and status, and console errors by category). It holds no hostname, query, body, node HTML or page text. Failure screenshots mask inputs, code displays, matching text and every iframe whole.

Never put these in the pull request, a log, a screenshot or this runbook: an email code, a TOTP secret or code, a backup code, the set-up code, a token, an invitation link, a hostname, a slug, an account id, an owner address. If a value of that kind appears, stop and tell the project owner.

Before parking, while the service is still up, the owner cancels every open test subscription in the Stripe sandbox, and the assistant checks that their `customer.subscription.deleted` webhooks were answered, as in **Close-out** step 1.

Then park: commit `enable_database = false` and `desired_count = 0`, with no `service_image` in any committed file, and apply as in **Unpark apply** from that commit. Check that the Plan line only destroys. Finish with a plan that shows no changes. Record the park SHA, its completion time and the hours the cost clock ran. Delete the evidence folder and unset the held variables:

    unset PROOF_INBOX_BUCKET PROOF_ACCOUNT_ID PROOF_ZONE PROOF_API_URL PROOF_ADMIN_URL PROOF_OWNER_EMAIL PROOF_COMMUNITY_SLUG

### Apply record

- Unpark (task 7) at `07448273`, completed 2026-12-07 at about 00:15Z (the evening of 2026-12-06 local time). The follow-up plan showed no changes.
- Park (task 8) at `41d2794c`, 2026-12-07 from 06:21Z to 06:25Z. The Plan line was 0 to add, 0 to change, 18 to destroy: the eight resources under `module.rds[0]`, the four db-ops resources and the six ECS ingress resources. The follow-up plan showed no changes (detailed exit code 0). A live read-only check found 0 RDS instances and 0 ECS services in `ch-staging`.
- The cost clock ran about 6 hours 6 minutes (target 4, hard stop 24).
- Parked apply at `1343225e`, 2026-12-25 from 18:01Z to 18:22Z. The Plan line was 26 to add, 11 to change, 6 to destroy: the giving, push, rate limit and Turnstile secrets, two mail alarms, the low-cap gateway routes, the parish web addresses of [ADR 0041](../adr/0041-community-hostnames.md) and the certificate that names them.
  - The assistant's app closed partway and stopped Terraform. What was left was a stale state lock, the wildcard address made in AWS but not in the state, and the old certificate. The owner approved finishing it: `force-unlock` after checking that no Terraform was running and the lock was that run's own, an import of the address after checking its target, and an apply whose plan held only the old certificate.
  - The follow-up plan showed no changes (detailed exit code 0). So run an apply where it survives the assistant's app closing, such as with `nohup`.
- The Turnstile secret got Cloudflare's published always-pass test key on 2026-12-25 (values before 0, after 1).
- Unpark for `day-one-proof` at `5bfe9dad`, completed 2026-12-26 at 00:20Z. The Plan line was 18 to add, 0 to change, 0 to destroy. The follow-up plan showed no changes, and the five one-offs exited 0. The service's log had no `send_brake_on` while staging was up.
- Park at `c56eff7a`, 2026-12-26 from 02:03Z to 02:07Z. The Plan line was 0 to add, 0 to change, 18 to destroy. The follow-up plan showed no changes (detailed exit code 0). A live read-only check found 0 RDS instances, 0 manual snapshots and 0 ECS clusters.
  - Before it, the four open test subscriptions were cancelled in the Stripe sandbox and their four webhooks answered 200 while the service was still up. Three made-up logo files were deleted from the two files buckets.
- The cost clock ran about 1 hour 43 minutes (target 8, hard stop 24), about USD 0.08.
- Unpark for `parish-office-proof` at `f1ab0c73`, completed 2027-01-01 at 10:34Z. The Plan line was 18 to add, 1 to change, 0 to destroy; the change was the admin's content policy. The follow-up plan showed no changes, and the one-offs exited 0. The service's log had no error. It had one `send_brake_on` without an error class, when 100 of the 200 emails a day were sent: broadcasts then wait, and sign-in codes go on.
- Park at `381b24a3`, 2027-01-01 from 11:45Z to 11:49Z. The Plan line was 0 to add, 0 to change, 18 to destroy. The follow-up plan showed no changes (detailed exit code 0). A live read-only check found 0 RDS instances and 0 ECS clusters.
  - Before it, the one open test subscription was cancelled in the Stripe sandbox and its webhook answered 200 while the service was still up. Seven made-up files were deleted from the two files buckets.
- The cost clock ran about 1 hour 15 minutes (target 6, hard stop 24), about USD 0.06.

## Restore drill

Quarterly, and only against staging. Restore the staging database to a new instance from point-in-time recovery. Record the time taken against the 4-hour target. Then delete the restored instance, because it bills by the hour. This drill does not restore production. Reading `SHOW max_connections` belongs to `first-running-task`, not to this drill.
