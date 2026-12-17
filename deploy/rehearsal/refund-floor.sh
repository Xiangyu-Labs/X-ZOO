#!/usr/bin/env bash
# Offline contract check. No real images, network, credentials or host settings.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
# shellcheck source=../lib/common.sh
source "$here/../lib/common.sh"
pair=''
setting() { printf '%s' "$pair"; }
w_id="sha256:$(printf '%064d' 1)"
q_id="sha256:$(printf '%064d' 2)"
docker() {
  local image="${!#}"
  [[ "$1 $2 $3" == 'image inspect --format' ]] || return 1
  case "$4" in
    '{{.Id}}') if [ "$image" = old-web ]; then echo "$w_id"; else echo "$q_id"; fi ;;
    *) if [[ "$image" == new-* ]]; then echo hidden_by_user_at; fi ;;
  esac
}
require_refund_visibility new-web new-worker
if (require_refund_visibility old-web old-worker) 2>/dev/null; then exit 1; fi
pair="$w_id+$q_id"
require_refund_visibility old-web old-worker
pair="$q_id+$w_id"
if (require_refund_visibility old-web old-worker) 2>/dev/null; then exit 1; fi
echo 'refund visibility: verified pair only'
