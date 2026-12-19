#!/usr/bin/env bash
set -euo pipefail
export MSYS_NO_PATHCONV=1 AWS_PAGER=""

region=${AWS_REGION:-eu-central-1}
tag=${1:?Usage: deploy.sh <version>-<commit>}
[[ "$tag" =~ ^([0-9]+\.[0-9]+\.[0-9]+[^-]*)-([0-9a-f]{7})$ ]] || { echo "The tag must be <version>-<7 hex characters>." >&2; exit 1; }
version=${BASH_REMATCH[1]}
commit=${BASH_REMATCH[2]}

aws_() { aws --region "$region" "$@" | tr -d '\r'; }

ssm_run() {
  local params id status
  params=$(mktemp)
  printf '%s' "$1" | base64 -w0 | python -c 'import json,sys;print(json.dumps({"commands":["echo "+sys.stdin.read()+" | base64 -d | bash"],"executionTimeout":["1800"]}))' >"$params"
  command -v cygpath >/dev/null && params=$(cygpath -m "$params")
  id=$(aws_ ssm send-command --instance-ids "$instance" --document-name AWS-RunShellScript --parameters "file://$params" \
    --query Command.CommandId --output text)
  while :; do
    status=$(aws_ ssm get-command-invocation --command-id "$id" --instance-id "$instance" --query Status --output text 2>/dev/null || echo Pending)
    case $status in Success | Failed | TimedOut | Cancelled) break ;; esac
    sleep 5
  done
  aws_ ssm get-command-invocation --command-id "$id" --instance-id "$instance" --query StandardOutputContent --output text
  aws_ ssm get-command-invocation --command-id "$id" --instance-id "$instance" --query StandardErrorContent --output text >&2
  [ "$status" = Success ]
}

git cat-file -e "$commit^{commit}" 2>/dev/null || { echo "Commit $commit is not in this clone. Fetch it first." >&2; exit 1; }
[ "$(git show "$commit:package.json" | python -c 'import json,sys;print(json.load(sys.stdin)["version"])' | tr -d "\r")" = "$version" ] || { echo "Commit $commit is not version $version." >&2; exit 1; }

account=$(aws_ sts get-caller-identity --query Account --output text)
image=$account.dkr.ecr.$region.amazonaws.com/openbot:$tag
aws_ ecr describe-images --repository-name openbot --image-ids imageTag="$tag" --query 'imageDetails[0].imageDigest' --output text >/dev/null

instance=$(aws_ ec2 describe-instances --filters Name=tag:Name,Values=openbot Name=instance-state-name,Values=running \
  --query 'Reservations[0].Instances[0].InstanceId' --output text)
[ "$instance" != None ] || { echo "No running instance openbot." >&2; exit 1; }
volume=$(aws_ ec2 describe-volumes --filters Name=tag:Name,Values=openbot-data --query 'Volumes[0].VolumeId' --output text)

running=$(ssm_run 'cat /srv/openbot/current-tag 2>/dev/null || true' | tr -d '[:space:]')
if [ -n "$running" ]; then
  running_version=${running%-*}
  running_commit=${running##*-}
  lowest=$(printf '%s\n%s\n' "$version" "$running_version" | sort -V | head -1)
  if [ "$version" != "$running_version" ] && [ "$lowest" = "$version" ]; then
    echo "Refused: $tag is older than the running $running." >&2
    exit 1
  fi
  if [ "$version" = "$running_version" ] && ! git merge-base --is-ancestor "$running_commit" "$commit"; then
    echo "Refused: $commit does not follow the running commit $running_commit." >&2
    exit 1
  fi
fi
echo "Running: ${running:-none}. New: $tag."

compose=$(git show "$commit:scripts/aws/compose.yaml" | base64 -w0)
seccomp=$(git show "$commit:docker/seccomp.json" | base64 -w0)

ssm_run "set -euo pipefail
cd /srv/openbot
docker pull -q $image
echo $compose | base64 -d >compose.yaml.next
echo $seccomp | base64 -d >seccomp.json.next
if [ -f compose.yaml ]; then docker compose down --timeout 60; fi
echo stopped"

snapshot=$(aws_ ec2 create-snapshot --volume-id "$volume" --description "openbot before $tag" \
  --tag-specifications "ResourceType=snapshot,Tags=[{Key=Name,Value=openbot-before-$tag},{Key=Project,Value=openbot}]" \
  --query SnapshotId --output text)
echo "Snapshot: $snapshot"

ssm_run "set -euo pipefail
cd /srv/openbot
mv compose.yaml.next compose.yaml
mv seccomp.json.next seccomp.json
echo OPENBOT_IMAGE=$image >.env
echo $tag >current-tag
docker compose up -d
for _ in \$(seq 1 120); do
  if docker exec openbot test -S /run/openbot/control.sock 2>/dev/null; then
    status=\$(docker exec openbot openbot status)
    grep -Fxq 'Account: loading' <<<\"\$status\" || break
  fi
  sleep 1
done
docker exec openbot openbot status"
