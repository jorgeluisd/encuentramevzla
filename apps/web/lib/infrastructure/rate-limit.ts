import "server-only";

import { createHash } from "node:crypto";
import { and, count, eq, gt } from "drizzle-orm";
import { actionRateLog } from "@evzla/db";
import { appSecret } from "./app-secrets";
import { clientNetwork } from "./client-ip";
import { requestDb } from "./request-db";
import { safeErrorTag } from "./safe-error";

// Hash no reversible de la IP: nunca se guarda ni se mueve la IP en claro.
export async function hashIp(ip: string): Promise<string> {
  const salt = await appSecret("RATE_LIMIT_IP_SALT");
  return createHash("sha256").update(`${clientNetwork(ip)}${salt}`).digest("hex");
}

// Límite de tasa por (clientHash, action) en una ventana. Devuelve true si se permite
// (y registra el intento); false si se superó el límite. Falla ABIERTO ante error de DB
// (no bloquea a un usuario legítimo por un problema de infraestructura).
export async function allowAction(
  clientHash: string,
  action: string,
  limit: number,
  windowMs: number,
): Promise<boolean> {
  try {
    const db = requestDb("admin");
    const since = new Date(Date.now() - windowMs);
    const [row] = await db
      .select({ n: count() })
      .from(actionRateLog)
      .where(
        and(
          eq(actionRateLog.clientHash, clientHash),
          eq(actionRateLog.action, action),
          gt(actionRateLog.createdAt, since),
        ),
      );
    if ((row?.n ?? 0) >= limit) return false;
    await db.insert(actionRateLog).values({ clientHash, action });
    return true;
  } catch (error) {
    console.error("[rate-limit] fallo, se permite (fail-open):", safeErrorTag(error));
    return true;
  }
}
