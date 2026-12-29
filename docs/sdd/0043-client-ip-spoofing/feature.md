# 0043 client-ip-spoofing

Nivel: **bugfix**. Un bot puede saltarse el límite por IP del buscador y del directorio de servicios.

## Explore

- `searchAction`, `submitServiceAction` y `reportServiceAction` usan el primer valor de `x-forwarded-for`. CloudFront
  agrega la IP real al final y conserva lo que mandó el visitante: con un valor nuevo por pedido, el límite no se alcanza.
- El sitio atiende por IPv6 y una conexión suele recibir un /64: contar por dirección también se evade.
- Turnstile sigue siendo la primera barrera, y recibe esa misma IP.

## Specs

- **S1** La IP sale de `x-viewer-ip`, que CloudFront escribe con la de la conexión y pisa la que mande el visitante. Si
  falta o no es una IP, es `unknown`. `x-forwarded-for` no se lee.
- **S2** El límite cuenta por dirección en IPv4 y por red /64 en IPv6. Turnstile recibe la dirección completa.

## Diseño

- `open-next-site.ts`: la función de CloudFront que ya existe agrega la cabecera. La política de origen ya la reenvía y
  no entra en la clave de caché.
- `client-ip.ts`: `clientIp(headers)` y `clientNetwork(ip)`; `hashIp` aplica la segunda.
- Sin CloudFront delante (local), todos los pedidos comparten `unknown`. Pasa lo mismo si durante un despliegue la
  Lambda se actualiza antes que la función: dura minutos y no se vuelve a `x-forwarded-for`.

## Tareas

- **T1** (TDD ON) Cabecera en la función de CloudFront. S1.
- **T2** (TDD ON) `client-ip.ts` y su uso en las tres acciones y en `hashIp`. S1, S2.

## Verificación

2026-12-28, local. No se tocó producción.

- `client-ip.test.ts`, `rate-limit.test.ts`, `client-ip-source.test.ts` y `evzla-stack.test.ts`: en rojo antes del
  arreglo, en verde después.
- `e2e/db-connections/run.mjs`, con el bundle real y Postgres 18: 21 comprobaciones en verde.
- `pnpm test`, `pnpm typecheck` y `pnpm lint`: verdes.

## Log

- **L1** (2026-12-28, pedido textual)

> sí, prepara la corrección del límite por IP
