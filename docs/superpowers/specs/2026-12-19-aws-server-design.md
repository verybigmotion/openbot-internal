# OpenBot team server on AWS

Date: 2026-12-19. Status: for approval. Answers of the developer added on 2026-12-19.

## Intent

The team wants one OpenBot server on its own AWS account. Colleagues use it from the official
apps (desktop, `openbot.run/app`, phone) to run many agents and chats. The models are Claude and
Grok through kie.ai. The team builds the Docker image itself from the fork
`verybigmotion/openbot-internal`, so it can change the code.

## Goals

- One server, always on, in `eu-central-1`.
- Many agents and chats on it. Up to 3 people now (free license: owner plus 2 members).
- Claude through kie.ai, and Grok through kie.ai.
- Our own image, built from our fork, in our own registry.
- Daily backups of `/data`.
- Cost at most $100 a month.

## Non-goals

- No move of the account service, Signal, TURN or hosted servers off Cloudflare and Leaseweb.
  The server uses `api.openbot.run` and `signal.openbot.run`.
- No paid license or `server_member_limits` row now. Up to 10 people comes later.
- No high availability. One instance, one data volume.
- No ECS, no Fargate (see Approaches).

## Anti-goals

- The server must not get access to the miqla and chedrik production resources in the same AWS
  account. Agents have full access inside the container.
- No Electron sandbox off: no `seccomp=unconfined`, `--privileged` or `--no-sandbox`.
- No downgrade of the image on live data.
- No secret in the repository, in the image, in logs, or in the chat output of the build.

## Constraints

- AWS access: the IAM user `miqla-deploy-temp` from `miqla/.env` (the same key is in
  `chedrik/.env`). Its permissions are not confirmed. The first step checks them.
- The fork is public, so GitHub-hosted runners are free. Actions are on, but the fork has no
  workflow runs yet.
- Team API support window is 60 days. Colleagues use official apps that follow upstream. The
  fork must merge upstream at least once a month and rebuild, or new apps show "update required".
- Fork changes stay small and in new files, so upstream merges do not conflict. The repository
  rules apply (no comments in code, STE English, no new tests outside the protected areas).

## Approaches

1. **One EC2 instance with Docker Compose (picked).** The official `docker/compose.yaml` and
   `docker/seccomp.json`, with the image from our ECR. Simple, close to the tested VPS setup.
2. ECS on EC2 (`docs/aws-ecs.md`). CloudWatch logs and task definition deploys, but not tested
   on AWS, needs a `daemon.json` work-around and more IAM. Small gain for one server.
3. Fargate. Not possible: no seccomp profile for the sandbox, and SQLite WAL does not work on EFS.

The developer picked approach 1, with our own image build.

## Design

### Image build (fork)

- New workflow `.github/workflows/aws-image.yml` in the fork, `workflow_dispatch` only, on
  `ubuntu-24.04` (x64 only).
- It builds the `aws` branch.
- Steps follow the `linux` and `docker` jobs of `release.yml`: set up Bun, install the Codex,
  Claude and Grok runtimes, `bun run dist:linux`, then `docker build --file docker/Dockerfile`
  with `VERSION` from `package.json` and `REVISION` from the commit. Then the start and stop check
  of `release.yml`.
- No lint or typecheck in this workflow (upstream CI covers it). No signing.
- Push to ECR repository `openbot` with tag `<version>-<short sha>`. No `latest` tag.
- Auth: GitHub OIDC, IAM role `openbot-image-push` that trusts only this repository and can push
  only to that ECR repository. No static AWS key in GitHub.
- ECR lifecycle: keep the last 5 images.

### AWS resources

All with tag `Project=openbot`.

- VPC `openbot` (own CIDR, no peering), one public subnet, internet gateway, no NAT gateway.
- Security group: no inbound rule, all outbound.
- Instance `t3a.large` (2 vCPU, 8 GiB), CPU credits `standard` so cost cannot grow,
  Ubuntu 24.04 LTS, public IPv4 for outbound traffic.
- IMDSv2 only, hop limit 1, so containers cannot read the instance role credentials.
- Instance role: `AmazonSSMManagedInstanceCore` and ECR pull from repository `openbot` only.
- Root volume gp3 30 GB. Data volume gp3 50 GB at `/srv/openbot-data`, owner 1000:1000,
  `DeleteOnTermination` false.
- Admin access only through SSM Session Manager and Run Command. No SSH key, no port 22.
- Docker Engine from the Docker apt repository (29.5 or newer), with the Compose plugin.

### Container

- `docker/compose.yaml` of the same commit, with `image` set to our ECR tag and a bind mount of
  `/srv/openbot-data` to `/data`. Options as in `docs/docker.md`: seccomp profile,
  `no-new-privileges`, `shm_size: 1g`, `stop_grace_period: 60s`, restart `unless-stopped`.
- After the first start, run the user namespace check of `docs/docker.md`. If the AppArmor
  restriction of Ubuntu 24.04 blocks it, stop and decide with the developer.
- Sign-in: `docker compose exec openbot openbot login` through an SSM session. The developer types
  the email code.

### Deploy and upgrade

- Script `scripts/aws/deploy.sh` (run from a developer computer with AWS CLI). It sends an SSM
  Run Command: stop the container, wait for it to exit, snapshot the data volume, pull the new
  tag, start with the new tag, then show `openbot status`.
- The script refuses a version lower than the running one.

### Backups

- Data Lifecycle Manager: a daily snapshot of the data volume, keep 7. These are crash-consistent.
- The deploy script makes a snapshot with the container stopped before each upgrade.
- Restore: a new volume from a snapshot, mounted in place of the data volume.

### Providers

- Claude: Settings > Providers > Claude > Environment on the server:
  `ANTHROPIC_BASE_URL=https://api.kie.ai/anthropic`, `ANTHROPIC_AUTH_TOKEN=<kie key>`, and an empty
  `ANTHROPIC_API_KEY`. Check with one short agent turn.
- Grok: kie.ai documents only the OpenAI Responses API for Grok (`/grok/v1/responses`). OpenBot
  custom providers use Chat Completions for this address (`src/backend/opencode-config.ts`).
  First test with one request whether `https://api.kie.ai/grok/v1/chat/completions` works.
  If it works, add Grok as a custom provider in the app. If not, the developer picks one of: a
  small translation proxy container next to OpenBot, or a change in the fork.
- The kie.ai key goes only into the app (encrypted on the server). Never into a file or log.

### Cost (eu-central-1, on-demand, from the AWS Price List API on 2026-12-19)

| Item | Month |
| --- | --- |
| `t3a.large` ($0.0864/h) | $63 |
| gp3 80 GB ($0.0952/GB) | $7.6 |
| Public IPv4 ($0.005/h) | $3.7 |
| Snapshots, ECR, logs | about $5 (estimate, not from the price list) |
| Total | about $80 |

kie.ai usage is paid separately in kie.ai credits.

## Calls made by the designer

- `miqla-deploy-temp` is used only to make the resources. Its own permissions do not change.
- If the account already has the GitHub OIDC provider, reuse it and do not change it.
- Before the first instance start, a read-only check of both regions: security groups open to
  `0.0.0.0/0` or to AWS ranges, and public RDS or other public endpoints. If one trusts the
  network, add a host egress deny list as in `docker/instances`.
- CloudWatch alarms: failed instance status check, data volume over 85 %, failed DLM snapshot.

## Decisions of the developer (2026-12-19)

- Build source: upstream release tags. The fork branch `aws` starts at an upstream tag (now
  `v0.92.0`). Our changes go on top. To upgrade, merge the next upstream tag into `aws`. Image tag:
  `<version>-<short sha>`. The deploy guard refuses a lower version, and for the same version it
  refuses a commit that is not a descendant of the running one.
- `miqla-deploy-temp` should have enough permissions. If a call is refused, stop and ask the
  developer. Do not change the permissions of that user.
- Alarms go to an SNS topic `openbot-alerts` with email subscriptions for `team@bigmotion.ai` and
  `platon@appscale.team`. Both must confirm the subscription email.
- Monthly upstream merge: the developer asks for it. No schedule now.

## Left to the builder

- Exact CIDR, resource names, and the AMI ID lookup (SSM public parameter for Ubuntu 24.04).
- Where the AWS CLI steps live: one script `scripts/aws/provision.sh` in the fork, idempotent,
  that prints what it will make and asks before it makes it.
- The form of the release notes: the fork adds no `changelog.d` entry for infra-only files unless
  CI of the fork asks for one.
