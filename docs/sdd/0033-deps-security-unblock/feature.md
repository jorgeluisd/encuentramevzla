# 0033 deps-security-unblock

Nivel: **bugfix**. Los checks de CI están en rojo en `develop` y en los PRs de dependabot (#151, #152, #153), y el
build de producción no compila.

## Explore

- `next build` 16.4.2 aborta con `SecurityFatalError` (versión con vulnerabilidad conocida): no hay bundle ni
  deploy posible. Dependabot propone 16.4.5 (#151 solo `package.json`, sin lockfile; #152 con lockfile), ambos
  contra `main`.
- `pnpm audit --audit-level=high` falla: `cross-spawn` 7.0.6 (vía `eslint` 9.39.4), 1 critical
  (GHSA-ghv9-86vm-4v8m) y 2 high (GHSA-m6qr-m48x-3xhh, GHSA-w3gc-668g-rf8f). Parcheado en `>=7.1.1`. Es el único
  motivo del rojo de #153 (bumps de patch de `pnpm/action-setup` v6.1.1 y `configure-aws-credentials` v6.3.1;
  SHAs verificados contra los tags).
- Con Next 16.4.5+, `check-bundle.mjs` marca `next/dist/compiled/fast-jwt/index.js` como secreto: el patrón PEM
  usaba `[^\n]*` entre `BEGIN` y `PRIVATE KEY`, y el archivo minificado es una sola línea donde el encoder PEM
  (`"-----BEGIN "+t.label`) y un texto de clave muy posterior forman un match. Falso positivo.

## Specs

- **S1** `next` 16.4.6 (último patch de 16.4, publicado 2026-11-09): `next build` compila.
- **S2** Override `cross-spawn@7` → 7.1.2 (publicado 2026-11-29): `pnpm audit --audit-level=high` sale 0.
- **S3** El patrón PEM de `check-bundle.mjs` exige una etiqueta `[A-Z0-9 ]*`: el encoder minificado no se marca y
  los encabezados reales (sin etiqueta, `RSA`, `EC`, `OPENSSH`, `ENCRYPTED`) sí.

## Tareas

- **T1** (TDD ON) Test en `infra/test/ci-scripts.test.ts` (RED) → patrón PEM (GREEN). Cubre S3.
- **T2** (config) `next` 16.4.6 y override de `cross-spawn`. Cubre S1, S2.
- **T3** Verificación: typecheck, lint, test, audit, `build:aws`, `check-bundle`.

## Log

- **L1** (2026-12-07, pedido textual)

> cuando finalices, revisa los prs abiertos por dependabot y ve mergeandolos 1 por 1 si no implican problemas de seguridad y tienen los checks en verde, los que tengan problemas corrigelos pero todo al final
