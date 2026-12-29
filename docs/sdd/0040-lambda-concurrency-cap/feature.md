# 0040 lambda-concurrency-cap

Nivel: **trivial**. La función del sitio no tenía tope: un bot podía ocupar las 1000 ejecuciones de la cuenta, que es
compartida, y disparar el gasto.

## Specs

- **S1** `ServerFunction` atiende como máximo 20 solicitudes a la vez. Las que excedan reciben un error de Lambda (429).

## Explore

- El máximo diario pasó de 20 en 15 de los últimos 41 días, con picos de 70 y 60. Se acepta: el uso real es bajo.
- No limita el costo de CloudFront ni reemplaza a un WAF.
- Para subirlo: `reservedConcurrentExecutions` en `infra/lib/open-next-site.ts` y desplegar.

## Verificación

- **S1**: `evzla-stack.test.ts`, en rojo antes del cambio y en verde después.
- `pnpm test`, `pnpm typecheck` y `pnpm lint`: verdes.

## Log

- **L1** (2026-12-28, pedido textual, sobre la propuesta de 50)

> seteamos 20, la mayor parte debe ser bots porque esto no lo revisan tanto
