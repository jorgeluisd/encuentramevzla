"use client";

import { useEffect, useRef, useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import type { HospitalPatientListItem, PatientStatus } from "@evzla/core";
import {
  cargarPacienteManualAction,
  dictarPacienteAction,
  editarPacienteAction,
} from "@/lib/actions/voz";
import { subirExcelAction } from "@/lib/actions/ingesta";
import { stageExcelUpload } from "@/lib/upload/stage-excel-upload";
import { ExcelUploadField } from "@/components/excel-upload-field";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardBody, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { cn } from "@/lib/utils";

interface HospitalRef {
  id: string;
  name: string;
}

interface Props {
  isScoped: boolean;
  hospitals: HospitalRef[];
  activeHospitalId: string | null;
  activeHospitalName: string | null;
  items: HospitalPatientListItem[];
  total: number;
  page: number;
  pageSize: number;
  search: string;
}

const UNCONFIRMED =
  "Se cortó la conexión y no sabemos si se guardó. Revisa la lista antes de intentar de nuevo.";

const STATUS_LABELS: Record<PatientStatus, string> = {
  admitted: "Ingresado",
  transferred: "Trasladado",
  discharged: "De alta",
  located: "Localizado",
  deceased: "Fallecido",
};

const STATUS_ORDER: PatientStatus[] = [
  "admitted",
  "transferred",
  "discharged",
  "located",
  "deceased",
];

// Al CREAR, la ingesta solo persiste ingresado/fallecido (ParsedPatientRow solo lleva `deceased`);
// los demás estados (traslado/alta/localizado) son cambios de ciclo de vida que se hacen al EDITAR.
const CREATE_STATUS_ORDER: PatientStatus[] = ["admitted", "deceased"];

// Campos del panel compartido (dictado / manual / edición).
interface PanelFields {
  fullName: string;
  documentNumber: string;
  age: string;
  phone: string;
  address: string;
  clinicalNotes: string;
  status: PatientStatus;
  deceased: boolean;
}

const emptyFields = (): PanelFields => ({
  fullName: "",
  documentNumber: "",
  age: "",
  phone: "",
  address: "",
  clinicalNotes: "",
  status: "admitted",
  deceased: false,
});

type PanelMode =
  | { kind: "closed" }
  | { kind: "create"; transcript: string | null; fields: PanelFields }
  | { kind: "edit"; patientId: string; fields: PanelFields };

const fieldClass =
  "w-full rounded-[var(--radius-control)] border border-border bg-bg px-4 py-3 text-text " +
  "focus-visible:border-primary focus-visible:ring-2 focus-visible:ring-primary/30 focus-visible:outline-none";

export function CargarClient({
  isScoped,
  hospitals,
  activeHospitalId,
  activeHospitalName,
  items,
  total,
  page,
  pageSize,
  search,
}: Props): React.ReactElement {
  const router = useRouter();
  // isPending: la navegación/refresh está en curso → mostramos skeleton en la lista
  // (loading.tsx no cubre cambios de searchParam como hospital/búsqueda/página).
  const [isPending, startTransition] = useTransition();
  const [panel, setPanel] = useState<PanelMode>({ kind: "closed" });
  // Cambia en cada apertura/relleno del panel para RE-MONTAR el form: los inputs usan
  // defaultValue, así que el dictado que llega después debe montar campos frescos.
  const [panelKey, setPanelKey] = useState(0);
  const [recording, setRecording] = useState(false);
  const [dictando, setDictando] = useState(false);
  const [aviso, setAviso] = useState<{ tipo: "ok" | "error"; texto: string } | null>(null);
  const [guardando, setGuardando] = useState(false);

  const mediaRef = useRef<MediaRecorder | null>(null);
  const chunksRef = useRef<Blob[]>([]);
  // Al abrir el panel (manual/dictado/edición) llevamos la vista al formulario: en móvil
  // el cambio queda fuera de pantalla y no se percibe.
  const panelRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (panel.kind !== "closed") {
      panelRef.current?.scrollIntoView({ behavior: "smooth", block: "start" });
    }
    // panelKey cambia en cada apertura/relleno → re-dispara el scroll.
  }, [panelKey, panel.kind]);

  // Abre/rellena el panel forzando re-montaje del form (defaultValue).
  function showPanel(next: Exclude<PanelMode, { kind: "closed" }>): void {
    setPanel(next);
    setPanelKey((k) => k + 1);
  }

  const sinHospital = activeHospitalId === null;
  const [busqueda, setBusqueda] = useState(search);
  const totalPages = Math.max(1, Math.ceil(total / pageSize));

  // URL de la lista preservando hospital (global) + búsqueda + página.
  function listUrl(next: { q?: string; page?: number }): string {
    const params = new URLSearchParams();
    if (!isScoped && activeHospitalId) params.set("hospitalId", activeHospitalId);
    const q = next.q !== undefined ? next.q : search;
    if (q) params.set("q", q);
    const p = next.page ?? 1;
    if (p > 1) params.set("page", String(p));
    const qs = params.toString();
    return qs ? `/admin/cargar?${qs}` : "/admin/cargar";
  }

  function irA(url: string): void {
    startTransition(() => router.push(url));
  }

  function onBuscar(e: React.FormEvent<HTMLFormElement>): void {
    e.preventDefault();
    irA(listUrl({ q: busqueda.trim(), page: 1 }));
  }

  // --- Grabación por voz (MediaRecorder). El audio NO se persiste; se manda a STT y se descarta.
  async function iniciarGrabacion(): Promise<void> {
    setAviso(null);
    try {
      // Constraints explícitas: homogeneízan la captura entre dispositivos (la app instalada
      // capturaba distinto al navegador). noiseSuppression OFF preserva las fricativas (s/f/jh)
      // que definen los nombres propios; mono + AGC para nivel parejo.
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          channelCount: 1,
          echoCancellation: true,
          noiseSuppression: false,
          autoGainControl: true,
        },
      });
      // Voz en Opus a 64 kbps: sigue liviano en redes lentas, pero recupera las consonantes
      // que 32 kbps aplastaba. Feature-detect: iOS/Safari no graba webm → códec por defecto.
      const opts: MediaRecorderOptions = { audioBitsPerSecond: 64_000 };
      if (MediaRecorder.isTypeSupported("audio/webm;codecs=opus")) {
        opts.mimeType = "audio/webm;codecs=opus";
      }
      const mr = new MediaRecorder(stream, opts);
      chunksRef.current = [];
      mr.ondataavailable = (e) => {
        if (e.data.size > 0) chunksRef.current.push(e.data);
      };
      mr.onstop = async () => {
        stream.getTracks().forEach((t) => t.stop());
        const blob = new Blob(chunksRef.current, { type: mr.mimeType || "audio/webm" });
        await procesarAudio(blob);
      };
      mr.start();
      mediaRef.current = mr;
      setRecording(true);
      // Despliega el formulario ya: la persona ve los campos mientras habla; el dictado
      // los rellenará al terminar. Si ya venía editando/creando, no lo pisa.
      if (panel.kind === "closed") {
        showPanel({ kind: "create", transcript: null, fields: emptyFields() });
      }
    } catch {
      setAviso({ tipo: "error", texto: "No se pudo acceder al micrófono." });
    }
  }

  function detenerGrabacion(): void {
    mediaRef.current?.stop();
    setRecording(false);
  }

  async function procesarAudio(blob: Blob): Promise<void> {
    setDictando(true);
    setAviso(null);
    try {
      const fd = new FormData();
      fd.append("audio", blob, "dictado.webm");
      const res = await dictarPacienteAction(fd);
      if (!res.ok || !res.borrador) {
        setAviso({ tipo: "error", texto: res.mensaje ?? "No se pudo procesar el dictado." });
        return;
      }
      const b = res.borrador;
      showPanel({
        kind: "create",
        transcript: res.transcript ?? null,
        fields: {
          fullName: b.fullName ?? "",
          documentNumber: b.documentNumber ?? "",
          age: b.age != null ? String(b.age) : "",
          phone: b.phone ?? "",
          address: b.address ?? "",
          clinicalNotes: b.clinicalNotes ?? "",
          status: b.deceased ? "deceased" : "admitted",
          deceased: b.deceased,
        },
      });
    } catch {
      setAviso({ tipo: "error", texto: "Se cortó la conexión. Intenta grabar de nuevo." });
    } finally {
      setDictando(false);
    }
  }

  function abrirManual(): void {
    setAviso(null);
    showPanel({ kind: "create", transcript: null, fields: emptyFields() });
  }

  function abrirEdicion(item: HospitalPatientListItem): void {
    setAviso(null);
    showPanel({
      kind: "edit",
      patientId: item.patientId,
      fields: {
        fullName: item.fullName ?? "",
        documentNumber: item.documentNumber ?? "",
        age: item.age != null ? String(item.age) : "",
        phone: item.phone ?? "",
        address: item.address ?? "",
        clinicalNotes: item.clinicalNotes ?? "",
        status: item.status,
        deceased: item.status === "deceased",
      },
    });
  }

  async function guardarPanel(e: React.FormEvent<HTMLFormElement>): Promise<void> {
    e.preventDefault();
    if (panel.kind === "closed") return;
    const fd = new FormData(e.currentTarget);

    setGuardando(true);
    setAviso(null);
    try {
      if (panel.kind === "edit") {
        fd.set("patientId", panel.patientId);
        const res = await editarPacienteAction({ ok: false }, fd);
        if (!res.ok) {
          setAviso({ tipo: "error", texto: res.mensaje ?? "No se pudo editar." });
          return;
        }
        setAviso({ tipo: "ok", texto: "Cambios guardados." });
      } else {
        if (activeHospitalId) fd.set("hospitalId", activeHospitalId);
        if (panel.transcript) fd.set("transcript", panel.transcript);
        const res = await cargarPacienteManualAction({ ok: false }, fd);
        if (!res.ok) {
          setAviso({ tipo: "error", texto: res.mensaje ?? "No se pudo guardar." });
          return;
        }
        setAviso({ tipo: "ok", texto: "Paciente cargado." });
      }
      setPanel({ kind: "closed" });
      startTransition(() => router.refresh()); // refresca la lista en vivo (con skeleton)
    } catch {
      setAviso({ tipo: "error", texto: UNCONFIRMED });
    } finally {
      setGuardando(false);
    }
  }

  async function subirExcel(e: React.FormEvent<HTMLFormElement>): Promise<void> {
    e.preventDefault();
    const fd = new FormData(e.currentTarget);
    setGuardando(true);
    setAviso(null);
    try {
      const staged = await stageExcelUpload(fd);
      const res =
        staged instanceof FormData
          ? await subirExcelAction({ ok: false }, staged)
          : { ok: false, mensaje: staged.error, resumen: undefined };
      if (!res.ok) {
        setAviso({ tipo: "error", texto: res.mensaje ?? "No se pudo subir el archivo." });
        return;
      }
      const r = res.resumen;
      setAviso({
        tipo: "ok",
        texto: r
          ? `Excel procesado: ${r.newPatients} nuevos, ${r.mergedPatients} fusionados.`
          : "Excel procesado.",
      });
      router.refresh();
    } catch {
      setAviso({ tipo: "error", texto: UNCONFIRMED });
    } finally {
      setGuardando(false);
    }
  }

  const exportHref = activeHospitalId
    ? isScoped
      ? "/admin/export"
      : `/admin/export?hospitalId=${activeHospitalId}`
    : null;

  return (
    <div className="space-y-6">
      {/* Cabecera: hospital fijo (acotado) o selector (global) + contador. */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <h1 className="text-xl font-semibold text-text">Cargar pacientes</h1>
          {isScoped ? (
            <Badge variant="primary">{activeHospitalName ?? "Tu hospital"}</Badge>
          ) : (
            <select
              // Celu: full width (baja bajo el título); desktop: auto acotado. Evita que un
              // nombre de hospital largo estire el select y lo saque del box (w-auto ~= contenido).
              className={cn(fieldClass, "h-[44px] w-full max-w-full py-0 sm:w-auto sm:max-w-xs")}
              value={activeHospitalId ?? ""}
              onChange={(ev) => {
                const id = ev.target.value;
                irA(id ? `/admin/cargar?hospitalId=${id}` : "/admin/cargar");
              }}
            >
              <option value="">Elige un hospital…</option>
              {hospitals.map((h) => (
                <option key={h.id} value={h.id}>
                  {h.name}
                </option>
              ))}
            </select>
          )}
          <Badge variant="muted">{total} en la lista</Badge>
        </div>
        {exportHref && (
          <a href={exportHref} download>
            <Button variant="outline">Descargar mi Excel</Button>
          </a>
        )}
      </div>

      {aviso && (
        <Card className={aviso.tipo === "error" ? "border-danger/30 bg-danger/5" : "border-success/30 bg-success/5"}>
          <CardBody className="py-3">
            <p className={cn("text-sm font-medium", aviso.tipo === "error" ? "text-danger" : "text-success")}>
              {aviso.texto}
            </p>
          </CardBody>
        </Card>
      )}

      {sinHospital && (
        <Card>
          <CardBody>
            <p className="text-sm text-text-2">Elige un hospital para empezar a cargar pacientes.</p>
          </CardBody>
        </Card>
      )}

      {!sinHospital && (
        <>
          {/* Acciones de captura. */}
          <div className="flex flex-wrap gap-3">
            {recording ? (
              <Button variant="danger" onClick={detenerGrabacion}>
                ⏹ Detener y transcribir
              </Button>
            ) : (
              <Button onClick={iniciarGrabacion} disabled={dictando}>
                {dictando ? "Transcribiendo…" : "🎤 Dictar"}
              </Button>
            )}
            <Button variant="outline" onClick={abrirManual} disabled={recording || dictando}>
              ✍️ Manual
            </Button>
          </div>

          {/* Aviso de privacidad: el audio va a un servicio externo y NO se guarda. */}
          <p className="text-xs text-text-3">
            Al dictar, el audio se envía a un servicio externo de transcripción y se descarta tras
            procesarlo. No se almacena la grabación. Avisa de esto al personal.
          </p>

          {/* Panel de confirmación compartido (dictado / manual / edición). */}
          {panel.kind !== "closed" && (
            <Card ref={panelRef} className="scroll-mt-4">
              <CardBody className="space-y-4">
                <CardTitle>
                  {panel.kind === "edit" ? "Editar paciente" : "Confirmar paciente"}
                </CardTitle>
                <form key={panelKey} onSubmit={guardarPanel} className="space-y-3">
                  <div className="grid gap-3 sm:grid-cols-2">
                    <label className="space-y-1">
                      <span className="text-sm text-text-2">Nombre y apellidos</span>
                      <Input name="fullName" defaultValue={panel.fields.fullName} />
                    </label>
                    <label className="space-y-1">
                      <span className="text-sm text-text-2">Cédula / ID</span>
                      <Input name="documentNumber" defaultValue={panel.fields.documentNumber} />
                    </label>
                    <label className="space-y-1">
                      <span className="text-sm text-text-2">Edad</span>
                      <Input name="age" inputMode="numeric" defaultValue={panel.fields.age} />
                    </label>
                    <label className="space-y-1">
                      <span className="text-sm text-text-2">Teléfono</span>
                      <Input name="phone" defaultValue={panel.fields.phone} />
                    </label>
                    <label className="space-y-1 sm:col-span-2">
                      <span className="text-sm text-text-2">Dirección</span>
                      <Input name="address" defaultValue={panel.fields.address} />
                    </label>
                    <label className="space-y-1 sm:col-span-2">
                      <span className="text-sm text-text-2">Notas clínicas / observaciones</span>
                      <textarea
                        name="clinicalNotes"
                        rows={3}
                        defaultValue={panel.fields.clinicalNotes}
                        className={fieldClass}
                      />
                    </label>
                    <label className="space-y-1 sm:col-span-2">
                      <span className="text-sm text-text-2">Estado</span>
                      <select name="status" defaultValue={panel.fields.status} className={fieldClass}>
                        {(panel.kind === "edit" ? STATUS_ORDER : CREATE_STATUS_ORDER).map((s) => (
                          <option key={s} value={s}>
                            {STATUS_LABELS[s]}
                          </option>
                        ))}
                      </select>
                    </label>
                  </div>
                  <div className="flex gap-3">
                    <Button type="submit" disabled={guardando}>
                      {guardando ? "Guardando…" : panel.kind === "edit" ? "Guardar cambios" : "Confirmar"}
                    </Button>
                    <Button type="button" variant="outline" onClick={() => setPanel({ kind: "closed" })}>
                      Cancelar
                    </Button>
                  </div>
                </form>
              </CardBody>
            </Card>
          )}

          {/* Subir Excel (la carga por archivo se integra aquí). */}
          <Card>
            <CardBody className="space-y-3">
              <CardTitle>Subir Excel</CardTitle>
              <form onSubmit={subirExcel} className="flex flex-col gap-3 sm:flex-row sm:items-center">
                {/* La carga por Excel desde Cargar va SOLO al hospital seleccionado (forzado). */}
                <input type="hidden" name="hospitalId" value={activeHospitalId ?? ""} />
                <ExcelUploadField name="archivo" required disabled={guardando} />
                <Button type="submit" variant="outline" disabled={guardando} className="w-full sm:w-auto">
                  Procesar archivo
                </Button>
              </form>
            </CardBody>
          </Card>

          {/* Lista en vivo de lo cargado por este hospital. */}
          <Card>
            <CardBody className="space-y-3">
              <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
                <CardTitle>Pacientes del hospital</CardTitle>
                <form onSubmit={onBuscar} className="flex w-full gap-2 sm:w-auto">
                  <input
                    type="search"
                    name="q"
                    value={busqueda}
                    onChange={(e) => setBusqueda(e.target.value)}
                    placeholder="Buscar por nombre o cédula"
                    className={cn(fieldClass, "h-[40px] py-0 sm:w-64")}
                  />
                  <Button type="submit" variant="outline" className="h-[40px]">
                    Buscar
                  </Button>
                </form>
              </div>
              {isPending ? (
                <ListaSkeleton />
              ) : total === 0 ? (
                <p className="text-sm text-text-3">
                  {search
                    ? `Sin resultados para «${search}».`
                    : "Todavía no hay pacientes cargados."}
                </p>
              ) : (
                <div className="overflow-x-auto">
                  <table className="w-full text-sm">
                    <thead>
                      <tr className="text-left text-text-3">
                        <th className="py-2 pr-4">Nombre</th>
                        <th className="py-2 pr-4">Cédula</th>
                        <th className="py-2 pr-4">Edad</th>
                        <th className="py-2 pr-4">Estado</th>
                        <th className="py-2" />
                      </tr>
                    </thead>
                    <tbody>
                      {items.map((it) => (
                        <tr key={it.patientId} className="border-t border-border">
                          <td className="py-2 pr-4 text-text">{it.fullName ?? "—"}</td>
                          <td className="py-2 pr-4 text-text-2">{it.documentNumber ?? "—"}</td>
                          <td className="py-2 pr-4 text-text-2">{it.age ?? "—"}</td>
                          <td className="py-2 pr-4">
                            <Badge variant={it.status === "deceased" ? "danger" : "muted"}>
                              {STATUS_LABELS[it.status]}
                            </Badge>
                          </td>
                          <td className="py-2 text-right">
                            <button
                              type="button"
                              onClick={() => abrirEdicion(it)}
                              className="font-medium text-primary hover:underline"
                            >
                              ✏️ Editar
                            </button>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
              {!isPending && totalPages > 1 && (
                <div className="flex items-center justify-between gap-3 pt-2 text-sm">
                  <span className="text-text-3">
                    Página {page} de {totalPages} · {total} pacientes
                  </span>
                  <div className="flex gap-2">
                    <Button
                      type="button"
                      variant="outline"
                      size="md"
                      disabled={page <= 1}
                      onClick={() => irA(listUrl({ page: page - 1 }))}
                    >
                      Anterior
                    </Button>
                    <Button
                      type="button"
                      variant="outline"
                      size="md"
                      disabled={page >= totalPages}
                      onClick={() => irA(listUrl({ page: page + 1 }))}
                    >
                      Siguiente
                    </Button>
                  </div>
                </div>
              )}
            </CardBody>
          </Card>
        </>
      )}
    </div>
  );
}

// Skeleton de la lista mientras se refresca (cambio de hospital / búsqueda / página / guardado).
function ListaSkeleton(): React.ReactElement {
  return (
    <div className="space-y-2" aria-busy="true" aria-label="Cargando pacientes">
      {Array.from({ length: 6 }).map((_, i) => (
        <div key={i} className="h-10 animate-pulse rounded-[var(--radius-control)] bg-surface" />
      ))}
    </div>
  );
}
