import type { Role, TeamMember } from "@evzla/core";
import { userMessage } from "@/lib/actions/user-message";
import { getSessionEmail } from "@/lib/auth/session";
import { resolveTeamMemberUseCase } from "@/lib/composition";

export type RequiredMember = { ok: true; member: TeamMember } | { ok: false; mensaje: string };

// Re-verifica sesión + rol en el servidor: las acciones no confían en el guard de la UI. No lanza,
// porque un error aquí dejaría al panel sin ningún aviso.
export async function requireMember(
  isAllowed: (role: Role) => boolean,
  deniedMessage: string,
): Promise<RequiredMember> {
  try {
    const email = await getSessionEmail();
    if (!email) return { ok: false, mensaje: "Sesión no válida. Vuelve a iniciar sesión." };
    const resolved = await resolveTeamMemberUseCase().execute(email);
    if (resolved.kind !== "authorized" || !isAllowed(resolved.member.role)) {
      return { ok: false, mensaje: deniedMessage };
    }
    return { ok: true, member: resolved.member };
  } catch (error) {
    return { ok: false, mensaje: userMessage(error, "No se pudo comprobar tu acceso. Intenta de nuevo.") };
  }
}
