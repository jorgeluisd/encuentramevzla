import { inspect } from "node:util";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { DatabaseQueryError, DatabaseUnavailableError } from "@/lib/infrastructure/database-unavailable-error";

const h = vi.hoisted(() => ({ member: vi.fn(), work: vi.fn(), email: vi.fn() }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("next/headers", () => ({ headers: vi.fn() }));
vi.mock("@/lib/infrastructure/rate-limit", () => ({ allowAction: vi.fn(), hashIp: vi.fn() }));
vi.mock("@/lib/auth/session", () => ({ getSessionEmail: h.email }));
vi.mock("@/lib/composition", () => {
  const useCase = () => ({ execute: h.work, ingestParsed: h.work });
  return {
    resolveTeamMemberUseCase: () => ({ execute: h.member }),
    ingestPatientListUseCase: useCase,
    editPatientUseCase: useCase,
    transcribePatientDictationUseCase: useCase,
    inviteTeamMemberUseCase: useCase,
    setTeamMemberAccessUseCase: useCase,
    createHospitalUseCase: useCase,
    updateHospitalUseCase: useCase,
    approveServiceUseCase: useCase,
    rejectServiceUseCase: useCase,
    takeDownServiceUseCase: useCase,
    dismissReportUseCase: useCase,
    regenerateManageLinkUseCase: useCase,
    uploadStore: () => null,
  };
});

import { invitarMiembroAction, setAccesoMiembroAction } from "./equipo";
import { actualizarHospitalAction, crearHospitalAction } from "./hospitales";
import { prepararSubidaExcelAction, subirExcelAction } from "./ingesta";
import {
  approveServiceAction,
  dismissReportAction,
  rejectServiceAction,
  resendManageLinkAction,
  takeDownServiceAction,
} from "./servicios";
import { cargarPacienteManualAction, dictarPacienteAction, editarPacienteAction } from "./voz";

const FIELDS = {
  hospitalId: "h1",
  fullName: "Persona Ficticia",
  patientId: "p1",
  memberId: "m1",
  id: "h1",
  serviceId: "s1",
  name: "Centro ficticio",
  email: "persona@example.org",
};

function form(): FormData {
  const fd = new FormData();
  for (const [key, value] of Object.entries(FIELDS)) fd.set(key, value);
  fd.set("archivo", new File(["x"], "a.xlsx"));
  fd.set("audio", new File(["x"], "a.webm", { type: "audio/webm" }));
  return fd;
}

const idle = { ok: false };
const actions: [string, () => Promise<unknown>][] = [
  ["subir Excel", () => subirExcelAction(idle, form())],
  ["dictar", () => dictarPacienteAction(form())],
  ["guardar paciente", () => cargarPacienteManualAction(idle, form())],
  ["editar paciente", () => editarPacienteAction(idle, form())],
  ["invitar", () => invitarMiembroAction(idle, form())],
  ["cambiar acceso", () => setAccesoMiembroAction(idle, form())],
  ["crear hospital", () => crearHospitalAction(idle, form())],
  ["actualizar hospital", () => actualizarHospitalAction(idle, form())],
  ["aprobar servicio", () => approveServiceAction(idle, form())],
  ["rechazar servicio", () => rejectServiceAction(idle, form())],
  ["dar de baja servicio", () => takeDownServiceAction(idle, form())],
  ["descartar reporte", () => dismissReportAction(idle, form())],
  ["reenviar enlace", () => resendManageLinkAction(idle, form())],
];

const busy = expect.stringContaining("sistema está ocupado");

beforeEach(() => {
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  h.email.mockResolvedValue("staff@example.org");
  h.member.mockResolvedValue({
    kind: "authorized",
    member: { id: "m1", email: "staff@example.org", role: "moderator", hospitalId: null, active: true },
  });
  h.work.mockReset();
});

describe("acciones del panel cuando falla la base", () => {
  it.each(actions)("%s: sin cupo al comprobar la membresía, avisa", async (_name, run) => {
    h.member.mockRejectedValue(new DatabaseUnavailableError());
    expect(await run()).toMatchObject({ ok: false, mensaje: busy });
    expect(h.work).not.toHaveBeenCalled();
  });

  it("preparar la subida: sin cupo, avisa", async () => {
    h.member.mockRejectedValue(new DatabaseUnavailableError());
    const state = await prepararSubidaExcelAction({ name: "a.xlsx", size: 1 });
    expect(state).toEqual({ mode: "error", mensaje: busy });
  });

  it.each(actions)("%s: sin cupo al ejecutar, avisa", async (_name, run) => {
    h.work.mockRejectedValue(new DatabaseUnavailableError());
    expect(await run()).toMatchObject({ ok: false, mensaje: busy });
  });

  it.each(actions)("%s: nunca muestra el mensaje del error", async (_name, run) => {
    for (const error of [new Error("params: Persona Ficticia"), new DatabaseQueryError()]) {
      h.work.mockRejectedValue(error);
      const state = await run();
      expect(state).toMatchObject({ ok: false, mensaje: expect.stringMatching(/\S/) });
      expect(inspect(state)).not.toContain(error.message);
    }
  });
});
