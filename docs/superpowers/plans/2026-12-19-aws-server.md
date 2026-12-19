# OpenBot team server on AWS Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** One OpenBot server on our AWS account, from an image that we build from the fork.

**Architecture:** Branch `aws` of `verybigmotion/openbot-internal` starts at upstream `v0.92.0`. A
GitHub workflow builds the Linux AppImage and the Docker image on a push to `aws` and pushes it to
ECR through OIDC. One EC2 `t3a.large` in its own VPC runs it with Docker Compose. SSM is the only
admin path.

**Tech Stack:** AWS CLI v2 (bash), GitHub Actions, Docker Compose, Ubuntu 24.04.

**Spec:** `docs/superpowers/specs/2026-12-19-aws-server-design.md`

## Global Constraints

- Region `eu-central-1`. Tag `Project=openbot` on each resource.
- AWS identity `miqla-deploy-temp` from `D:\Work\verybigmotion\miqla\.env`. Load the key into the
  shell environment only. Never print it. Do not change its permissions. On `AccessDenied`, stop
  and ask the developer.
- No inbound security group rule. IMDSv2 required, hop limit 1.
- Do not push tags to the fork (`release.yml` starts on `v*.*.*`). Push only branch `aws`.
- No comments in code, YAML or shell (repository rule). STE English in docs and commits.
- Container options of `docs/docker.md`: `seccomp.json`, `no-new-privileges`, `shm_size 1g`,
  60 s stop. Never `seccomp=unconfined`, `--privileged` or `--no-sandbox`.
- Alarm emails: `team@bigmotion.ai`, `platon@appscale.team`.

## Review Focus

- A second run of `provision.sh` must find each resource by name or tag and make no duplicate.
- `deploy.sh` with a tag lower than the running version must stop before it stops the container.
- A reboot of the instance must mount `/srv/openbot-data` again and start the container.
- The data volume must stay when the instance is terminated (`DeleteOnTermination` false).
- The kie.ai key and the AWS key must not appear in a log, a commit or command output.

---

### Task 1: Branch and AWS preflight

**Files:** none in the repository. Worktree `D:\Work\verybigmotion\openbot-aws`.

- [ ] Fetch `refs/tags/v0.92.0` from `https://github.com/openbot-hub/openbot`. Make worktree
  `../openbot-aws` with branch `aws` at that tag. Copy the spec and this plan into it.
- [ ] `bun install --frozen-lockfile` in the worktree (the pre-commit hook needs it).
- [ ] Read-only preflight with the AWS key: `sts get-caller-identity`; `iam list-open-id-connect-providers`;
  in `eu-central-1` and `us-east-1`: security groups with an inbound `0.0.0.0/0` or `::/0` rule,
  `rds describe-db-instances` with `PubliclyAccessible`. Expected: a short list for the developer.

### Task 2: Image workflow

**Files:** Create `.github/workflows/aws-image.yml`.

- On `push` to `aws` and `workflow_dispatch`. Runner `ubuntu-24.04`. `permissions: id-token: write,
  contents: read`. Concurrency group `aws-image`.
- Steps from `release.yml` jobs `linux` and `docker`, x64 only: checkout, `./.github/actions/setup-bun`,
  `xvfb`, install Codex, Claude and Grok runtimes, `bun run dist:linux`, `docker build` with
  `VERSION` = `package.json` version and `REVISION` = `github.sha`, the start and stop check.
- `aws-actions/configure-aws-credentials` with `role-to-assume` from repository variable
  `AWS_IMAGE_ROLE_ARN`, region `eu-central-1`; ECR login; push
  `<account>.dkr.ecr.eu-central-1.amazonaws.com/openbot:<version>-<sha7>`.
- [ ] Verify: `actionlint`-free YAML parse with `bun -e "require('yaml').parse(...)"`.
- [ ] Commit.

### Task 3: Provision script

**Files:** Create `scripts/aws/provision.sh`, `scripts/aws/user-data.sh`.

- `provision.sh` reads `AWS_REGION` (default `eu-central-1`). It finds or makes, in order: ECR
  repository `openbot` with a lifecycle rule (keep 5); OIDC provider
  `token.actions.githubusercontent.com` (reuse); role `openbot-image-push` (trust
  `repo:verybigmotion/openbot-internal:ref:refs/heads/aws`, ECR push to `openbot` only); VPC
  `openbot` `10.80.0.0/16`, subnet `10.80.1.0/24` with public IPv4, internet gateway, route
  table; security group `openbot` with no inbound rule; role and instance profile
  `openbot-instance` (`AmazonSSMManagedInstanceCore` and ECR pull from `openbot`); instance
  `openbot` (`t3a.large`, credits `standard`, Ubuntu 24.04 AMI from SSM parameter
  `/aws/service/canonical/ubuntu/server/24.04/stable/current/amd64/hvm/ebs-gp3/ami-id`, root
  gp3 30 GB, data gp3 50 GB at `/dev/sdf` with `DeleteOnTermination` false, IMDSv2, hop limit 1,
  user data from `user-data.sh`); DLM policy for tag `Backup=openbot-daily` (daily, keep 7); SNS
  topic `openbot-alerts` with both emails; alarms `StatusCheckFailed` and DLM failure.
- Each step prints `exists` or `create`. With `--apply` it makes; without it prints only.
- `user-data.sh`: install Docker Engine and Compose plugin from the Docker apt repository; find
  the data device by EBS volume ID (NVMe name); `mkfs.xfs` only with no file system; fstab with
  `nofail`; `chown 1000:1000`; install the CloudWatch agent for disk use of `/srv/openbot-data`;
  write `/srv/openbot/compose.yaml` and `seccomp.json` from the image tag at deploy time.
- [ ] Run without `--apply`. Expected: all `create`. Then with `--apply`. Run again: all `exists`.
- [ ] Set repository variable `AWS_IMAGE_ROLE_ARN` with `gh variable set`.
- [ ] Commit.

### Task 4: Deploy script

**Files:** Create `scripts/aws/deploy.sh`, `scripts/aws/compose.yaml`.

- `deploy.sh <tag>`: find instance `openbot`; read running tag from
  `/srv/openbot/current-tag`; refuse when `<tag>` version is lower (`sort -V`), or same version and
  the commit of `<tag>` is not a descendant of the running commit (`git merge-base --is-ancestor`).
  Then SSM `AWS-RunShellScript`: ECR login, `docker pull`, extract `seccomp.json` from the image
  release folder, `docker compose down` (wait), snapshot of the data volume with the container
  stopped, write the tag, `docker compose up -d`, wait, `openbot status`.
- `compose.yaml`: image from `OPENBOT_IMAGE`, bind `/srv/openbot-data:/data`, options as in
  Global Constraints, `restart: unless-stopped`, log rotation.
- [ ] Verify: `deploy.sh` with a lower tag exits non-zero before any SSM command.
- [ ] Commit, push branch `aws`. Expected: workflow `aws-image` green, image in ECR.

### Task 5: Launch

- [ ] `deploy.sh <tag from Task 4>`. Expected: `openbot status` answers.
- [ ] User namespace check of `docs/docker.md` on the instance. If it fails, stop and ask.
- [ ] Reboot the instance. Expected: container up, data mounted.
- [ ] Developer signs in: SSM session, `docker exec -it openbot openbot login`, email code.

### Task 6: Providers

- [ ] Developer sets Claude Environment in the app: `ANTHROPIC_BASE_URL=https://api.kie.ai/anthropic`,
  `ANTHROPIC_AUTH_TOKEN`, empty `ANTHROPIC_API_KEY`. One short agent turn answers.
- [ ] Test `POST https://api.kie.ai/grok/v1/chat/completions` with model `grok-4-7` through an
  agent on the server (key not in this session). If it works, add a custom provider. If not, ask.

### Task 7: Runbook

**Files:** Create `docs/aws-team-server.md`: resources, build, deploy, sign-in, backups, restore,
monthly upstream merge, cost.

- [ ] Commit, push.
