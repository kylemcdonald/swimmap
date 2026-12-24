#!/bin/sh
# Install or update swimmap on the Debian server that runs swimdump: deploy/deploy.sh user@host
# The server needs /etc/swimmap/map.env (see README), and swimdump's firewall.
set -eu
host=$1; cd "$(dirname "$0")/.."
[ -f data/ref/ref.json ] || { echo 'data/ref/ref.json is missing: npm run build-ref -- CYCLE' >&2; exit 1; }
npm test >/dev/null 2>&1 || { echo 'the tests fail: npm test' >&2; exit 1; }
npm ci --omit=dev --silent
rsync -a --delete --exclude .git --exclude '*.env' --exclude data ./ "$host:swimmap-new/"
rsync -a data/ref/ref.json "$host:swimmap-ref.json"
ssh "$host" "set -eu
grep -q /etc/nftables.d/ /etc/nftables.conf || { echo 'install the current swimdump first: its firewall must include /etc/nftables.d' >&2; exit 1; }
id swimmap >/dev/null 2>&1 || sudo useradd --system --home-dir /var/lib/swimmap --shell /usr/sbin/nologin swimmap
sudo rsync -a --delete --exclude data --chown=root:root swimmap-new/ /opt/swimmap/
sudo install -D -m644 swimmap-ref.json /opt/swimmap/data/ref/ref.json
sudo install -m644 /opt/swimmap/deploy/*.service /opt/swimmap/deploy/*.timer /etc/systemd/system/
# Cloudflare's connection to this server is encrypted with a certificate of its own.
sudo test -f /etc/swimmap/key.pem || sudo openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes -days 3650 -subj /CN=swimmap -keyout /etc/swimmap/key.pem -out /etc/swimmap/cert.pem 2>/dev/null
sudo install -D -m644 /opt/swimmap/deploy/swimmap.nft /etc/nftables.d/swimmap.nft
sudo nft -c -f /etc/nftables.conf && sudo nft -f /etc/nftables.conf
sudo systemctl daemon-reload
sudo test -f /var/lib/swimmap/ladd.json || sudo systemctl start swimmap-ladd
sudo systemctl enable -q --now swimmap-ladd.timer
sudo systemctl enable -q swimmap; sudo systemctl restart swimmap"
