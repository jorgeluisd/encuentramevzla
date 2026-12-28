# 0035 deps-vite-unzipper

Nivel: **bugfix**. `pnpm audit --audit-level=high` falla en `develop` por dos dependencias de desarrollo y bloquea la CI.

## Explore

- `vite` 7.3.7: crítico, GHSA-p4f5-76q4-ffq7, corregido en 7.3.8.
- `unzipper` 0.10.14 (vía `exceljs` 4.4.0): alto, GHSA-2756-j7rr-9464, corregido en 0.12.5. `exceljs` pide `^0.10.11`,
  así que 0.12.5 queda fuera de su rango y necesita un override.
- `exceljs` usa `unzipper` solo en `stream.xlsx.WorkbookReader`. `xlsx.readFile`, `xlsx.load` y la escritura no lo
  tocan. En el repo, `exceljs` solo lo usa `packages/db/scripts/make-intake-template.mjs`, y solo para escribir.

## Specs

- **S1** `pnpm audit --audit-level=high` sale 0.
- **S2** Toda versión que entra al lockfile, directa o indirecta, tiene al menos 72 h de publicada.
- **S3** `exceljs` lee y escribe igual con `unzipper` 0.12.5 que con 0.10.14.

## Verificación

- **S1**: exit 0 (10 moderate).
- **S2**: entran `vite` 7.3.8, `unzipper` 0.12.5, `bluebird` 3.7.2, `fs-extra` 11.3.1, `jsonfile` 6.2.1, `node-int64`
  0.4.0 y `universalify` 2.0.1. La más reciente es del 2026-11-09. Ninguna tiene scripts de instalación.
- **S3**, sin datos de pacientes:
  - El generador de la plantilla, contra una base local con centros inventados, produce las 18 partes del archivo
    idénticas byte a byte.
  - Lectura normal idéntica en 18 archivos: la plantilla versionada, archivos de `exceljs` (hasta 30.000 filas) y de
    SheetJS, y sus copias con el orden interno que usa Excel.
  - Lector por streaming: idéntico en las 12 copias con el orden de Excel. Con otros órdenes, `exceljs` 4.4.0 falla de
    forma intermitente con ambas versiones de `unzipper` (`Cannot read properties of undefined (reading 'sheets')`),
    porque lee una hoja antes que `workbook.xml`. La frecuencia cambia: plantilla 1/30 → 4/30 lecturas correctas,
    SheetJS sin comprimir 24/30 → 0/30, plantilla reescrita por `exceljs` 0/30 → 17/30.
  - Un archivo truncado deja colgado al lector por streaming con ambas versiones.

El repo no usa el lector por streaming. No conviene empezar a usarlo con `exceljs` 4.4.0.
