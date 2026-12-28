import { DrizzleQueryError } from "drizzle-orm/errors";
import { DatabaseQueryError, DatabaseUnavailableError } from "./database-unavailable-error";
import { safeErrorTag } from "./safe-error";

// 08: conexión · 53: sin recursos o cupo · 57P: servidor apagándose. El resto son de postgres.js y de red.
const UNAVAILABLE =
  /^(08...|53...|57P..|CONNECT_TIMEOUT|CONNECTION_(CLOSED|ENDED|DESTROYED)|ECONN(REFUSED|RESET)|ETIMEDOUT|ENOTFOUND)$/;

function codeOf(error: unknown): string {
  const { code } = (error ?? {}) as { code?: unknown };
  return typeof code === "string" ? code : "";
}

function toSafeError(error: unknown): unknown {
  const cause = error instanceof DrizzleQueryError ? error.cause : error;
  const unavailable = UNAVAILABLE.test(codeOf(cause));
  const fromDatabase =
    unavailable || error instanceof DrizzleQueryError || (error as Error | null)?.name === "PostgresError";
  if (!fromDatabase) return error;
  console.error("[db] query error:", safeErrorTag(error));
  return unavailable ? new DatabaseUnavailableError() : new DatabaseQueryError();
}

// Envuelve un adaptador para que ningún error de base salga con la consulta o sus parámetros.
// Los errores de dominio pasan intactos.
export function guardDb<T extends object>(adapter: T): T {
  return new Proxy(adapter, {
    get(target, property) {
      const member: unknown = Reflect.get(target, property, target);
      if (typeof member !== "function") return member;
      return async (...args: unknown[]) => {
        try {
          return await member.apply(target, args);
        } catch (error) {
          throw toSafeError(error);
        }
      };
    },
  });
}
