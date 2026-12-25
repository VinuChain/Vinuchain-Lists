#!/usr/bin/env bash
# Builds the release archive: bash scripts/release/bundle-registry.sh <out.tar.gz>
#
# The file list is scripts/release/archive-files.js. The archive is reproducible: with the same
# tar and gzip, the same commit gives the same bytes, whatever the checkout's file times, modes
# and owners. Every entry's time is SOURCE_DATE_EPOCH (default: the commit time of HEAD), its
# mode is 0644, owner and group are 0, the list is sorted, and gzip -n leaves out the file name
# and time. Any failed step, including tar inside the pipe, fails the script.
set -euo pipefail

if [ "$#" -ne 1 ]; then
  echo "usage: $0 <out.tar.gz>" >&2
  exit 2
fi
OUT="$1"
ROOT="$(git rev-parse --show-toplevel)"
SOURCE_DATE_EPOCH="${SOURCE_DATE_EPOCH:-$(git -C "${ROOT}" log -1 --format=%ct HEAD)}"

LIST="$(mktemp)"
trap 'rm -f "${LIST}"' EXIT
node "${ROOT}/scripts/release/archive-files.js" > "${LIST}"

# --force-local: a Windows path such as C:/... is a file name, not host:path.
( cd "${ROOT}" && tar --force-local \
    --mtime="@${SOURCE_DATE_EPOCH}" \
    --mode=u=rw,go=r \
    --owner=0 --group=0 --numeric-owner \
    --no-recursion --null -T "${LIST}" \
    -cf - ) | gzip -n > "${OUT}"
