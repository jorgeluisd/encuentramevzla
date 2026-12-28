# 0039 retire-remediation-scripts

Nivel: **trivial**. Los scripts de la limpieza de datos de julio ya cumplieron su función y pueden modificar producción.

## Explore

- `specs/0020-…` §12 registra la ejecución en producción del 2026-07-01. No hay registro de uso de `seed-hospitals`.
- La web, las pruebas y el CI no los usan. `_dedup-lib.mjs` solo lo importan ellos.
- `mark-hospital-test.mjs` sigue haciendo falta: el panel no permite marcar un hospital de prueba. Imprimía el error
  completo; con una `DATABASE_URL` mal escrita, eso incluye la contraseña.

## Specs

- **S1** Los 11 scripts de remediación y `_dedup-lib.mjs` ya no están en el repositorio y nada los importa.
- **S2** Si `mark-hospital-test.mjs` falla, muestra solo la clase y el código del error.

## Verificación

2026-12-28, local. No se tocó producción.

- **S1**: `git grep` solo los encuentra en `specs/0020-…` y en esta carpeta.
- **S2**: con una URL mal escrita sale `TypeError:ERR_INVALID_URL`; sin la tabla, `PostgresError:42P01`. En Postgres 18,
  la simulación no escribe y `--apply` marca el hospital.
