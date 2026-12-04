#!/bin/sh
# Stop the CMS containers from opening connections to private and LAN
# addresses (A.8.20, A.8.22). The app's own fetch guard already refuses them
# for the CMS's outbound calls. This adds the same limit at the host, for
# anything else running in a container.
#
# Install it once per host (as root), with the systemd unit beside it, so the
# rules come back after every Docker start:
#
#   sudo install -m 755 ~/worker-cms/docker/egress-rules.sh /usr/local/sbin/cms-docker-egress.sh
#   sudo install -m 644 ~/worker-cms/docker/cms-docker-egress.service /etc/systemd/system/
#   sudo systemctl daemon-reload && sudo systemctl enable --now cms-docker-egress.service
#
# It owns Docker's DOCKER-USER chain: the chain is flushed and rebuilt on each
# run, so do not add other rules to it by hand.
#
# Optional settings in /etc/default/cms-docker-egress:
#   CMS_EGRESS_ALLOW   space-separated addresses or ranges containers may still
#                      reach, for example a LAN NAS or a self-hosted plugin:
#                      CMS_EGRESS_ALLOW="192.168.1.20/32"
#   CMS_EGRESS_BLOCK   replaces the default blocked ranges below.
#
# Replies on connections that are already open (requests arriving through
# the tunnel or nginx) are always allowed. DNS is unaffected, because Docker
# resolves names on the host. IPv6 is not covered: enable it in Docker only
# after adding the same rules with ip6tables.
# See docs/install/raspberry-pi.md "Container egress".
set -eu

block=${CMS_EGRESS_BLOCK:-"10.0.0.0/8 172.16.0.0/12 192.168.0.0/16 169.254.0.0/16 100.64.0.0/10"}
allow=${CMS_EGRESS_ALLOW:-}

iptables -N DOCKER-USER 2>/dev/null || true
iptables -F DOCKER-USER
iptables -A DOCKER-USER -m conntrack --ctstate ESTABLISHED,RELATED -j RETURN
for bridge in docker0 br-+; do
  for net in $allow; do
    iptables -A DOCKER-USER -i "$bridge" -d "$net" -j RETURN
  done
  for net in $block; do
    iptables -A DOCKER-USER -i "$bridge" -d "$net" -j DROP
  done
done
iptables -A DOCKER-USER -j RETURN
echo "cms-docker-egress: blocked [$block] from Docker networks; allowed [${allow:-none}]"
