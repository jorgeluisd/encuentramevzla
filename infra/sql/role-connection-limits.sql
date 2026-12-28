-- Tope de conexiones por usuario evzla_*: public 5, admin 3, job 1, owner 1 = 10.
-- Se corre con psql, como usuario maestro y conectado a la base encuentramevzla, un paso por vez:
--
--   psql -X -v paso=mirar     -f infra/sql/role-connection-limits.sql
--   psql -X -v paso=aplicar   -f infra/sql/role-connection-limits.sql
--   psql -X -v paso=comprobar -f infra/sql/role-connection-limits.sql
--   psql -X -v paso=volver    -f infra/sql/role-connection-limits.sql
--
-- Solo `aplicar` y `volver` cambian algo. El límite rige para conexiones nuevas; no corta las abiertas.
\set ON_ERROR_STOP on
\if :{?paso}
\else
  \set paso ninguno
\endif
SELECT :'paso' = 'mirar' AS es_mirar, :'paso' = 'aplicar' AS es_aplicar,
       :'paso' = 'comprobar' AS es_comprobar, :'paso' = 'volver' AS es_volver \gset

\if :es_mirar
\echo '1/3 Usuarios. Esperado: 4 filas, limite -1, puede_modificarlo t, es_administrador f, es_el_usuario_actual f, miembro_de {}'
SELECT r.rolname AS usuario,
       r.rolconnlimit AS limite,
       pg_has_role(current_user, r.oid, 'MEMBER WITH ADMIN OPTION') AS tiene_admin_option,
       yo.rolsuper OR (yo.rolcreaterole AND pg_has_role(current_user, r.oid, 'MEMBER WITH ADMIN OPTION')) AS puede_modificarlo,
       r.rolsuper OR r.rolcreaterole OR r.rolcreatedb OR r.rolreplication OR r.rolbypassrls AS es_administrador,
       r.rolname = current_user AS es_el_usuario_actual,
       ARRAY(SELECT g.rolname FROM pg_auth_members m JOIN pg_roles g ON g.oid = m.roleid WHERE m.member = r.oid) AS miembro_de,
       r.rolconfig AS configuracion
FROM pg_roles r CROSS JOIN (SELECT rolsuper, rolcreaterole FROM pg_roles WHERE rolname = current_user) yo
WHERE r.rolname LIKE 'evzla\_%' ORDER BY 1;

\echo '2/3 Bases donde estos usuarios tienen objetos o permisos. Esperado: solo encuentramevzla (y las filas sin base)'
SELECT coalesce(d.datname, '(sin base)') AS base, s.refobjid::regrole AS usuario, count(*) AS dependencias
FROM pg_shdepend s LEFT JOIN pg_database d ON d.oid = s.dbid
WHERE s.refclassid = 'pg_authid'::regclass
  AND s.refobjid IN (SELECT oid FROM pg_roles WHERE rolname LIKE 'evzla\_%')
GROUP BY 1, 2 ORDER BY 1, 2;

\echo '3/3 Conexiones abiertas ahora'
SELECT usename AS usuario, datname AS base, state AS estado, count(*) AS conexiones, max(now() - state_change) AS mas_antigua
FROM pg_stat_activity WHERE usename LIKE 'evzla\_%' OR datname = 'encuentramevzla'
GROUP BY 1, 2, 3 ORDER BY 1, 2, 3;

\elif :es_aplicar
BEGIN;
DO $$
DECLARE
  usuarios CONSTANT name[] := ARRAY['evzla_public', 'evzla_admin', 'evzla_job', 'evzla_owner'];
BEGIN
  IF current_database() <> 'encuentramevzla' THEN
    RAISE EXCEPTION 'Conéctate a la base encuentramevzla: no se aplica nada';
  END IF;
  IF (SELECT count(*) FROM pg_roles WHERE rolname = ANY (usuarios)) <> 4 THEN
    RAISE EXCEPTION 'Faltan usuarios evzla_*: no se aplica nada';
  END IF;
  IF NOT (SELECT yo.rolsuper OR (yo.rolcreaterole AND (
            SELECT bool_and(pg_has_role(current_user, r.oid, 'MEMBER WITH ADMIN OPTION'))
            FROM pg_roles r WHERE r.rolname = ANY (usuarios)))
          FROM pg_roles yo WHERE yo.rolname = current_user) THEN
    RAISE EXCEPTION 'El usuario actual no puede modificar algún usuario evzla_* (ADMIN OPTION): no se aplica nada';
  END IF;
  IF EXISTS (
    SELECT 1 FROM pg_roles r WHERE r.rolname = ANY (usuarios)
      AND (r.rolsuper OR r.rolcreaterole OR r.rolcreatedb OR r.rolreplication OR r.rolbypassrls OR r.rolname = current_user
           OR EXISTS (SELECT 1 FROM pg_auth_members m WHERE m.member = r.oid))
  ) THEN
    RAISE EXCEPTION 'Un usuario evzla_* es administrador o hereda de otro usuario: no se aplica nada';
  END IF;
  IF EXISTS (
    SELECT 1 FROM pg_shdepend s JOIN pg_database d ON d.oid = s.dbid
    WHERE s.refclassid = 'pg_authid'::regclass AND d.datname <> 'encuentramevzla'
      AND s.refobjid IN (SELECT oid FROM pg_roles WHERE rolname = ANY (usuarios))
  ) THEN
    RAISE EXCEPTION 'Un usuario evzla_* tiene objetos o permisos en otra base: no se aplica nada';
  END IF;
  -- `volver` deja -1: si alguien puso otro límite antes, se perdería.
  IF EXISTS (
    SELECT 1 FROM pg_roles r
    JOIN (VALUES ('evzla_public', 5), ('evzla_admin', 3), ('evzla_job', 1), ('evzla_owner', 1)) AS t (usuario, limite)
      ON t.usuario = r.rolname
    WHERE r.rolconnlimit NOT IN (-1, t.limite)
  ) THEN
    RAISE EXCEPTION 'Un usuario evzla_* ya tiene otro límite: no se aplica nada';
  END IF;
END $$;
ALTER ROLE evzla_public CONNECTION LIMIT 5;
ALTER ROLE evzla_admin  CONNECTION LIMIT 3;
ALTER ROLE evzla_job    CONNECTION LIMIT 1;
ALTER ROLE evzla_owner  CONNECTION LIMIT 1;
COMMIT;
\echo 'Aplicado. Sigue con paso=comprobar'

\elif :es_comprobar
\echo 'Esperado tras aplicar: public 5, admin 3, job 1, owner 1, total 10. Tras volver: -1 en todos, total -4'
SELECT r.rolname AS usuario, r.rolconnlimit AS limite, count(a.pid) AS en_uso,
       sum(r.rolconnlimit) OVER () AS total
FROM pg_roles r LEFT JOIN pg_stat_activity a ON a.usesysid = r.oid
WHERE r.rolname IN ('evzla_public', 'evzla_admin', 'evzla_job', 'evzla_owner')
GROUP BY r.rolname, r.rolconnlimit ORDER BY 1;

\elif :es_volver
BEGIN;
ALTER ROLE evzla_public CONNECTION LIMIT -1;
ALTER ROLE evzla_admin  CONNECTION LIMIT -1;
ALTER ROLE evzla_job    CONNECTION LIMIT -1;
ALTER ROLE evzla_owner  CONNECTION LIMIT -1;
COMMIT;
\echo 'Límites quitados. Sigue con paso=comprobar'

\else
DO $$ BEGIN RAISE EXCEPTION 'Falta el paso: usa -v paso=mirar, aplicar, comprobar o volver'; END $$;
\endif
