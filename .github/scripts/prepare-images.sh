#!/usr/bin/env bash
# Only disposable CI services. No login, push, release tag or production host.
set -euo pipefail

# Retry interrupted downloads, not an unknown manifest, denial, test or drill.
pull() {
  local image=$1 output status delay
  for delay in 0 3 9; do
    if ((delay)); then
      echo "::warning::Transient pull failure for $image; retrying in ${delay}s"
      sleep "$delay"
    fi
    if output="$(timeout -k 10s 120s docker pull "$image" 2>&1)"; then
      echo "Ready: $image"
      return 0
    else
      status=$?
    fi
    printf '%s\n' "$output" >&2
    if ((status != 124)) && ! grep -Eiq 'timeout|timed out|temporary failure|unexpected EOF|connection reset|context deadline exceeded|502 Bad Gateway|503 Service Unavailable|504 Gateway Timeout' <<< "$output"; then
      return "$status"
    fi
  done
  return "$status"
}

pids=()
case "${1:-}" in
  test)
    images=(postgres:17-alpine redis:7-alpine)
    ;;
  rehearsal)
    # Read the two pinned image references as data, never source the env file.
    postgres="$(sed -n 's/^NEXT_POSTGRES_IMAGE=//p' deploy/deployment.env.example)"
    redis="$(sed -n 's/^NEXT_REDIS_IMAGE=//p' deploy/deployment.env.example)"
    for ref in "$postgres" "$redis"; do
      [[ $ref =~ ^[[:alnum:]][^[:space:]]*@sha256:[a-f0-9]{64}$ ]] || {
        echo 'Missing or invalid pinned rehearsal image' >&2
        exit 1
      }
    done
    images=(registry:2 "$postgres" "$redis")
    # This artifact is local. A decompression/load failure is never retried.
    (zstd -dc drill-images.tar.zst | docker load) &
    pids+=("$!")
    ;;
  *) echo 'usage: prepare-images.sh test|rehearsal' >&2; exit 2 ;;
esac

for image in "${images[@]}"; do
  pull "$image" &
  pids+=("$!")
done

# A successful last pull must never hide any other failure.
failed=0
for pid in "${pids[@]}"; do
  wait "$pid" || failed=1
done
exit "$failed"
