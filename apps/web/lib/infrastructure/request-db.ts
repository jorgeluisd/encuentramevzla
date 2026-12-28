import "server-only";

import { after } from "next/server";
import { closeDbs, getDb, type DbRole } from "@evzla/db/client";

// Usos aún sin cerrar. En Lambda hay un pedido a la vez; en `next dev` puede haber varios
// y no se debe cerrar la conexión que otro está usando.
let openUses = 0;

async function release(): Promise<void> {
  openUses -= 1;
  if (openUses === 0) await closeDbs();
}

// Único acceso de la web a la base: `after` corre al terminar el pedido, también si falló, y
// OpenNext lo espera antes de que Lambda congele la copia.
export function requestDb(role: DbRole): ReturnType<typeof getDb> {
  after(release);
  openUses += 1;
  return getDb(role);
}
