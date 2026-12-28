# 0036 deps-medium-alerts

Nivel: **trivial**. Quedaban alertas medias de dependencias indirectas que Dependabot no logra resolver
(`security_update_not_possible`).

## Explore

- `semver`, `minimatch`, `glob`, `terser` y `qs` entran como indirectas de `typescript-eslint`, `eslint-plugin-import`,
  `@opennextjs/aws`, `vite`, `next` y `drizzle-orm`. Se corrigen con overrides.
- `glob` 13.0.7 corrige la alerta abierta, pero cae en GHSA-qxr8-q827-836c. Se usa 14.0.9.
- `minimatch` 11.0.22 pide `brace-expansion` ^5.1.6: el override sube de 5.0.12 a 5.1.6.
- `lru-cache` 11.6.8 y `@isaacs/nonrecursive-glob-match` 1.1.13 no llegaban a 72 h: se fijan en 11.6.6 y 1.1.10.
- `@node-minify/core` 8.0.6 pide `glob` 9.3.5 y solo usa `globSync`, que sigue existiendo en 14.

## Specs

- **S1** `pnpm audit` no reporta ninguna vulnerabilidad.
- **S2** Toda versión que entra al lockfile, directa o indirecta, tiene al menos 72 h de publicada.
- **S3** `@node-minify/core` minifica igual que antes, con un archivo y con un patrón.

## Verificación

- **S1**: `No known vulnerabilities found`.
- **S2**: la más reciente que entra tiene 138 h. Ninguna tiene `preinstall`, `install` ni `postinstall`.
- **S3**: salida idéntica con las versiones viejas y las nuevas.
- `pnpm typecheck`, `pnpm lint`, `pnpm test`, `build:aws` y `check-bundle.mjs`: verdes.

## Log

- **L1** (2026-12-28, pedido textual)

> release-age.sh debe estar con pnpm, resolvamos las alertas.
> avanza con el orden pero agrega lo que te acabo de pedir
