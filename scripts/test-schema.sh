#!/usr/bin/env bash
# Applies the migration to an empty Postgres and runs tests/schema_test.sql.
# Usage: scripts/test-schema.sh postgresql://user@host:port/db
set -euo pipefail
url="${1:?database url}"
cd "$(git rev-parse --show-toplevel)"
psql "$url" -v ON_ERROR_STOP=1 -q <<'SQL'
-- Roles that exist on every Supabase project.
do $$ begin
  if not exists (select 1 from pg_roles where rolname = 'anon') then create role anon nologin; end if;
  if not exists (select 1 from pg_roles where rolname = 'authenticated') then create role authenticated nologin; end if;
  if not exists (select 1 from pg_roles where rolname = 'service_role') then create role service_role nologin bypassrls; end if;
end $$;
SQL
for f in supabase/migrations/*.sql; do
  psql "$url" -v ON_ERROR_STOP=1 -q -f "$f"
done
psql "$url" -v ON_ERROR_STOP=1 -q -f tests/schema_test.sql
# The example setup must apply cleanly too (rolled back afterwards).
{ echo "begin;"; cat supabase/setup/example.sql; echo "rollback;"; } | psql "$url" -v ON_ERROR_STOP=1 -q
echo "schema: ok"
