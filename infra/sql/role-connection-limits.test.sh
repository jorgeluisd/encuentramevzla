#!/usr/bin/env bash
# Prueba role-connection-limits.sql en un Postgres 18 desechable, con un maestro como el de RDS:
# CREATEROLE y CREATEDB, sin superusuario. No toca ninguna base real. Requiere Docker.
set -euo pipefail
cd "$(dirname "$0")"
C=evzla-role-limits-test-$$
trap 'docker rm -f "$C" >/dev/null 2>&1' EXIT
docker run -d --rm --name "$C" -e POSTGRES_PASSWORD=x postgres:18 >/dev/null
for _ in $(seq 60); do docker exec "$C" psql -h 127.0.0.1 -U postgres -c 'select 1' >/dev/null 2>&1 && break; sleep .5; done

as() { local user=$1 db=$2; shift 2; docker exec -i "$C" psql -X -q -v ON_ERROR_STOP=1 -U "$user" -d "$db" "$@"; }
# Sin -v ON_ERROR_STOP: lo tiene que fijar el propio archivo.
paso() { docker exec -i "$C" psql -X -U "${2:-maestro}" -d "${3:-encuentramevzla}" -v paso="$1" -f - < role-connection-limits.sql; }
limits() { as postgres postgres -Atc "select string_agg(rolconnlimit::text, ',' order by rolname) from pg_roles where rolname like 'evzla\_%'"; }
fails=0
check() { if [ "$2" = "$3" ]; then echo "PASA  $1"; else echo "FALLA $1: esperado '$3', hubo '$2'"; fails=$((fails + 1)); fi; }
aborts() { # descripción, texto del error, [usuario], [base]
  local out code=0 before; before=$(limits)
  out=$(paso aplicar "${3:-maestro}" "${4:-encuentramevzla}" 2>&1) || code=$?
  check "$1: psql termina en error" "$code" 3
  check "$1: dice por qué" "$(grep -c "$2" <<<"$out")" 1
  check "$1: no cambia nada" "$(limits)" "$before"
}

as postgres postgres <<'SQL'
CREATE ROLE rds_superuser;
CREATE ROLE maestro LOGIN CREATEROLE CREATEDB;
CREATE ROLE otro_maestro LOGIN CREATEROLE;
GRANT rds_superuser, pg_monitor TO maestro;
SQL
as maestro postgres <<'SQL'
CREATE ROLE evzla_owner LOGIN; CREATE ROLE evzla_admin LOGIN; CREATE ROLE evzla_public LOGIN; CREATE ROLE evzla_job LOGIN;
GRANT evzla_owner TO maestro;
CREATE DATABASE encuentramevzla OWNER evzla_owner;
CREATE DATABASE otra;
SQL
check "el maestro no es superusuario" "$(as maestro postgres -Atc 'select rolsuper, rolcreaterole from pg_roles where rolname = current_user')" "f|t"

echo "--- mirar"; paso mirar | tee /dev/stderr | grep -E '^ evzla_' | head -4 | awk -F'|' '{gsub(/ /,"");print $4}' | sort -u | { read -r v; check "el maestro puede modificar los 4" "$v" t; } 2>&1
code=0; docker exec -i "$C" psql -X -U maestro -d encuentramevzla -f - < role-connection-limits.sql >/dev/null 2>&1 || code=$?
check "sin paso: termina en error" "$code" 3

check "otro CREATEROLE sin ADMIN OPTION: mirar dice f" \
  "$(paso mirar otro_maestro | grep -E '^ evzla_' | head -4 | awk -F'|' '{gsub(/ /,"");print $4}' | sort -u)" f
aborts "sin ADMIN OPTION" "ADMIN OPTION" otro_maestro
aborts "otra base" "Conéctate a la base" maestro postgres
as maestro otra -c 'create table t ()' -c 'grant select on t to evzla_admin'
aborts "permiso en otra base" "en otra base"
as maestro otra -c 'drop table t'
as postgres postgres -c 'alter role evzla_job createdb'
aborts "usuario con privilegios" "es administrador"
as postgres postgres -c 'alter role evzla_job nocreatedb' -c 'alter role evzla_job connection limit 7'
aborts "límite previo distinto" "otro límite"
as postgres postgres -c 'alter role evzla_job connection limit -1'

echo "--- aplicar"; paso aplicar; echo "--- comprobar"; paso comprobar
check "aplicar: admin, job, owner, public" "$(limits)" "3,1,1,5"
paso aplicar >/dev/null; check "aplicar dos veces no cambia el resultado" "$(limits)" "3,1,1,5"
echo "--- volver"; paso volver; paso comprobar
check "volver" "$(limits)" "-1,-1,-1,-1"
[ "$fails" = 0 ] && echo "TODO PASA" || { echo "$fails fallas"; exit 1; }
