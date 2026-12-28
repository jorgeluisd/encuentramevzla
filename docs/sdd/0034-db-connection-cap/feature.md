# 0034 db-connection-cap

Nivel: **completo**. EncuéntrameVzla queda con un tope de 10 conexiones en la instancia de Postgres que comparte.
El tope lo pone Postgres por usuario; antes, el código deja de retener conexiones y dice la verdad cuando no hay cupo.

## Explore

- `packages/db/src/client.ts`: un pool por credencial (`admin`, `public`), cada uno con `max: 1`. `idle_timeout` no
  corre con la copia de Lambda congelada, así que una copia que ya respondió puede retener su conexión.
- `drizzle-patient-search-gateway.ts` convierte cualquier error de base en `no-results`: la familia lee
  «Todavía no encontramos esa información».
- `drizzle-solidarity-service-directory.ts` convierte el error en `[]`: `/servicios` **y** la pestaña Servicios de la
  portada dicen «Aún no hay servicios publicados». El aviso de error de la portada nunca se alcanza.
- No existe `error.tsx`: `/admin` y `/servicios/editar/[token]` muestran el error genérico de Next.
- El error de Drizzle incluye los parámetros. Si falla la consulta de membresía, Next escribiría el correo en el log.
- `after()` corre al cerrar la respuesta, también si el render falla, y OpenNext espera sus promesas antes de
  devolver el control a Lambda (`runWithOpenNextRequestContext`, `finally`).
- Postgres rechaza por cupo con `53300` durante el arranque de la conexión: la consulta no llegó a ejecutarse, así
  que reintentar es seguro también en escrituras.

## Specs

- **S1** Ante un error de base, la búsqueda devuelve `unavailable` y la pantalla nunca dice que la persona no está
  registrada ni usa el texto de «sin resultados».
- **S2** Ante un error de base, ni `/servicios` ni la pestaña Servicios muestran una lista vacía: muestran un aviso.
- **S3** Una página que falla muestra un aviso claro con botón para reintentar (`app/error.tsx`).
- **S4** Al terminar un pedido, bien o con error, la copia no deja conexiones abiertas en ninguno de los dos pools. El
  siguiente pedido de la misma copia vuelve a conectar sin volver a leer el secreto.
- **S5** Conectar espera como máximo 3 s. Solo el rechazo por cupo (`53300`) se reintenta, dos veces y con pausas
  cortas. Un reintento nunca abre una conexión después de cerrar el pedido.
- **S6** Con `evzla_public` en 5 y más de 5 copias congeladas que ya respondieron, una búsqueda nueva entra.
- **S7** El log de un fallo por cupo no contiene términos, correos ni parámetros.
- **S8** El SQL del límite lo puede aplicar un maestro con `CREATEROLE` y sin superusuario, y aborta sin cambios si no
  tiene `ADMIN OPTION` sobre algún usuario.

## Diseño

- `@evzla/db`: `createLazySql` reintenta `53300` y se puede cerrar y volver a abrir; `closeDbs()` cierra todos los
  clientes. Las credenciales se guardan en memoria por rol. `connect_timeout: 3` y socket con `noDelay`.
- `apps/web/lib/infrastructure/request-db.ts`: `requestDb(rol)` entrega el cliente y programa el cierre con `after()`.
  Cuenta usos para no cerrar bajo otro pedido del mismo proceso (`next dev`; en Lambda hay uno a la vez). Único
  camino de la web a la base.
- `@evzla/core`: nueva variante `{ kind: "unavailable" }` en `MediatedSearchResult`.
- SQL: `infra/sql/role-connection-limits.sql`, un archivo con los pasos `mirar`, `aplicar`, `comprobar` y `volver`.
- Fuera de alcance: `idle_session_timeout`, concurrencia reservada, la función de purga y la instancia.

## Tareas

- **T1** (TDD ON) `client.ts`: reintento, cierre y credenciales en memoria. S4, S5.
- **T2** (TDD ON) `request-db.ts` y su uso en `composition.ts` y `rate-limit.ts`. S4.
- **T3** (TDD ON) Variante `unavailable`, buscador, servicios, membresía y `error.tsx`. S1, S2, S3, S7.
- **T4** Prueba con el bundle real de OpenNext contra Postgres 18: `apps/web/e2e/db-connections/run.mjs`. S1, S2, S4,
  S6, S7 y costo de conectar.
- **T5** SQL y su prueba con un maestro sin superusuario (`infra/sql/role-connection-limits.test.sh`). S8.
- **T6** Verificación completa. **Deploy: lo aprueba Jorge.** Después, él aplica el límite.

## Verificación

2026-12-27, local. Nada se desplegó y no se tocó producción.

- `pnpm test`: 765 pruebas en verde (core 286, db 36, web 115, infra 328). `pnpm typecheck` y `pnpm lint`: verdes.
- `pnpm --filter @evzla/web build:aws` y `check-bundle.mjs`: verdes. `/` sigue estática.
- `node apps/web/e2e/db-connections/run.mjs`: 20 comprobaciones en verde, con el bundle real, TLS y los límites puestos.
  - 8 copias congeladas que ya respondieron dejan 0 conexiones y una búsqueda nueva entra.
  - Sin cupo: `unavailable` en 0,6 a 0,8 s. Base que no contesta: aviso en 3,5 a 3,9 s.
  - Control: con el mismo bundle sin el cierre, 5 copias retienen los 5 cupos y la búsqueda nueva no entra.
- Costo de abrir y cerrar en cada búsqueda (contenedor Linux, 0,58 vCPU, sin distancia de red): 2,5 → 24,8 ms de
  mediana. Sin `noDelay` serían 65,4 ms, por la espera de 40 ms de Nagle con ACK diferido. Medido con el equipo
  cargado; falta sumar la distancia real entre Lambda y RDS.
- `bash infra/sql/role-connection-limits.test.sh`: en verde, con un maestro `CREATEROLE` sin superusuario.
- `pnpm audit --audit-level=high` **falla** por avisos publicados en diciembre, ajenos a este cambio: `vite` 7.3.7
  (crítico, corregido en 7.3.8) y `unzipper` 0.10.14 (alto, vía `exceljs`, corregido en 0.12.5). Son de desarrollo,
  pero bloquean la CI y por lo tanto el despliegue.

## Orden de salida

1. Desplegar este cambio.
2. Esperar a que salgan las copias viejas: `paso=mirar` no debe mostrar conexiones `idle` antiguas de `evzla_*`.
3. Jorge aplica el límite y corre `paso=comprobar`.
4. Para deshacer: primero `paso=volver`, después el código.

## Log

- **L1** (2026-12-27, pedido textual, vía el planner de Blockealo)

> 1. Apruebo el reparto: evzla_public 5, evzla_admin 3, evzla_job 1, evzla_owner 1.
>
> 2. Orden:
>    a. Un solo despliegue con los tres puntos de la parte 2: mensajes correctos, cerrar las conexiones al terminar cada pedido, y esperar 3 s con dos reintentos cortos.
>    b. Después, el límite en Postgres. Lo corro yo por el túnel.
>    c. idle_session_timeout queda fuera por ahora.
>    Motivo de cerrar las conexiones antes del límite: una copia congelada retiene su cupo, y con 5 cupos eso rechazaría búsquedas reales.
>
> 3. Empieza la spec 0034 y el código, con tests. Frena antes de desplegar. Tests mínimos:
>    - Sin cupo, el buscador nunca dice que la persona no está registrada, ni /servicios muestra una lista vacía.
>    - Después de responder, bien o con error, la copia no deja conexiones abiertas.
>    - Con el límite en 5 y más de 5 copias que ya respondieron, una búsqueda nueva entra.
>    - Cuánto suma abrir la conexión en cada búsqueda.
>
> 4. Del SQL, antes de que lo corra:
>    - Pruébalo con un usuario como el maestro de RDS: con CREATEROLE, pero sin superusuario. Si solo se probó con superusuario, no demuestra que el maestro pueda aplicarlo.
>    - Agrega a la consulta 1 una columna que diga si el usuario actual puede modificar cada rol (ADMIN OPTION).
>    - Déjalo en un archivo para psql con ON_ERROR_STOP, con los pasos de mirar, aplicar, comprobar y volver atrás por separado.
>
> No despliegues ni toques producción sin mi autorización.
