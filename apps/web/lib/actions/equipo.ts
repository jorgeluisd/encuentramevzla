"use server";

import { revalidatePath } from "next/cache";
import {
  canManageHospitalTeam,
  EmailAlreadyMemberError,
  InvalidTeamInputError,
  isRole,
  TeamAdminForbiddenError,
  TeamMemberNotFoundError,
  type Role,
} from "@evzla/core";
import {
  hospitalDirectory,
  inviteTeamMemberUseCase,
  setTeamMemberAccessUseCase,
  welcomeMailer,
} from "@/lib/composition";
import { userMessage } from "@/lib/actions/user-message";
import { requireMember } from "@/lib/auth/require-member";
import { safeErrorTag } from "@/lib/infrastructure/safe-error";

export interface EstadoEquipo {
  ok: boolean;
  mensaje?: string;
}

const str = (formData: FormData, name: string): string | null => {
  const v = formData.get(name);
  if (typeof v !== "string") return null;
  const t = v.trim();
  return t === "" ? null : t;
};

const requireManager = () =>
  requireMember(canManageHospitalTeam, "No tienes permiso para gestionar el equipo.");

function mapError(error: unknown): EstadoEquipo {
  if (error instanceof TeamAdminForbiddenError) {
    return { ok: false, mensaje: "No tienes permiso para esta acción." };
  }
  if (error instanceof EmailAlreadyMemberError) {
    return { ok: false, mensaje: "Ese correo ya pertenece al equipo." };
  }
  if (error instanceof TeamMemberNotFoundError) {
    return { ok: false, mensaje: "El miembro ya no existe." };
  }
  if (error instanceof InvalidTeamInputError) {
    return { ok: false, mensaje: "Revisa los datos: correo válido y hospital cuando aplique." };
  }
  return { ok: false, mensaje: userMessage(error, "No se pudo completar.") };
}

// Envía el correo de bienvenida best-effort: un fallo NO revierte el alta (el miembro
// entra igual con su OTP). Resuelve el nombre del hospital como en la página de equipo.
async function sendWelcome(m: {
  email: string;
  role: Role;
  hospitalId: string | null;
}): Promise<void> {
  try {
    const hospitalName = m.hospitalId
      ? ((await hospitalDirectory().listActive()).find((h) => h.id === m.hospitalId)?.name ?? null)
      : null;
    await (await welcomeMailer()).sendWelcome({
      email: m.email,
      hospitalName,
      role: m.role,
      loginUrl: "https://encuentramevzla.com/admin/login",
      manualUrl: process.env.NEXT_PUBLIC_MANUAL_URL ?? null,
    });
  } catch (error) {
    console.error("[welcome-mailer] envío fallido:", safeErrorTag(error));
  }
}

export async function invitarMiembroAction(
  _prev: EstadoEquipo,
  formData: FormData,
): Promise<EstadoEquipo> {
  const auth = await requireManager();
  if (!auth.ok) return { ok: false, mensaje: auth.mensaje };
  const roleRaw = str(formData, "role");
  const role: Role = roleRaw && isRole(roleRaw) ? roleRaw : "uploader";
  try {
    const m = await inviteTeamMemberUseCase().execute({
      actor: { role: auth.member.role, hospitalId: auth.member.hospitalId },
      email: str(formData, "email") ?? "",
      role,
      hospitalId: str(formData, "hospitalId"),
    });
    await sendWelcome(m);
    revalidatePath("/admin/equipo");
    return {
      ok: true,
      mensaje: `${m.email} habilitado. Pídele que inicie sesión con su correo (código de acceso).`,
    };
  } catch (error) {
    return mapError(error);
  }
}

export async function setAccesoMiembroAction(
  _prev: EstadoEquipo,
  formData: FormData,
): Promise<EstadoEquipo> {
  const auth = await requireManager();
  if (!auth.ok) return { ok: false, mensaje: auth.mensaje };
  const memberId = str(formData, "memberId");
  if (!memberId) return { ok: false, mensaje: "Falta el miembro." };

  const activeRaw = str(formData, "active");
  const roleRaw = str(formData, "role");
  const changes: { role?: Role; active?: boolean; hospitalId?: string | null } = {};
  if (activeRaw !== null) changes.active = activeRaw === "true";
  if (roleRaw && isRole(roleRaw)) changes.role = roleRaw;
  // Solo si el form incluye el campo hospital (moderador): vacío = null (global).
  if (formData.has("hospitalId")) changes.hospitalId = str(formData, "hospitalId");

  try {
    await setTeamMemberAccessUseCase().execute({
      actor: { role: auth.member.role, hospitalId: auth.member.hospitalId },
      memberId,
      changes,
    });
    revalidatePath("/admin/equipo");
    return { ok: true, mensaje: "Acceso actualizado." };
  } catch (error) {
    return mapError(error);
  }
}
