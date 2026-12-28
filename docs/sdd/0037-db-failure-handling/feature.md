# 0037 db-failure-handling

Nivel: **completo**. La revisión de la 0034 encontró fallos de base que la pantalla no explica o que filtran datos.
Se corrigen antes de desplegar la 0034.

## Explore

- `home-tabs.tsx`: tras un fallo queda `services = []` y `servicesError = true`; nada los reinicia, así que no reintenta.
- Las cinco copias de `requireUploader`/`requireManager`/`requireModerator` corren fuera del `try` de la acción. Sin
  cupo, la acción se rechaza y los manejadores del panel no tienen `catch`: el spinner se apaga sin mensaje.
- `ingesta.ts`, `voz.ts`, `equipo.ts` y `hospitales.ts` devuelven `error.message`. El de Drizzle trae los parámetros.
- Solo tres adaptadores de la web limpian el error; en los demás, Next escribe el mensaje completo en el log.
- `reconcile apply-import --apply` abre dos conexiones con la misma URL y `evzla_owner` queda en 1.
- `docs/ARCHITECTURE.md` no dice que el límite se quita antes de volver al código viejo.

## Specs

- **S1** Tras un fallo, la pestaña Servicios ofrece un botón que vuelve a pedir los datos.
- **S2** Si la membresía no se puede consultar, toda acción del panel responde `ok: false` con un aviso claro. Si la
  llamada se corta, el panel avisa que no se pudo confirmar el resultado.
- **S3** Ningún error de base sale de un adaptador de la web con consulta, parámetros o detalle: ni al log ni a la
  pantalla. Los errores de dominio pasan intactos.
- **S4** `reconcile apply-import --apply` termina con `evzla_owner` en `CONNECTION LIMIT 1`.
- **S5** La guía de rollback incluye `paso=volver` antes de desplegar un SHA anterior a la 0034.

## Diseño

- `lib/infrastructure/guard-db.ts`: `guardDb(adaptador)` envuelve los métodos. Registra `safeErrorTag` y lanza
  `DatabaseUnavailableError` (cupo, red, reinicio) o `DatabaseQueryError` (el resto). `composition.ts` lo usa en todos.
- `lib/auth/require-member.ts`: una sola comprobación de sesión y rol para las acciones, que no lanza.
- `lib/actions/user-message.ts`: aviso de sistema ocupado o texto fijo de la acción. Nunca `error.message`.
- `reconcile.ts`: Drizzle sobre la conexión que ya está abierta.

## Tareas

- **T1** (TDD ON) `guard-db.ts` y su uso en `composition.ts`. S3.
- **T2** (TDD ON) `require-member.ts`, `user-message.ts` y las acciones. S2, S3.
- **T3** Pestaña Servicios y manejadores del panel. S1, S2.
- **T4** `reconcile.ts`, probado contra Postgres 18 con el límite puesto. S4.
- **T5** Guía de rollback. S5.
- **T6** Verificación completa, incluida la e2e de la 0034.

## Verificación

2026-12-28, local, con datos ficticios. Nada se desplegó y no se tocó producción.

- **S1**: en Chrome, con `evzla_public` sin cupo aparece el aviso; al liberar el cupo, el botón trae los servicios.
- **S2**, **S3**: `db-failures.test.ts` recorre las 14 acciones del panel; `guard-db.test.ts` y `composition.test.ts`
  cubren los 19 adaptadores. Con el bundle real, el log de una consulta rechazada trae `42501` y ningún parámetro.
  Los avisos de conexión cortada en los manejadores del panel no tienen prueba automática.
- **S4**: Postgres 18, `evzla_owner` en 1 y tres filas ficticias. Antes: `too many connections for role "evzla_owner"`
  y un `ingest_batch` huérfano. Después: 3 pacientes importados.
- **S5**: `docs/ARCHITECTURE.md`, sección Rollback.
- `pnpm test`: 819 pruebas en verde. `pnpm typecheck`, `pnpm lint`, `build:aws` y `check-bundle.mjs`: verdes.
- `node apps/web/e2e/db-connections/run.mjs`: 21 comprobaciones en verde.
- `pnpm audit`: sin vulnerabilidades.

## Log

- **L1** (2026-12-28, pedido textual, sobre la propuesta de corregir los seis hallazgos)

> mergeado, apruebo tu propuesta
