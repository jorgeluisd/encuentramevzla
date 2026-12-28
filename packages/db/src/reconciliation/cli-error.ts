import { DuplicateSourceError, MissingColumnsError } from "@evzla/core";

const CODE = /^[A-Z0-9_]+$/;

// Texto de un error para la terminal de quien corre el CLI. Solo los errores escritos para esa persona
// conservan su mensaje: el de Drizzle lleva los parámetros; el de Postgres y el de Node, valores leídos.
export function describeCliError(error: unknown): string {
  if (error instanceof DuplicateSourceError || error instanceof MissingColumnsError) return error.message;
  if (!(error instanceof Error)) return "unknown";

  const source = (error.cause instanceof Error ? error.cause : error) as Error & Record<string, unknown>;
  const code = typeof source["code"] === "string" && CODE.test(source["code"]) ? source["code"] : null;
  const table = [source["schema_name"], source["table_name"]].filter(Boolean).join(".");
  const parts = [
    code ? `${error.name}:${code}` : error.name,
    table && `tabla=${table}`,
    source["column_name"] && `columna=${source["column_name"]}`,
    source["constraint_name"] && `restricción=${source["constraint_name"]}`,
  ].filter(Boolean);
  return `${parts.join(" ")} (detalle oculto: puede llevar datos de pacientes)`;
}
