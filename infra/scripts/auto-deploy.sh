#!/usr/bin/env bash
# Pulls master and redeploys the prod compose stack if anything changed.
# Secrets are injected in-memory by `make prod-deploy` (sops exec-env) — the
# plaintext .env.production is NEVER written to disk. Designed to be run by cron
# every couple of minutes.
# Idempotent: exits early when local == remote.
#
# Install on a new host (one-time):
#   1. Install docker, git, make. Add user to the docker group.
#   2. Install sops + age binaries to ~/.local/bin.
#   3. Drop the host's age private key at ~/.config/sops/age/keys.txt (mode 600)
#      and add its public key to .sops.yaml on a dev box, then re-encrypt
#      secrets.production.env with all recipients.
#   4. Configure an SSH deploy key for github (read-only is fine) and rewrite
#      origin to use it: `git remote set-url origin <ssh-alias>:<owner>/<repo>.git`
#   5. Symlink this script into PATH:
#        ln -s ~/clinic-backend/infra/scripts/auto-deploy.sh \
#              ~/.local/bin/clinic-auto-deploy.sh
#   6. Add to user crontab:
#        */2 * * * * /home/deploy/.local/bin/clinic-auto-deploy.sh
#
# Logs land in $REPO/logs/auto-deploy.log. The lock at $LOCK prevents overlap
# when a build runs longer than the cron interval.
set -euo pipefail

# Resolve the repo root from this script's real path (follows the ~/.local/bin
# symlink) so the deploy works under any user's home — no hardcoded /home/<user>,
# which the history rewrite would otherwise mangle.
SCRIPT=$(readlink -f "${BASH_SOURCE[0]}")
REPO=$(cd -- "$(dirname -- "$SCRIPT")/../.." && pwd)
BRANCH=master
LOG=$REPO/logs/auto-deploy.log
LOCK=/tmp/clinic-auto-deploy.lock

# cron has a minimal PATH; pull in user-local binaries (sops, age) and standard tooling.
export PATH="$HOME/.local/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"
export SOPS_AGE_KEY_FILE="$HOME/.config/sops/age/keys.txt"

mkdir -p "$REPO/logs"
exec >> "$LOG" 2>&1

echo
echo "===== $(date -Is) ====="

exec 9>"$LOCK"
flock -n 9 || { echo "another deploy in flight, skipping"; exit 0; }

cd "$REPO"

git fetch --quiet origin "$BRANCH"
LOCAL=$(git rev-parse "$BRANCH")
REMOTE=$(git rev-parse "origin/$BRANCH")

if [ "$LOCAL" = "$REMOTE" ]; then
  echo "no change ($LOCAL)"
  exit 0
fi

echo "deploying $LOCAL -> $REMOTE"

# yarn.lock is rewritten by docker build on arm64 with platform-specific entries.
# Discard local edits so --ff-only pull is unblocked; the next build regenerates it.
if ! git diff --quiet -- backend/yarn.lock; then
  echo "discarding local backend/yarn.lock (rebuilt during docker build)"
  git checkout -- backend/yarn.lock
fi

# logs/app.log was tracked at one point and is now untracked, but historical
# checkouts may have it written to disk and the running container clears it.
# Ignore any local diff against it so the pull can proceed.
if git ls-files --error-unmatch logs/app.log >/dev/null 2>&1 && ! git diff --quiet -- logs/app.log; then
  echo "discarding local logs/app.log diff (runtime log file, no longer tracked upstream)"
  git checkout -- logs/app.log 2>/dev/null || true
fi

# Anything else dirty is unexpected — bail rather than auto-discard user data.
if ! git diff --quiet || [ -n "$(git ls-files --others --exclude-standard)" ]; then
  echo "unexpected dirty state, refusing to deploy:"
  git status -s
  exit 1
fi

git pull --ff-only origin "$BRANCH"

# Security: secrets are injected in-memory by `make prod-deploy` (sops exec-env).
# Remove any stale plaintext .env.production left by the old decrypt-to-file flow
# so it can never be picked up (config.ts loads it on host-side commands).
rm -f "$REPO/.env.production"

echo "rebuilding + restarting backend containers (secrets via sops exec-env)"
make prod-deploy

echo "deploy ok @ $(git rev-parse --short HEAD)"
