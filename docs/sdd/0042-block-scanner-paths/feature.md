# 0042 block-scanner-paths

Nivel: **trivial**. Los escáneres piden rutas que el sitio no tiene (`.php`, WordPress, `/.env`). Los 404 no se guardan
en la caché: cada uno ejecuta la Lambda y ocupa uno de sus 20 lugares.

## Specs

- **S1** CloudFront responde 404, sin llamar a la Lambda, a `*.php`, `/wp-(admin|content|includes|json|login)`,
  `/.env*`, `/.git*`, `/.aws*` y `/cgi-bin/`, sin distinguir mayúsculas y en cualquier nivel de la ruta.
- **S2** Las demás rutas siguen igual, con `x-forwarded-host`. Incluye `/.well-known/`, los enlaces
  `/servicios/editar/<token>` y las rutas que revisa el smoke.

## Explore

- Va en la función de CloudFront que ya existía: no agrega recursos ni cambia la caché.
- No frena a un bot que pida páginas reales, ni reemplaza a un WAF.
- Lista: `SCANNER_PATHS` en `infra/lib/open-next-site.ts`.

## Verificación

- **S1** y **S2**: `evzla-stack.test.ts` ejecuta el código de la función; S1 en rojo antes del cambio y en verde después.
- `pnpm test`, `pnpm typecheck` y `pnpm lint`: verdes.

## Log

- **L1** (2026-12-28, pedido textual, sobre la propuesta de bloquear estas rutas en CloudFront)

> hazlo tu
