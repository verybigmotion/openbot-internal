# Team server on AWS

The team server is one OpenBot server in our AWS account, in `eu-central-1`. It runs an image
that we build from branch `aws` of `verybigmotion/openbot-internal`. Colleagues use it from the
official apps. The design is in
[2026-12-19-aws-server-design.md](superpowers/specs/2026-12-19-aws-server-design.md).

## Resources

All resources have the tag `Project=openbot`. `scripts/aws/provision.sh` makes them.

| Resource | Name |
| --- | --- |
| ECR repository | `openbot` (immutable tags, keeps 5 images) |
| VPC, subnet, route table, internet gateway | `openbot`, `10.80.0.0/16` |
| Security group | `openbot`, no inbound rule |
| EC2 instance | `openbot`, `t3a.large`, Ubuntu 24.04, CPU credits `standard` |
| Data volume | `openbot-data`, gp3 50 GB, mounted at `/srv/openbot-data`, kept at termination |
| Snapshots | Data Lifecycle Manager, each day at 02:00 UTC, keeps 7 |
| Roles | `openbot-image-push` (GitHub OIDC, branch `aws` only), `openbot-instance` |
| Alarms | `openbot-status-check`, `openbot-data-disk` (85 %), `openbot-snapshot-failed` |
| SNS topic | `openbot-alerts`: `team@bigmotion.ai`, `platon@appscale.team` |

The AWS key is in the `.env` file of miqla or chedrik. Load it into the shell, never print it:

```sh
set -a; eval "$(grep -E '^(AWS_ACCESS_KEY_ID|AWS_SECRET_ACCESS_KEY)=' ../miqla/.env | tr -d '\r')"; set +a
```

`provision.sh` without `--apply` shows `exists` or `create` for each resource and changes nothing.
With `--apply` it makes the missing ones. A second run makes no duplicate.

## Build

Each push to branch `aws` starts the workflow **AWS image** (`.github/workflows/aws-image.yml`). It
builds the AppImage and the Docker image, starts and stops the image once, and pushes
`<account>.dkr.ecr.eu-central-1.amazonaws.com/openbot:<version>-<commit>`. The run summary shows
the tag. The repository variable `AWS_IMAGE_ROLE_ARN` names the role. A build takes about one hour.

## Deploy

```sh
scripts/aws/deploy.sh <version>-<commit>
```

The script refuses a lower version, and for the same version a commit that does not follow the
running one. Then it stops the container, makes a snapshot of the data volume, starts the new image
and shows `openbot status`. Never start an older image on the data: an older OpenBot cannot open a
database that a newer one migrated.

## MCP access

Coding agents and apps connect to `https://mcp.openbot.appscale.team/mcp` with a key from
Server Settings > MCP access (select the public HTTPS address). The `mcp-tunnel` service runs
the Cloudflare Tunnel `openbot-mcp` (account Screen Story) in the network of the `openbot`
container and sends the requests to `127.0.0.1:28418`. Cloudflare can see these requests.
The tunnel token is in `/srv/openbot/mcp-tunnel.env` (`TUNNEL_TOKEN=…`, mode 600) and is not in
the repository. Make this file before the first deploy on a new server.

## Admin access

There is no SSH. Use Session Manager:

```sh
aws ssm start-session --region eu-central-1 --target <instance ID>
sudo docker exec -it openbot openbot status
```

`openbot login`, `logout`, `name` and `mobile-connect` work in the same way. The container log:
`sudo docker logs --tail 200 openbot`.

## Providers

- Claude through kie.ai: Settings > Providers > Claude > Environment on the server:
  `ANTHROPIC_BASE_URL` = `https://api.kie.ai/anthropic`, `ANTHROPIC_AUTH_TOKEN` = the kie.ai key, and
  `ANTHROPIC_API_KEY` empty. kie.ai served `claude-sonnet-4-5` and `claude-sonnet-4-6` on 2026-12-19.
- Grok through kie.ai: add a custom provider with the OpenCode harness, base URL
  `https://api.kie.ai/grok/v1`, the kie.ai key, and the model `grok-4-7`. kie.ai has only the OpenAI
  Responses API for Grok, so this fork sends this base URL to the Responses API
  (`usesResponsesApi` in `src/backend/opencode-config.ts`). Keep this change when you merge upstream.
- Built-in Grok through kie.ai, next to a Grok account that signed in with xAI: Settings > Providers >
  Grok > add an account with an API key, and paste the kie.ai key. Then select that account in the
  model menu of each agent that must use kie.ai. A key that starts with `xai-` is an xAI key and works
  as before. Another key is a kie.ai key: the account gets `XAI_API_KEY` = the key and
  `GROK_MODELS_BASE_URL` = `https://api.kie.ai/xai/v1` (`grokKeyEnvironment` in
  `src/backend/grok-kie-models.ts`), and Grok Build loads the model list from kie.ai.
- kie.ai refuses Chat Completions for Grok (HTTP 406), and Grok Build uses Chat Completions for a
  model without `api_backend`. Grok Build reads model settings only from `config.toml` in its
  `GROK_HOME` (`GROK_CONFIG` and `GROK_CONFIG_PATH` did not work in Grok Build 1.0.116). So OpenBot adds
  `[model."<id>"]` with `api_backend = "responses"` and `env_key = "XAI_API_KEY"` to that file for
  each kie.ai model that has no entry. It does this when it checks a kie.ai key account
  (`prepareGrokKeyHome`, from `https://api.kie.ai/xai/v1/models`) and at each Grok start from the list
  that Grok keeps in `models_cache.json` (`addCachedKieModelEntries`). It does not change an entry that
  is already there.
- The Grok provider also accepts provider environment variables (Settings > Providers > Grok >
  Environment). They apply to all Grok accounts; account values win. Keep the changes for both when
  you merge upstream: the `grok` value in `PROVIDER_ENVIRONMENT_PROVIDERS` and in the
  `provider-environment-v1` wire list, and the Grok `keyAccount` in `src/backend/provider-drivers.ts`.
- Agents can read these variables. Each member who can run an agent can read the kie.ai key.

## Members

The free license gives 3 members, owner included. For more, the owner account needs a Team license.

## Upstream releases

The official apps of the colleagues support a server for 60 days. Merge each new upstream release
tag into `aws` at least once a month, push, and deploy the new image:

```sh
git fetch --no-tags https://github.com/openbot-hub/openbot refs/tags/<tag>:refs/upstream-tags/<tag>
git merge refs/upstream-tags/<tag>
```

Do not push tags to the fork: `release.yml` starts on a `v*.*.*` tag.

## Restore

1. Set the instance to stopped.
2. Make a volume from the snapshot in `eu-central-1a`, with the tags of the old volume.
3. Detach the old volume and attach the new one as `/dev/sdf`. Keep the old volume until the server works.
4. Start the instance. The mount uses the file system UUID, which is the same in the snapshot.

## Cost

About $80 a month: the instance $63, gp3 storage $7.6, the public IPv4 address $3.7, and about $5
for snapshots, ECR and CloudWatch. kie.ai credits are separate.
