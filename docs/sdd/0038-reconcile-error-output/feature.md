# 0038 reconcile-error-output

Nivel: **bugfix**. Si `reconcile.ts` falla, la terminal muestra datos de pacientes.

## Explore

- El `catch` de `main` imprime `error.message`. El de Drizzle trae la consulta y sus parámetros: nombre, edad y cédula.
- `postgres(url)` y `loadCenterMap` corren fuera del `try`: Node imprime el error entero. Con una `DATABASE_URL` mal
  escrita sale la contraseña; con un `--center-map` inválido, el contenido del archivo.

## Specs

- **S1** Ningún fallo del CLI muestra consulta, parámetros, detalle ni valores leídos.
- **S2** Quien lo corre ve con qué seguir: clase y código del error y, si Postgres los da, tabla, columna y restricción.
- **S3** Los errores escritos para esa persona (archivo repetido, columnas faltantes) conservan su mensaje.

## Diseño

- `packages/db/src/reconciliation/cli-error.ts`: `describeCliError(error)`. Conserva el mensaje solo de una lista
  cerrada de clases.
- `reconcile.ts`: un único `main().catch` cubre también lo que fallaba fuera del `try`.

## Tareas

- **T1** (TDD ON) `cli-error.ts` y su uso en `reconcile.ts`. S1, S2, S3.
- **T2** Nota en `RUNBOOK.md`. S2.

## Verificación

2026-12-28, local, con datos ficticios. No se tocó producción.

- `cli-error.test.ts` y `reconcile-cli.test.ts`, que corre el CLI real: en rojo antes del arreglo, en verde después.
- Postgres 18 en Docker, `apply-import --apply` con una restricción que rechaza la fila. Antes: consulta, nombre y
  cédula en pantalla. Después: `Error:23514 tabla=public.patients restricción=…`. Sin la restricción, importa 1 paciente.
