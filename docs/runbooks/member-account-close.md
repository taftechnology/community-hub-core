# Member account close

This runbook closes a parishioner's sign-in account after a deletion left it open. The design is in [ADR 0040](../adr/0040-member-self-deletion.md).

## When to use it

When a parishioner deletes their account in the app, the contact, the link and the membership are removed in one transaction. The service then closes the sign-in account, a second step that runs after the commit. If that second step fails, the service still answers "deleted" and logs one line, `member_close_failed`, with the account id and the error class. Nothing else is logged.

The person has already lost access: their token is refused, because the contact and link are gone. What remains is an account row with a name and an address that nothing reaches. Close it with the steps below.

## Who runs it

The project owner alone runs this. An agent does not. The command runs as a one-off override of the service task definition (`/app/member-close.js`), like [`ops-operator.md`](ops-operator.md). It adds no HTTP route and needs no change to IAM roles.

## Find the accounts

Search the service log group for the line. Read the account id and the error class only.

    aws logs filter-log-events --profile ${AWS_PROFILE} --log-group-name ${LOG_GROUP} \
      --filter-pattern '"member_close_failed"' --query 'events[].message' --output text

An account id is a UUID with no meaning outside the identity schema. Never copy a name, an address or a token into a ticket or into evidence. The log never holds them.

## Before you close

Check that the id is the one a `member_close_failed` line named. The command refuses an account that is still used, so a mistyped id or a line for an account another community kept open closes nothing. It prints `refused` when either of these holds:

- A live operator grant.
- A membership or a role in any organisation (the command asks `app.member_account_in_use`).

A `refused` for an account a log line named means it is still used, and the line can be ignored. It also prints `refused` when the identity module refuses the close.

## Run

For each account id, run the service task definition with the container `command` set to `["node","/app/member-close.js"]` and the environment `MEMBER_CLOSE_ACCOUNT_ID` set to that id. Use the task security group, subnet and public address assignment from [`apply-staging-au.md`](apply-staging-au.md).

    TASK_ARN=$(aws ecs run-task \
      --profile ${AWS_PROFILE} \
      --cluster ${CLUSTER} \
      --task-definition ${SERVICE_TASK_DEFINITION} \
      --launch-type FARGATE \
      --network-configuration "awsvpcConfiguration={subnets=[${SUBNET}],securityGroups=[${TASK_SECURITY_GROUP}],assignPublicIp=ENABLED}" \
      --overrides "{\"containerOverrides\":[{\"name\":\"service\",\"command\":[\"node\",\"/app/member-close.js\"],\"environment\":[{\"name\":\"MEMBER_CLOSE_ACCOUNT_ID\",\"value\":\"${ACCOUNT_ID}\"}]}]}" \
      --query 'tasks[0].taskArn' --output text)

Wait for the task to stop, then read the exit code and the one line it wrote:

    aws ecs wait tasks-stopped --profile ${AWS_PROFILE} --cluster ${CLUSTER} --tasks ${TASK_ARN}

    aws ecs describe-tasks --profile ${AWS_PROFILE} --cluster ${CLUSTER} --tasks ${TASK_ARN} \
      --query 'tasks[0].[containers[0].exitCode,stoppedReason]' --output text

    aws logs get-log-events --profile ${AWS_PROFILE} --log-group-name ${LOG_GROUP} \
      --log-stream-name "service/service/${TASK_ARN##*/}" --query 'events[].message' --output text | tr '\t' '\n'

Running the close twice for the same account is safe.

## Results

| Exit | Stdout   | Stderr               | Meaning and what to do                                                                                                                                 |
| ---- | -------- | -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 0    | `closed` | empty                | The account has no name, no address that can be matched, no passkeys and no live sessions. Go to the next account.                                     |
| 1    | empty    | `env`                | `MEMBER_CLOSE_ACCOUNT_ID` is missing or is not a UUID, or the service environment could not be read. Fix and run again.                                |
| 1    | empty    | `refused`            | The account holds a live operator grant or is still used in an organisation, or the identity module refused the close. Do not close it. Ask the owner. |
| 1    | empty    | `kms`                | The envelope-key call failed. Check the key grant and status in `ap-southeast-2`, then run again.                                                      |
| 1    | empty    | `connect`            | The database connection failed (a network, DNS or TLS problem). Check the task security group and subnet.                                              |
| 1    | empty    | `connect <SQLSTATE>` | The database returned that error code. Check database health and credentials, then run again.                                                          |
| 1    | empty    | `fail`               | Anything else. The word is the only evidence. Check the service logs, fix the cause and run again.                                                     |
| none | no log   | none                 | The task never started. The stopped reason names the cause. Do not copy it into evidence, it can name a registry.                                      |

## Evidence

Record counts and the fixed words above only: how many `member_close_failed` lines, how many `closed`, how many refused. Never record an account id beside a name or an address.
