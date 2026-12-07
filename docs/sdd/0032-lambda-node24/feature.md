# 0032 lambda-node24

Nivel: **bugfix**. Lambda retira `nodejs22.x` (sin parches desde 2027-05-30, sin crear desde 2027-07-29, sin
actualizar desde 2027-08-31). Las 5 funciones de EvzlaStack pasan a `nodejs24.x`, y local, CI y Lambda quedan en
la misma versión mayor.

## Explore

- El runtime lo fija código propio, no una librería:
  - `infra/lib/open-next-site.ts` → `nodeFunction()` crea `ServerFunction`, `ImageFunction`, `RevalidationFunction`
    y `TagCacheInitFunction` con `lambda.Runtime.NODEJS_22_X`.
  - `infra/lib/evzla-stack.ts` → `PurgeSearchLogFunction` con `lambda.Runtime.NODEJS_22_X`.
  - `infra/lib/bundle-job.ts` → esbuild `target: "node22"` para el job de purga.
- `@opennextjs/aws` 4.1.8 no fija runtime de Lambda (el despliegue es nuestro CDK). Su esbuild compila con
  `target: node18`, que es un subconjunto de sintaxis de Node 24: no requiere upgrade de la librería.
- `aws-cdk-lib` 2.272.0 ya expone `Runtime.NODEJS_24_X`.
- Versiones: local `v24.22.1`; CI `actions/setup-node` con `node-version: 22` (2 jobs); `engines.node >=22`;
  `@types/node` 22.20.0 en `infra`, `apps/web`, `packages/db`; no hay `.nvmrc`.
- Cierra C30-6 (singleton de `AwsCustomResource` en `nodejs24.x` frente al sitio en 22): queda todo en 24.
- ADR-0010 menciona "Node 22": es histórico, no se reescribe.
- **sharp en la función de imágenes.** OpenNext instala `sharp` con `npm install --os=linux --arch=arm64
  --target=18 --libc=glibc`, y npm no reconoce `--arch` ni `--target`: instala el binario del host. La CI corre
  en `ubuntu-24.04-arm`, así que hoy obtiene `sharp-linux-arm64` por coincidencia (Docker linux/arm64: npm
  10.9.9 y 11.21.3 instalan arm64; en linux/amd64 instalarían `sharp-linux-x64`). npm 12 (el local, y la
  próxima mayor según el aviso de npm 11) rechaza los flags con `EUNKNOWNCONFIG`: el build termina **sin**
  sharp en la función de imágenes. Con `--cpu=arm64` se instala `sharp-linux-arm64` con npm 10, 11 y 12 y en
  cualquier runner. OpenNext lo permite sobrescribir por config (`imageOptimization.install`), sin subir de
  versión.

## Specs

- **S1** Ninguna `AWS::Lambda::Function` del template sintetizado de EvzlaStack usa `nodejs22.x`; las 5 del
  stack (`SiteServerFunction`, `SiteImageFunction`, `SiteRevalidationFunction`, `SiteTagCacheInitFunction`,
  `PurgeSearchLogFunction`) usan `nodejs24.x`.
- **S2** La CI instala Node 24 en los dos jobs que usan `actions/setup-node`.
- **S3** Local, CI y Lambda declaran la misma mayor: `.nvmrc` = `24`, `engines.node` = `>=24`,
  `@types/node` 24.x, target de esbuild del job `node24`.
- **S4** El bundle de la función de imágenes trae `sharp` nativo `linux-arm64`: `open-next.config.ts` instala
  `sharp@0.35.4` con `--os=linux --cpu=arm64 --libc=glibc`, sin `--arch`/`--target`.

## Tareas

- **T1** (TDD ON) Tests de `infra/test/evzla-stack.test.ts` y `infra/test/ci-workflow.test.ts` exigen Node 24
  (RED), después cambio de runtime, target y workflow (GREEN). Cubre S1, S2.
- **T2** (TDD OFF, config) `.nvmrc`, `engines`, `@types/node` 24.19.4 exacto, CLAUDE.md. Cubre S3.
- **T2b** (TDD ON) `infra/test/open-next-config.test.ts` (RED) → `imageOptimization.install` en
  `apps/web/open-next.config.ts` (GREEN). Cubre S4.
- **T3** Verificación: `pnpm typecheck && pnpm lint && pnpm test && pnpm build`, `cdk synth` y grep del
  template, `cdk diff` contra producción (solo lectura). **Deploy: lo aprueba Jorge.**
- **T4** (post-deploy) `aws lambda list-functions --region sa-east-1 --query "Functions[?Runtime=='nodejs22.x'].FunctionName"`
  vacío; smoke de home, búsqueda, imagen y revalidación.

## Log

- **L1** (2026-12-07, pedido textual)

> Contexto: AWS avisó (AWS Health, 01-dic) que Lambda deja de dar soporte a Node.js 22 el 30-may-2027: desde esa fecha no hay más parches de seguridad, desde el 29-jul-2027 no se pueden crear funciones con ese runtime y desde el 31-ago-2027 no se pueden actualizar. En la cuenta 934106163170, sa-east-1, las únicas funciones en nodejs22.x son 5 de EvzlaStack, el stack de este proyecto:
> - PurgeSearchLogFunction
> - SiteImageFunction
> - SiteRevalidationFunction
> - SiteServerFunction
> - SiteTagCacheInitFunction
> La cuenta es compartida con otros proyectos (Blockealo y otros): no toques recursos que no sean de EvzlaStack.
>
> Tarea: pasar las 5 funciones a nodejs24.x.
> 1. Encuentra en el repo dónde se fija el runtime: el CDK de EvzlaStack, el constructor de OpenNext/Next.js que genera las funciones Site* (puede fijarlo la librería y no tu código) y la función propia PurgeSearchLogFunction. Revisa también .nvmrc, engines y la versión de Node de la CI, para que local, CI y Lambda queden en la misma versión mayor.
> 2. Si el runtime lo fija una dependencia, revisa si una versión nueva soporta Node 24 o si se puede sobrescribir por props, y propone la opción antes de subir la versión mayor de la librería.
> 3. Cambia a Node 24, corre build, tests y cdk synth, y verifica en el template sintetizado que ninguna función quede en nodejs22.x.
> 4. cdk diff contra producción, solo lectura. Muéstrale el diff a Jorge y frena: el deploy lo aprueba él.
> 5. Después del deploy: aws lambda list-functions --region sa-east-1 --query "Functions[?Runtime=='nodejs22.x'].FunctionName" tiene que devolver vacío. Smoke del sitio: la home, una búsqueda, una imagen y la revalidación.
