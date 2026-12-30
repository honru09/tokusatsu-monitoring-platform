#!/usr/bin/env bash
# Repository-managed Auto-CD script for GCP VM (mirrors ~/auto-cd.sh).
# Adds a non-blocking flock single-instance lock so overlapping 5-minute cron
# runs never trigger concurrent docker compose builds.
set -uo pipefail

REPO_DIR="${AUTO_CD_REPO_DIR:-$HOME/tokusatsu-monitoring-platform}"
LOG_FILE="${AUTO_CD_LOG_FILE:-$HOME/auto-cd.log}"
LOCK_FILE="${AUTO_CD_LOCK_FILE:-$HOME/auto-cd.lock}"
MARKER_FILE="${AUTO_CD_MARKER_FILE:-$HOME/auto-cd-deployed}"
ENV_FILE="${AUTO_CD_ENV_FILE:-.env}"
COMPOSE_FILE="${AUTO_CD_COMPOSE_FILE:-infrastructure/docker-compose.yml}"
SERVICES_RAW="${AUTO_CD_SERVICES:-api web worker}"

log() {
  echo "[$(date -Is)] $*" >> "$LOG_FILE"
}

run_docker() {
  if [ -n "${AUTO_CD_DOCKER_CMD:-}" ]; then
    "$AUTO_CD_DOCKER_CMD" "$@"
  else
    sudo docker "$@"
  fi
}

# Single-instance non-blocking lock: exit cleanly if another deploy is running.
exec 9>"$LOCK_FILE"
if ! flock -n 9; then
  log "Skip: another auto-cd instance holds $LOCK_FILE"
  exit 0
fi

if ! cd "$REPO_DIR"; then
  log "Deploy FAILED: repository directory not found ($REPO_DIR)"
  exit 1
fi

if ! git fetch origin main >/dev/null 2>&1; then
  log "Fetch FAILED for origin/main, will retry next cycle"
  exit 0
fi

REMOTE="$(git rev-parse origin/main 2>/dev/null || true)"
if [ -z "$REMOTE" ]; then
  log "Deploy FAILED: could not resolve origin/main"
  exit 1
fi

DEPLOYED="$(cat "$MARKER_FILE" 2>/dev/null || echo none)"
if [ "$DEPLOYED" = "$REMOTE" ]; then
  exit 0
fi

log "Updating deployed=$DEPLOYED to $REMOTE"
if ! git reset --hard origin/main >> "$LOG_FILE" 2>&1; then
  log "Deploy FAILED during git reset for $REMOTE, will retry next cycle"
  exit 1
fi

cp "$ENV_FILE" infrastructure/.env 2>/dev/null || true

# Reclaim BuildKit cache before building new images to protect VM disk space.
run_docker builder prune -f >> "$LOG_FILE" 2>&1 || true

# shellcheck disable=SC2206
read -r -a SERVICES <<< "$SERVICES_RAW"

if run_docker compose --env-file "$ENV_FILE" -f "$COMPOSE_FILE" up -d --build "${SERVICES[@]}" >> "$LOG_FILE" 2>&1; then
  printf '%s\n' "$REMOTE" > "$MARKER_FILE"
  log "Deployed $REMOTE"
else
  log "Deploy FAILED for $REMOTE, will retry next cycle"
  exit 1
fi
