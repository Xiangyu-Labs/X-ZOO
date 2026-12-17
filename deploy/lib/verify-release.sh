# shellcheck shell=bash
# Sourced by ship.sh on BOTH paths, including an already-running revision.
: "${dir:?release directory required}" "${sha:?release SHA required}"
# shellcheck disable=SC2016  # positional parameters are expanded on the host.
if ! on_host '
  test "$(head -n1 "$1/REVISION")" = "$2" || exit 1
  NEXT_DEPLOYMENT_ENV="$1/deployment.env" "$1/shop" status
' "$dir" "$sha"; then
  warn "the host is not ready on $sha"
  exit 5
fi

# shellcheck disable=SC2016
# --- 5. from outside -----------------------------------------------------------------------

name="$(on_host 'NEXT_DEPLOYMENT_ENV="$1/deployment.env" "$1/shop" hostname' "$dir")" || {
  warn 'could not determine the public host name'
  exit 5
}
if [ -z "$name" ]; then
  say ''
  say 'no public host name (the Traefik overlay is not applied); the readiness gate was the last check'
  exit 0
fi

say ''
say "checking https://$name/ and http://$name/ from here"
failed=0
status="$(curl -sS -o /dev/null --max-time 20 -w '%{http_code}' "https://$name/" 2>&1)" || status="${status:-error}"
case "$status" in
  2??) say "  https://$name/ answers $status" ;;
  *)
    warn "  https://$name/ answers $status, not 2xx"
    failed=1
    ;;
esac
answer="$(curl -sS -o /dev/null --max-time 20 -w '%{http_code} %{redirect_url}' "http://$name/" 2>&1)" ||
  answer="${answer:-error}"
case "$answer" in
  30?' https://'*) say "  http://$name/ redirects: $answer" ;;
  *)
    warn "  http://$name/ answers '$answer', not a redirect to https"
    failed=1
    ;;
esac
[ "$failed" -eq 0 ] || exit 5

# --- 6. the shop answers, read-only --------------------------------------------------------
#
# The steps above prove a page is served; these prove the application behind
# it answers the way a shopper and an operator need. Every probe is a GET with
# no session and no body: nothing is written, nothing is logged in as anybody,
# and no login attempt is spent against an account's lockout.

# GET <path>; prints "<status>\n<body>", or "error\n<curl message>".
probe() {
  local out
  out="$(curl -sS --max-time 20 -H 'accept: application/json' -w '\n%{http_code}' \
    "https://$name$1" 2>&1)" || { printf 'error\n%s' "$out"; return 0; }
  printf '%s\n%s' "${out##*$'\n'}" "${out%$'\n'*}"
}

# expect <path> <status> <what> <text the body must contain>
expect() {
  local answer status body
  answer="$(probe "$1")"
  status="${answer%%$'\n'*}"
  body="${answer#*$'\n'}"
  if [ "$status" = "$2" ] && [[ "$body" == *"$4"* ]]; then
    say "  $3: $1 answers $status"
  else
    warn "  $3: $1 answers $status, expected $2 with ${4@Q} in the body"
    warn "    ${body:0:300}"
    failed=1
  fi
}

say ''
say 'checking the shop answers (read-only)'
expect '/api/v1/pages/home' 200 '首页装修' '"blocks"'
expect '/api/v1/catalog/products?page=1&pageSize=1' 200 '商品列表' '"items"'
# No cookie: the admin API must refuse in its own JSON, not an edge 404 or 502.
expect '/admin-api/auth/me' 401 '后台接口' '"code":"UNAUTHENTICATED"'
expect '/api/v1/readyz' 200 '就绪检查' '"status":"ok"'

# Effects (the refund gateway call, notifications, WeChat shipping sync) are
# sent after their transaction commits. An old one still due means the worker
# is not keeping up; it is reported, not failed on, because a release that
# just restarted the worker has a backlog for a minute.
readyz="$(probe '/api/v1/readyz')"
if [[ "$readyz" =~ \"effectsOldestDueSeconds\":([0-9]+) ]]; then
  if [ "${BASH_REMATCH[1]}" -gt 300 ]; then
    warn "  effects: the oldest one has been due ${BASH_REMATCH[1]}s; check \`deploy/ship.sh status\` and 后台 → 待处理任务"
  else
    say "  effects: oldest due ${BASH_REMATCH[1]}s"
  fi
else
  say '  effects: none due'
fi

[ "$failed" -eq 0 ] || exit 5
say ''
say "shipped $sha"
