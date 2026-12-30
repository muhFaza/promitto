#!/usr/bin/env bash
# Passes once the app is healthy AND has as many WhatsApp sessions connected as
# before the deploy, for STREAK checks in a row. Usage:
#   HEALTH_URL=… WA_BEFORE=1 deploy/check-health.sh
#
# `status` alone is only a database ping, so a build that serves pages but can't
# log in to WhatsApp, or that crashes a moment after booting, would pass on it.
set -euo pipefail

: "${HEALTH_URL:?}"
WA_BEFORE="${WA_BEFORE:-0}"
ATTEMPTS="${ATTEMPTS:-48}"
STREAK="${STREAK:-6}"
INTERVAL="${INTERVAL:-5}"

good=0
for i in $(seq 1 "$ATTEMPTS"); do
  body="$(curl -fsS --max-time 10 "$HEALTH_URL" 2>/dev/null || true)"
  if jq -e --argjson n "$WA_BEFORE" \
    '.status == "ok" and ((.wa.connected // 0) >= $n)' <<<"$body" >/dev/null 2>&1; then
    good=$((good + 1))
    echo "check ${i}: good (${good}/${STREAK})"
    if [ "$good" -ge "$STREAK" ]; then
      echo "healthy, WhatsApp sessions connected: at least ${WA_BEFORE}"
      exit 0
    fi
  else
    good=0
    echo "check ${i}: not ready, want ${WA_BEFORE} connected: ${body:-no answer}"
  fi
  sleep "$INTERVAL"
done
echo "::error::not healthy with ${WA_BEFORE} WhatsApp session(s) connected"
exit 1
