import { DatabaseQueryError, DatabaseUnavailableError } from "@/lib/infrastructure/database-unavailable-error";
import { safeErrorTag } from "@/lib/infrastructure/safe-error";

const BUSY = "El sistema está ocupado en este momento. Espera un minuto e intenta de nuevo.";

// Texto para la pantalla. Nunca `error.message`: puede traer datos de pacientes.
export function userMessage(error: unknown, fallback: string): string {
  if (error instanceof DatabaseUnavailableError) return BUSY;
  if (!(error instanceof DatabaseQueryError)) console.error("[action] error:", safeErrorTag(error));
  return fallback;
}
