#!/usr/bin/env bash
# Ship this checkout to the VPS and (re)start Ombriq there. Run from the repo root:
#   SITE_HOST=example.com deploy/deploy.sh             # first time: also sends the settings
#   deploy/deploy.sh                                                      # later: code only, settings stay
#   deploy/deploy.sh --env                                                # resend backend/.env (e.g. a new key)
# The settings come from backend/.env with PUBLIC_URL set to https://$SITE_HOST. They live on the server in
# /opt/blockroom/src/deploy/.env (mode 600) and never in the image.
set -euo pipefail
HOST="${DEPLOY_HOST:?set DEPLOY_HOST, e.g. root@your-server}"
KEY="${DEPLOY_KEY:-$HOME/.ssh/id_ed25519}"
DIR=/opt/blockroom/src
SSH=(ssh -i "$KEY" -o BatchMode=yes -o ConnectTimeout=20 "$HOST")
cd "$(dirname "$0")/.."

echo "· sending the code"
tar czf - --exclude=node_modules --exclude=dist --exclude=web/public/circuits --exclude=data --exclude=.env --exclude='*.db*' \
  Dockerfile .dockerignore deploy backend web packages/ombriq-mcp packages/plugin-ombriq \
  | "${SSH[@]}" "mkdir -p $DIR && cd $DIR && rm -rf backend web packages && tar xzf -"

if [[ "${1:-}" == "--env" ]] || ! "${SSH[@]}" "test -f $DIR/deploy/.env"; then
  : "${SITE_HOST:?set SITE_HOST, e.g. SITE_HOST=ombriq.com}"
  echo "· sending the settings for https://$SITE_HOST"
  # the contract deployer's key never goes to the server: it only paid for the deploy
  grep -vE '^(PUBLIC_URL|DB_PATH|PORT|SITE_HOST|TEST_HOST|DEPLOYER_PRIVATE_KEY)=' backend/.env \
    | { cat; printf 'PUBLIC_URL=https://%s\nSITE_HOST=%s\nTEST_HOST=%s\n' "$SITE_HOST" "$SITE_HOST" "${TEST_HOST:-}"; } \
    | "${SSH[@]}" "umask 077 && cat > $DIR/deploy/.env"
fi

echo "· building and starting"
"${SSH[@]}" "cd $DIR/deploy && docker compose up -d --build --remove-orphans && docker image prune -f >/dev/null"
echo "· waiting for /api/health"
for i in $(seq 1 40); do
  if "${SSH[@]}" "docker inspect -f '{{.State.Health.Status}}' blockroom" 2>/dev/null | grep -q healthy; then
    "${SSH[@]}" "docker exec blockroom node -e \"fetch('http://127.0.0.1:8787/api/health').then(r=>r.text()).then(t=>console.log(t.slice(0,400)))\""
    exit 0
  fi
  sleep 5
done
echo "not healthy yet; logs:"; "${SSH[@]}" "docker logs --tail 60 blockroom"; exit 1
