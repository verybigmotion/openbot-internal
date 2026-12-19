#!/usr/bin/env bash
set -euo pipefail
export MSYS_NO_PATHCONV=1 AWS_PAGER=""

region=${AWS_REGION:-eu-central-1}
repository=verybigmotion/openbot-internal
branch=aws
alert_emails=(team@bigmotion.ai platon@appscale.team)
here=$(cd "$(dirname "$0")" && pwd)
command -v cygpath >/dev/null && here=$(cygpath -m "$here")
apply=false
[ "${1:-}" = "--apply" ] && apply=true

aws_() { aws --region "$region" "$@" | tr -d '\r'; }
tags() { echo "ResourceType=$1,Tags=[{Key=Name,Value=$2},{Key=Project,Value=openbot}]"; }
step() {
  if [ -n "$2" ] && [ "$2" != "None" ]; then
    echo "exists  $1  $2"
    return 1
  fi
  echo "create  $1"
  $apply
}
need() { [ -n "$2" ] && [ "$2" != "None" ] && return 0; echo "stop    $1 is not made yet. Run with --apply."; exit 0; }

account=$(aws_ sts get-caller-identity --query Account --output text)
echo "Account $account, region $region, apply $apply"

repo=$(aws_ ecr describe-repositories --repository-names openbot --query 'repositories[0].repositoryArn' --output text 2>/dev/null || true)
if step "ECR repository openbot" "$repo"; then
  aws_ ecr create-repository --repository-name openbot --image-tag-mutability IMMUTABLE \
    --image-scanning-configuration scanOnPush=true --tags Key=Project,Value=openbot >/dev/null
  aws_ ecr put-lifecycle-policy --repository-name openbot --lifecycle-policy-text \
    '{"rules":[{"rulePriority":1,"description":"keep 5","selection":{"tagStatus":"any","countType":"imageCountMoreThan","countNumber":5},"action":{"type":"expire"}}]}' >/dev/null
fi
repo_arn=arn:aws:ecr:$region:$account:repository/openbot

oidc_arn=arn:aws:iam::$account:oidc-provider/token.actions.githubusercontent.com
oidc=$(aws_ iam get-open-id-connect-provider --open-id-connect-provider-arn "$oidc_arn" --query Url --output text 2>/dev/null || true)
if step "GitHub OIDC provider" "$oidc"; then
  aws_ iam create-open-id-connect-provider --url https://token.actions.githubusercontent.com \
    --client-id-list sts.amazonaws.com --tags Key=Project,Value=openbot >/dev/null
fi

subject=$(gh api "repos/$repository/actions/oidc/customization/sub" --jq '.sub_claim_prefix // empty' 2>/dev/null | tr -d '\r')
subject=${subject:-repo:$repository}
push_trust="{\"Version\":\"2012-10-17\",\"Statement\":[{\"Effect\":\"Allow\",\"Principal\":{\"Federated\":\"$oidc_arn\"},\"Action\":\"sts:AssumeRoleWithWebIdentity\",\"Condition\":{\"StringEquals\":{\"token.actions.githubusercontent.com:aud\":\"sts.amazonaws.com\",\"token.actions.githubusercontent.com:sub\":\"$subject:ref:refs/heads/$branch\"}}}]}"
push_role=$(aws_ iam get-role --role-name openbot-image-push --query Role.Arn --output text 2>/dev/null || true)
if step "IAM role openbot-image-push" "$push_role"; then
  aws_ iam create-role --role-name openbot-image-push --tags Key=Project,Value=openbot \
    --assume-role-policy-document "$push_trust" >/dev/null
  aws_ iam put-role-policy --role-name openbot-image-push --policy-name ecr-push --policy-document \
    "{\"Version\":\"2012-10-17\",\"Statement\":[{\"Effect\":\"Allow\",\"Action\":\"ecr:GetAuthorizationToken\",\"Resource\":\"*\"},{\"Effect\":\"Allow\",\"Action\":[\"ecr:BatchCheckLayerAvailability\",\"ecr:BatchGetImage\",\"ecr:CompleteLayerUpload\",\"ecr:InitiateLayerUpload\",\"ecr:PutImage\",\"ecr:UploadLayerPart\"],\"Resource\":\"$repo_arn\"}]}"
  push_role=arn:aws:iam::$account:role/openbot-image-push
elif $apply; then
  echo "update  trust of openbot-image-push for $subject"
  aws_ iam update-assume-role-policy --role-name openbot-image-push --policy-document "$push_trust"
fi

vpc=$(aws_ ec2 describe-vpcs --filters Name=tag:Name,Values=openbot --query 'Vpcs[0].VpcId' --output text)
if step "VPC openbot" "$vpc"; then
  vpc=$(aws_ ec2 create-vpc --cidr-block 10.80.0.0/16 --tag-specifications "$(tags vpc openbot)" --query Vpc.VpcId --output text)
  aws_ ec2 wait vpc-available --vpc-ids "$vpc"
fi
need VPC "$vpc"

igw=$(aws_ ec2 describe-internet-gateways --filters Name=attachment.vpc-id,Values="$vpc" --query 'InternetGateways[0].InternetGatewayId' --output text)
if step "internet gateway" "$igw"; then
  igw=$(aws_ ec2 create-internet-gateway --tag-specifications "$(tags internet-gateway openbot)" --query InternetGateway.InternetGatewayId --output text)
  aws_ ec2 attach-internet-gateway --internet-gateway-id "$igw" --vpc-id "$vpc"
fi

subnet=$(aws_ ec2 describe-subnets --filters Name=vpc-id,Values="$vpc" Name=tag:Name,Values=openbot --query 'Subnets[0].SubnetId' --output text)
if step "subnet openbot" "$subnet"; then
  subnet=$(aws_ ec2 create-subnet --vpc-id "$vpc" --cidr-block 10.80.1.0/24 --availability-zone "${region}a" \
    --tag-specifications "$(tags subnet openbot)" --query Subnet.SubnetId --output text)
  aws_ ec2 modify-subnet-attribute --subnet-id "$subnet" --map-public-ip-on-launch
fi

route_table=$(aws_ ec2 describe-route-tables --filters Name=vpc-id,Values="$vpc" Name=tag:Name,Values=openbot --query 'RouteTables[0].RouteTableId' --output text)
if step "route table openbot" "$route_table"; then
  route_table=$(aws_ ec2 create-route-table --vpc-id "$vpc" --tag-specifications "$(tags route-table openbot)" --query RouteTable.RouteTableId --output text)
  aws_ ec2 create-route --route-table-id "$route_table" --destination-cidr-block 0.0.0.0/0 --gateway-id "$igw" >/dev/null
  aws_ ec2 associate-route-table --route-table-id "$route_table" --subnet-id "$subnet" >/dev/null
fi

group=$(aws_ ec2 describe-security-groups --filters Name=vpc-id,Values="$vpc" Name=group-name,Values=openbot --query 'SecurityGroups[0].GroupId' --output text)
if step "security group openbot" "$group"; then
  group=$(aws_ ec2 create-security-group --vpc-id "$vpc" --group-name openbot --description "OpenBot server, outbound only" \
    --tag-specifications "$(tags security-group openbot)" --query GroupId --output text)
fi

profile=$(aws_ iam get-instance-profile --instance-profile-name openbot-instance --query InstanceProfile.Arn --output text 2>/dev/null || true)
if step "instance role and profile openbot-instance" "$profile"; then
  aws_ iam create-role --role-name openbot-instance --tags Key=Project,Value=openbot \
    --assume-role-policy-document '{"Version":"2012-10-17","Statement":[{"Effect":"Allow","Principal":{"Service":"ec2.amazonaws.com"},"Action":"sts:AssumeRole"}]}' >/dev/null
  aws_ iam attach-role-policy --role-name openbot-instance --policy-arn arn:aws:iam::aws:policy/AmazonSSMManagedInstanceCore
  aws_ iam attach-role-policy --role-name openbot-instance --policy-arn arn:aws:iam::aws:policy/CloudWatchAgentServerPolicy
  aws_ iam put-role-policy --role-name openbot-instance --policy-name ecr-pull --policy-document \
    "{\"Version\":\"2012-10-17\",\"Statement\":[{\"Effect\":\"Allow\",\"Action\":\"ecr:GetAuthorizationToken\",\"Resource\":\"*\"},{\"Effect\":\"Allow\",\"Action\":[\"ecr:BatchCheckLayerAvailability\",\"ecr:BatchGetImage\",\"ecr:GetDownloadUrlForLayer\"],\"Resource\":\"$repo_arn\"}]}"
  aws_ iam create-instance-profile --instance-profile-name openbot-instance --tags Key=Project,Value=openbot >/dev/null
  aws_ iam add-role-to-instance-profile --instance-profile-name openbot-instance --role-name openbot-instance
  sleep 15
fi

instance=$(aws_ ec2 describe-instances --filters Name=tag:Name,Values=openbot Name=instance-state-name,Values=pending,running,stopping,stopped \
  --query 'Reservations[0].Instances[0].InstanceId' --output text)
if step "instance openbot (t3a.large)" "$instance"; then
  ami=$(aws_ ssm get-parameter --name /aws/service/canonical/ubuntu/server/24.04/stable/current/amd64/hvm/ebs-gp3/ami-id --query Parameter.Value --output text)
  instance=$(aws_ ec2 run-instances --image-id "$ami" --instance-type t3a.large --subnet-id "$subnet" --security-group-ids "$group" \
    --iam-instance-profile Name=openbot-instance --credit-specification CpuCredits=standard \
    --metadata-options HttpTokens=required,HttpPutResponseHopLimit=1,HttpEndpoint=enabled \
    --block-device-mappings '[{"DeviceName":"/dev/sda1","Ebs":{"VolumeSize":30,"VolumeType":"gp3","DeleteOnTermination":true,"Encrypted":true}},{"DeviceName":"/dev/sdf","Ebs":{"VolumeSize":50,"VolumeType":"gp3","DeleteOnTermination":false,"Encrypted":true}}]' \
    --user-data "file://$here/user-data.sh" \
    --tag-specifications "$(tags instance openbot)" "ResourceType=volume,Tags=[{Key=Name,Value=openbot},{Key=Project,Value=openbot}]" \
    --query 'Instances[0].InstanceId' --output text)
  aws_ ec2 wait instance-running --instance-ids "$instance"
fi

need instance "$instance"

data_volume=$(aws_ ec2 describe-volumes --filters Name=attachment.instance-id,Values="$instance" Name=attachment.device,Values=/dev/sdf --query 'Volumes[0].VolumeId' --output text)
aws_ ec2 create-tags --resources "$data_volume" --tags Key=Name,Value=openbot-data Key=Backup,Value=openbot-daily

dlm=$(aws_ dlm get-lifecycle-policies --target-tags Backup=openbot-daily --query 'Policies[0].PolicyId' --output text 2>/dev/null || true)
if step "daily snapshot policy" "$dlm"; then
  aws_ dlm create-default-role --resource-type snapshot >/dev/null 2>&1 || true
  aws_ dlm create-lifecycle-policy --description "openbot data daily" --state ENABLED \
    --execution-role-arn "arn:aws:iam::$account:role/AWSDataLifecycleManagerDefaultRole" \
    --tags Project=openbot \
    --policy-details '{"PolicyType":"EBS_SNAPSHOT_MANAGEMENT","ResourceTypes":["VOLUME"],"TargetTags":[{"Key":"Backup","Value":"openbot-daily"}],"Schedules":[{"Name":"daily","CreateRule":{"Interval":24,"IntervalUnit":"HOURS","Times":["02:00"]},"RetainRule":{"Count":7},"CopyTags":true}]}' >/dev/null
  dlm=$(aws_ dlm get-lifecycle-policies --target-tags Backup=openbot-daily --query 'Policies[0].PolicyId' --output text)
fi

topic=$(aws_ sns create-topic --name openbot-alerts --tags Key=Project,Value=openbot --query TopicArn --output text)
for email in "${alert_emails[@]}"; do
  subscribed=$(aws_ sns list-subscriptions-by-topic --topic-arn "$topic" --query "Subscriptions[?Endpoint=='$email'] | [0].SubscriptionArn" --output text)
  if step "alert email $email" "$subscribed"; then
    aws_ sns subscribe --topic-arn "$topic" --protocol email --notification-endpoint "$email" >/dev/null
  fi
done

alarm() {
  local name=$1; shift
  echo "update  alarm $name"
  aws_ cloudwatch put-metric-alarm --alarm-name "$name" --alarm-actions "$topic" --ok-actions "$topic" \
    --evaluation-periods 2 --treat-missing-data notBreaching "$@"
}
alarm openbot-status-check --namespace AWS/EC2 --metric-name StatusCheckFailed --statistic Maximum --period 300 \
  --threshold 1 --comparison-operator GreaterThanOrEqualToThreshold --dimensions Name=InstanceId,Value="$instance"
alarm openbot-data-disk --namespace CWAgent --metric-name disk_used_percent --statistic Maximum --period 300 \
  --threshold 85 --comparison-operator GreaterThanOrEqualToThreshold \
  --dimensions Name=InstanceId,Value="$instance" Name=path,Value=/srv/openbot-data Name=fstype,Value=xfs
alarm openbot-snapshot-failed --namespace AWS/EBS --metric-name SnapshotsCreateFailed --statistic Sum --period 3600 \
  --threshold 1 --comparison-operator GreaterThanOrEqualToThreshold --dimensions Name=DLMPolicyId,Value="$dlm"

echo
echo "Instance:       $instance"
echo "Data volume:    $data_volume"
echo "Image role:     $push_role"
echo "Image registry: $account.dkr.ecr.$region.amazonaws.com/openbot"
