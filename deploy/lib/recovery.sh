# shellcheck shell=bash
# Trusted shop dumps only. A failed or incompatible restore cannot modify the
# live schema. No SQL below drops a database holding previously served data.

# Load and verify while the current application is still running. Restoring
# with -1 makes malformed SQL abort the whole import, even in this spare DB.
stage_restore() {
  local dump="$1" candidate="$2"
  [[ "$candidate" =~ ^shop_restore_[0-9_]+$ ]] || return 1
  # shellcheck disable=SC2016  # POSTGRES_USER comes from the container.
  compose exec -T postgres sh -c 'exec createdb -U "$POSTGRES_USER" -T template0 "$1"' _ "$candidate" || return 1
  # shellcheck disable=SC2016
  if gzip -dc -- "$dump" | compose exec -T postgres sh -c \
    'exec psql -X -1 -f - -v ON_ERROR_STOP=1 -q -U "$POSTGRES_USER" -d "$1"' _ "$candidate" >/dev/null &&
    readiness_schema "$candidate"; then
    return 0
  fi
  # Only this invocation's newly created, rejected staging DB is expendable.
  # shellcheck disable=SC2016
  compose exec -T postgres sh -c 'exec dropdb -U "$POSTGRES_USER" "$1"' _ "$candidate" ||
    warn "remove the unused staging database manually: $candidate"
  return 1
}

# Both renames run on the maintenance database, in ONE transaction. If a
# session still holds either DB, or the second rename fails, neither sticks.
# psql quotes identifiers, including a configured database name with a dash.
swap_database() {
  local candidate="$1" saved="$2"
  # shellcheck disable=SC2016
  compose exec -T postgres sh -c '
    maintenance=postgres
    if [ "$POSTGRES_DB" = postgres ]; then maintenance=template1; fi
    exec psql -X -q -1 -f - -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$maintenance" \
      -v live="$POSTGRES_DB" -v candidate="$1" -v saved="$2"
  ' _ "$candidate" "$saved" <<'SQL'
SET LOCAL lock_timeout = '15s';
ALTER DATABASE :"live" RENAME TO :"saved";
ALTER DATABASE :"candidate" RENAME TO :"live";
SQL
}
