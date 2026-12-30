#!/usr/bin/env bash
# Prints `wa_before=N`, the WhatsApp sessions connected right now, for
# check-health.sh. Fails if the app never gives a usable answer. Usage:
#   HEALTH_URL=… deploy/count-sessions.sh
# SKIP=true prints 0 instead, for deploying a fix while the app is down.
set -euo pipefail

: "${HEALTH_URL:?}"
if [ "${SKIP:-}" = "true" ]; then
  echo "WhatsApp check skipped on request" >&2
  echo "wa_before=0"
  exit 0
fi

most=""
for i in 1 2 3 4 5; do
  body="$(curl -fsS --max-time 10 "$HEALTH_URL" 2>/dev/null || true)"
  n="$(jq -er '.wa.connected | select(type == "number")' <<<"$body" 2>/dev/null || true)"
  if [[ "$n" =~ ^[0-9]+$ ]] && { [ -z "$most" ] || [ "$n" -gt "$most" ]; }; then most="$n"; fi
  if [ "$i" -lt 5 ]; then sleep "${INTERVAL:-3}"; fi
done

if [ -z "$most" ]; then
  echo "::error::could not read the connected WhatsApp sessions from $HEALTH_URL. Nothing was deployed. If the app is down, run this workflow by hand with skip_whatsapp_check." >&2
  exit 1
fi
echo "WhatsApp sessions connected before the restart: $most" >&2
echo "wa_before=$most"
