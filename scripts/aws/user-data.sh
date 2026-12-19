#!/bin/bash
set -euxo pipefail

export DEBIAN_FRONTEND=noninteractive
region=eu-central-1

apt-get update
apt-get install --yes --no-install-recommends ca-certificates curl gnupg xfsprogs jq amazon-ecr-credential-helper
install -m 0755 -d /etc/apt/keyrings
curl -fsSL https://download.docker.com/linux/ubuntu/gpg -o /etc/apt/keyrings/docker.asc
chmod a+r /etc/apt/keyrings/docker.asc
echo "deb [arch=amd64 signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/ubuntu $(. /etc/os-release && echo "$VERSION_CODENAME") stable" \
  >/etc/apt/sources.list.d/docker.list
apt-get update
apt-get install --yes docker-ce docker-ce-cli containerd.io docker-compose-plugin

root_disk=/dev/$(lsblk -no PKNAME "$(findmnt -no SOURCE /)")
data_disk=
for _ in $(seq 1 60); do
  data_disk=$(lsblk -dnpo NAME,TYPE | awk -v root="$root_disk" '$2 == "disk" && $1 != root && $1 ~ /nvme/ {print $1; exit}')
  [ -n "$data_disk" ] && break
  sleep 2
done
test -n "$data_disk"
blkid "$data_disk" || mkfs.xfs "$data_disk"
install -d -o root -g root -m 0755 /srv/openbot-data
uuid=$(blkid -s UUID -o value "$data_disk")
grep -q "$uuid" /etc/fstab || echo "UUID=$uuid /srv/openbot-data xfs defaults,nofail 0 2" >>/etc/fstab
mount /srv/openbot-data || mountpoint -q /srv/openbot-data
chown 1000:1000 /srv/openbot-data

account=$(curl -fsS -X PUT http://169.254.169.254/latest/api/token -H 'X-aws-ec2-metadata-token-ttl-seconds: 60' \
  | xargs -I{} curl -fsS -H 'X-aws-ec2-metadata-token: {}' http://169.254.169.254/latest/dynamic/instance-identity/document | jq -r .accountId)
install -d -m 0700 /root/.docker
echo "{\"credHelpers\":{\"$account.dkr.ecr.$region.amazonaws.com\":\"ecr-login\"}}" >/root/.docker/config.json
install -d -m 0755 /srv/openbot

curl -fsSL -o /tmp/amazon-cloudwatch-agent.deb https://amazoncloudwatch-agent.s3.amazonaws.com/ubuntu/amd64/latest/amazon-cloudwatch-agent.deb
dpkg -i /tmp/amazon-cloudwatch-agent.deb
cat >/opt/aws/amazon-cloudwatch-agent/etc/amazon-cloudwatch-agent.json <<'EOF'
{
  "agent": { "metrics_collection_interval": 300 },
  "metrics": {
    "append_dimensions": { "InstanceId": "${aws:InstanceId}" },
    "metrics_collected": {
      "disk": { "resources": ["/srv/openbot-data", "/"], "measurement": ["used_percent"], "drop_device": true },
      "mem": { "measurement": ["used_percent"] }
    }
  }
}
EOF
/opt/aws/amazon-cloudwatch-agent/bin/amazon-cloudwatch-agent-ctl -a fetch-config -m ec2 -s \
  -c file:/opt/aws/amazon-cloudwatch-agent/etc/amazon-cloudwatch-agent.json

install -d /etc/systemd/system/docker.service.d
printf '[Unit]\nRequiresMountsFor=/srv/openbot-data\n' >/etc/systemd/system/docker.service.d/openbot-data.conf
systemctl daemon-reload
systemctl enable --now docker
touch /var/lib/openbot-user-data-done
