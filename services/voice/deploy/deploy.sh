#!/usr/bin/env bash
# Deploys the voice network to one PoP server: copies services/voice, loads the firewall, builds and starts the
# containers, then checks the edge answers. Run from the repository root:
#
#   services/voice/deploy/deploy.sh <ssh-host> [<ssh-host> ...]
#
# Each server must already have Docker and its own services/voice/.env (from deploy/pops/<pop>.env.example). The .env
# holds the PoP's secrets, so it is created on the server and never copied from a laptop or the repository.
set -euo pipefail

[ $# -ge 1 ] || { echo "usage: $0 <ssh-host> [...]" >&2; exit 2; }
here="$(cd "$(dirname "$0")/.." && pwd)"
dest=/opt/proveandlaunch/voice

# The firewall ships with a documentation address for SSH; loading it unchanged would lock everyone out.
if grep -q "192.0.2.10" "$here/deploy/firewall.nft"; then
  echo "Edit the admin addresses in deploy/firewall.nft (set admin) before deploying." >&2
  exit 1
fi

for host in "$@"; do
  echo "== $host"
  ssh "$host" "test -f $dest/.env" || { echo "$host: create $dest/.env first (see deploy/pops/)" >&2; exit 1; }
  # Code only: --exclude keeps the server's .env and anything local to it.
  rsync -az --delete --exclude .env --exclude rig/ --exclude '__pycache__' "$here/" "$host:$dest/"
  ssh "$host" "sudo nft -f $dest/deploy/firewall.nft"
  ssh "$host" "cd $dest && sudo docker compose up -d --build --remove-orphans"
  # The edge answers OPTIONS once it has its tables; give the agent a minute on a first start.
  for _ in $(seq 1 30); do
    if ssh "$host" "cd $dest && sudo docker compose exec -T agent test -f /etc/kamailio/live/status.json && sudo docker compose ps --status running edge | grep -q edge"; then
      echo "$host: edge running"; continue 2
    fi
    sleep 5
  done
  echo "$host: edge did not come up; see: docker compose logs edge agent" >&2
  exit 1
done
