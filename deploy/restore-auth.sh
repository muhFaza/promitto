#!/bin/sh
# Makes the WhatsApp auth folders readable for an image older than Baileys 7.3.
# Run it with the container STOPPED, before starting that image. Usage:
#   sh restore-auth.sh ~/promitto/backend/data/sessions
#
# 7.3 saves a file by renaming the old one to .bak and a .tmp into place. If it
# was killed between the two, only the .bak is left. Older versions don't look at
# it, and without creds.json they start a new, unpaired identity.
set -eu
cd "$1"
n=0
for dir in */; do
  case "$dir" in *.revoked-*) continue ;; esac
  [ -d "$dir" ] || continue
  for bak in "$dir"*.json.bak; do
    [ -e "$bak" ] || continue
    file="${bak%.bak}"
    if [ ! -s "$file" ]; then
      cp -p "$bak" "$file"
      n=$((n + 1))
    fi
    # Kept for creds.json only. The older version deletes keys without their .bak,
    # and the next upgrade would bring those back from it.
    [ "$file" = "${dir}creds.json" ] || rm -f "$bak"
  done
  rm -f "$dir"*.json.tmp
done
# A count, not the names: they hold account ids and phone numbers, and deploy.yml prints this in public.
[ "$n" -eq 0 ] || echo "restored $n file(s) from their .bak"
