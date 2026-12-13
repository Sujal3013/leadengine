#!/bin/bash
# Encrypts / decrypts the state a GitHub Actions run hands to the next one (.github/workflows/leads.yml).
#
# A runner starts empty every time, but a run needs what the last one left in output/: the workbook
# (posts already bought and judged, the search plan), output/jobs-leads.json (jobs already judged),
# output/sheet-sent.json (rows the Sheet already has) and the catch-up marks (.window-*). The workflow
# keeps them in the Actions cache. The repo is public, and caches and artifacts of a public repo can
# be reached by more than its owner, so they are stored only encrypted with the STATE_KEY secret
# (AES-256, key stretched with PBKDF2). Lose STATE_KEY and the next run starts from an empty output/.
#
#   bash scripts/ops/gh-state.sh pack <file.enc> [tar options] <paths...>
#   bash scripts/ops/gh-state.sh unpack <file.enc> [dir]
#
# On the Mac, to read a run's log and workbooks (the "run-output-..." artifact of a run, unzipped):
#   bash scripts/ops/gh-state.sh unpack run-output.enc ~/Downloads/leadengine-run
# STATE_KEY comes from the environment; on a terminal it is asked for (not shown, not stored).
set -euo pipefail

if [ -z "${STATE_KEY:-}" ]; then
  if [ -t 0 ]; then read -rs -p "STATE_KEY: " STATE_KEY; echo; export STATE_KEY
  else echo "STATE_KEY is not set (GitHub: Settings -> Secrets and variables -> Actions)"; exit 1; fi
fi
[ -n "$STATE_KEY" ] || { echo "STATE_KEY is empty"; exit 1; }

# The same settings both ways; macOS's LibreSSL and the runner's OpenSSL read each other's files
# (checked 13 Dec 2026). -pass env: keeps the key off the command line.
crypt() { openssl enc -aes-256-cbc -pbkdf2 -iter 200000 -md sha256 -pass env:STATE_KEY "$@"; }

case "${1:-}" in
  pack)
    [ $# -ge 3 ] || { echo "usage: pack <file.enc> [tar options] <paths...>"; exit 1; }
    out="$2"; shift 2
    mkdir -p "$(dirname "$out")"
    tar czf - "$@" | crypt -salt -out "$out.tmp"
    mv "$out.tmp" "$out"   # a half-written file never takes the real name
    echo "packed $(du -h "$out" | cut -f1) into $out"
    ;;
  unpack)
    [ $# -ge 2 ] || { echo "usage: unpack <file.enc> [dir]"; exit 1; }
    dir="${3:-.}"
    mkdir -p "$dir"
    # A wrong key fails here (bad decrypt), before anything is written over.
    crypt -d -in "$2" -out "$2.tar.gz"
    tar xzf "$2.tar.gz" -C "$dir"
    rm -f "$2.tar.gz"
    echo "unpacked $2 into $dir"
    ;;
  *) echo "usage: gh-state.sh pack <file.enc> [tar options] <paths...> | unpack <file.enc> [dir]"; exit 1 ;;
esac
