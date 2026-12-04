import { useEffect, useMemo, useState } from "react";
import { ChevronDown, ChevronRight, Phone } from "lucide-react";
import { supabase } from "../../lib/supabase";
import { today } from "../../lib/format";
import { useAuth } from "../../auth/AuthContext";
import {
  CALIFICACIONES,
  ESTADOS_CASO,
  LISTAS_FIDELIZACION,
  MEDIOS_CONTACTO,
  PLAZO_DIAS,
  VENTANA_DIAS,
  RESULTADO_NO_CONTESTO,
  RESULTADOS_CONTACTO,
  RESULTADO_EN_CONSULTA,
  type TipoFidelizacion,
} from "../../lib/fidelizacion";

interface Caso {
  id: string;
  tipo: TipoFidelizacion;
  fecha_atencion: string;
  fecha_limite: string;
  detalle: string | null;
  estado: string;
  proximo_contacto: string | null;
  fecha_consulta: string | null;
  fecha_cita: string | null;
  asistio_fecha: string | null;
  // Reabierto porque no asistió a la cita del `reabierto_desde`: el plazo se
  // vuelve a contar desde esa fecha.
  reabierto_desde: string | null;
  inasistencias: number;
  cerrado_en: string | null;
  cerrado_por_nombre: string | null;
  motivo_descarte: string | null;
  borrador: Partial<FormContacto> | null;
  pacientes: { nombre: string; telefono: string | null } | null;
  doctoras: { nombre: string } | null;
}

interface Contacto {
  id: string;
  fecha_contacto: string;
  medio: string | null;
  llamo: boolean;
  b2chat: boolean;
  fecha_consulta: string | null;
  fecha_cita: string | null;
  ya_tenia_cita: boolean;
  observacion: string | null;
  resultado: string;
  proximo_contacto: string | null;
  seguimiento_tratamiento: string | null;
  calificacion_servicio: string | null;
  registrado_por_nombre: string | null;
  created_at: string;
}

// Dos pasos, como en Recuperación de pacientes: 1) llamada; 2) si no contestó,
// B2Chat. Los dos pueden quedar en el mismo registro. En Seguimiento de
// procedimientos, además, el seguimiento puede quedar para la consulta.
interface FormContacto {
  llamo: boolean;
  b2chat: boolean;
  observacion: string;
  resultado: string;
  proximoContacto: string;
  enConsulta: boolean;
  fechaConsulta: string;
  fechaCita: string;
  // Presupuestos y Sedación: el paciente ya tiene cita agendada (cierra el caso).
  yaTieneCita: boolean;
  // Solo Seguimiento de procedimientos: cómo le fue con el tratamiento y
  // cómo calificó el servicio recibido.
  seguimientoTratamiento: string;
  calificacionServicio: string;
}

/** Listas con la casilla "Ya tiene cita agendada". */
const LISTAS_CON_YA_TIENE_CITA: TipoFidelizacion[] = ["presupuesto", "sedacion", "primera_vez", "radiografia"];

const FORM_VACIO: FormContacto = {
  llamo: false,
  b2chat: false,
  observacion: "",
  resultado: "",
  proximoContacto: "",
  enConsulta: false,
  fechaConsulta: "",
  fechaCita: "",
  yaTieneCita: false,
  seguimientoTratamiento: "",
  calificacionServicio: "",
};

function fechaCorta(d: string): string {
  return new Date(`${d}T12:00:00`).toLocaleDateString("es-CO", { day: "numeric", month: "short" });
}

/** "Llamada + B2Chat" para los registros nuevos; el medio único para los anteriores. */
function pasosDe(k: Contacto): string {
  const pasos = [k.llamo && "Llamada", k.b2chat && "B2Chat (no contestó la llamada)"].filter(Boolean);
  if (pasos.length > 0) return pasos.join(" + ");
  if (k.ya_tenia_cita) return "Sin llamada";
  return MEDIOS_CONTACTO.find((m) => m.value === k.medio)?.label ?? k.medio ?? "Sin llamada";
}

function diasEntre(desde: string, hasta: string): number {
  return Math.round((new Date(`${hasta}T00:00:00`).getTime() - new Date(`${desde}T00:00:00`).getTime()) / 86400000);
}

/** Semáforo del plazo de una semana para el primer contacto. */
function semaforo(c: Caso, hoy: string): { texto: string; clase: string } | null {
  if (ESTADOS_CASO[c.estado]?.cerrado) return null;
  if (c.estado === "en_proceso") {
    if (!c.proximo_contacto) return { texto: "Contactado — sin compromiso", clase: "bg-sky-50 text-sky-700" };
    const d = diasEntre(hoy, c.proximo_contacto);
    if (d < 0) return { texto: `Compromiso vencido (${c.proximo_contacto})`, clase: "bg-red-100 text-red-700" };
    if (d === 0) return { texto: "Compromiso: hoy", clase: "bg-amber-100 text-amber-800" };
    return { texto: `Compromiso: ${c.proximo_contacto}`, clase: "bg-sky-50 text-sky-700" };
  }
  // Verde mientras quedan más de 2 días del plazo, amarillo en los últimos
  // días, rojo vencido (7 días: verde 0-4, amarillo 5-7; 15 días: verde
  // 0-12, amarillo 13-15).
  const plazo = PLAZO_DIAS[c.tipo];
  const dias = diasEntre(c.reabierto_desde ?? c.fecha_atencion, hoy);
  if (dias > plazo) return { texto: `Vencido — ${dias} días sin contacto`, clase: "bg-red-100 text-red-700" };
  if (c.tipo === "seguimiento_procedimiento") {
    // Se llama justo el día 8 después del procedimiento.
    if (dias === plazo) return { texto: `Día ${plazo}: llamar hoy`, clase: "bg-amber-100 text-amber-800" };
    return { texto: `Día ${dias} — llamar el día ${plazo} (${fechaCorta(c.fecha_limite)})`, clase: "bg-gray-100 text-gray-600" };
  }
  if (dias >= plazo - VENTANA_DIAS[c.tipo]) return { texto: `Día ${dias} de ${plazo}`, clase: "bg-amber-100 text-amber-800" };
  return { texto: `Día ${dias} de ${plazo}`, clase: "bg-emerald-50 text-emerald-700" };
}

/** ¿Es urgente hoy? Sin contacto y en amarillo o rojo (últimos 3 días del
 *  plazo o vencido), o ya contactado con compromiso de llamar hoy o antes.
 *  Igual que fn_fidelizacion_pendientes() en la base de datos. */
function esParaHoy(c: Caso, hoy: string): boolean {
  if (c.estado === "pendiente")
    return diasEntre(c.reabierto_desde ?? c.fecha_atencion, hoy) >= PLAZO_DIAS[c.tipo] - VENTANA_DIAS[c.tipo];
  if (c.estado === "en_proceso") return !!c.proximo_contacto && c.proximo_contacto <= hoy;
  return false;
}

export function FidelizacionLista({ sedeId, tipo, onCambio }: { sedeId: string; tipo: TipoFidelizacion; onCambio: () => void }) {
  const { perfil } = useAuth();
  const hoy = today();
  const lista = LISTAS_FIDELIZACION.find((l) => l.tipo === tipo)!;
  const [casos, setCasos] = useState<Caso[]>([]);
  const [cargando, setCargando] = useState(true);
  const [filtro, setFiltro] = useState<"hoy" | "abiertos" | "vencidos" | "no_asistio" | "descartados" | "cerrados" | "todos">("abiertos");
  const [busqueda, setBusqueda] = useState("");
  const [abiertos, setAbiertos] = useState<Record<string, boolean>>({});
  const [contactos, setContactos] = useState<Record<string, Contacto[]>>({});
  // Lo escrito en cada paciente queda como borrador en su propio caso (en la
  // base de datos, no en el navegador) hasta que se guarda — así no se
  // pierde al cambiar de equipo ni se mezcla entre personas distintas.
  const [forms, setForms] = useState<Record<string, FormContacto>>({});
  // Resultado visible del último guardado de borrador de cada caso — antes
  // se guardaba "a ciegas" (sin mostrar si falló) y si la escritura fallaba
  // (ej. problema de red) la persona nunca se enteraba de que no quedó.
  const [estadoBorrador, setEstadoBorrador] = useState<Record<string, "guardando" | "guardado" | "error">>({});
  const [guardandoId, setGuardandoId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [descartandoId, setDescartandoId] = useState<string | null>(null);
  const [motivoDescarte, setMotivoDescarte] = useState("");

  async function cargar() {
    setCargando(true);
    const { data } = await supabase
      .from("fidelizacion_casos")
      .select(
        "id, tipo, fecha_atencion, fecha_limite, detalle, estado, proximo_contacto, fecha_consulta, fecha_cita, asistio_fecha, reabierto_desde, inasistencias, cerrado_en, cerrado_por_nombre, motivo_descarte, borrador, pacientes(nombre, telefono), doctoras(nombre)",
      )
      .eq("sede_id", sedeId)
      .eq("tipo", tipo)
      .order("fecha_atencion", { ascending: true });
    const filas = (data as unknown as Caso[]) ?? [];
    setCasos(filas);
    setForms((prev) => {
      const next = { ...prev };
      for (const c of filas) {
        if (c.borrador && !next[c.id]) next[c.id] = { ...FORM_VACIO, ...c.borrador };
      }
      return next;
    });
    setCargando(false);
  }

  useEffect(() => {
    cargar();
    setAbiertos({});
    setContactos({});
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sedeId, tipo]);

  async function cargarContactos(id: string) {
    const { data } = await supabase
      .from("fidelizacion_seguimientos")
      .select(
        "id, fecha_contacto, medio, llamo, b2chat, fecha_consulta, fecha_cita, ya_tenia_cita, observacion, resultado, proximo_contacto, seguimiento_tratamiento, calificacion_servicio, registrado_por_nombre, created_at",
      )
      .eq("caso_id", id)
      .order("created_at", { ascending: false });
    setContactos((prev) => ({ ...prev, [id]: (data as Contacto[]) ?? [] }));
  }

  function tieneBorrador(id: string): boolean {
    const f = forms[id];
    if (!f) return false;
    return (Object.keys(FORM_VACIO) as (keyof FormContacto)[]).some((k) => f[k] !== FORM_VACIO[k]);
  }

  function alternar(id: string) {
    const abrir = !abiertos[id];
    if (!abrir && tieneBorrador(id)) {
      const caso = casos.find((x) => x.id === id);
      if (caso && window.confirm(`Tienes un contacto sin guardar de ${caso.pacientes?.nombre ?? "este paciente"}. ¿Guardarlo ahora?`)) {
        registrar(caso);
        return;
      }
      // Si no lo guarda, el borrador se conserva para cuando vuelva a abrirlo.
    }
    setAbiertos((prev) => ({ ...prev, [id]: abrir }));
    if (abrir && !contactos[id]) cargarContactos(id);
  }

  const formDe = (id: string) => forms[id] ?? FORM_VACIO;

  async function guardarBorrador(id: string, valor: FormContacto) {
    setEstadoBorrador((prev) => ({ ...prev, [id]: "guardando" }));
    const { error: err } = await supabase.from("fidelizacion_casos").update({ borrador: valor }).eq("id", id);
    setEstadoBorrador((prev) => ({ ...prev, [id]: err ? "error" : "guardado" }));
  }

  const actualizarForm = (id: string, cambios: Partial<FormContacto>) => {
    const siguiente = { ...formDe(id), ...cambios };
    setForms((prev) => ({ ...prev, [id]: siguiente }));
    // Se guarda de inmediato (no con retraso): un retraso se puede perder
    // si la persona sale de la pantalla antes de que se cumpla. Además del
    // guardado automático, hay un botón "Guardar progreso" para confirmarlo
    // a la vista en cualquier momento.
    guardarBorrador(id, siguiente);
  };

  async function registrar(c: Caso) {
    const f = formDe(c.id);
    if (f.yaTieneCita) {
      if (!f.fechaCita) {
        setError("Pon la fecha en la que viene el paciente.");
        return;
      }
    } else if (f.enConsulta) {
      if (!f.fechaConsulta) {
        setError("Pon la fecha de la consulta en la que se hará el seguimiento.");
        return;
      }
    } else {
      if (!f.llamo) {
        setError("Marca el paso 1: la llamada. Si no contestó, marca también B2Chat.");
        return;
      }
      if (!f.resultado) {
        setError("Elige el resultado del contacto.");
        return;
      }
      if (f.resultado === "agendo_cita" && !f.fechaCita) {
        setError("Pon la fecha de la cita que se agendó.");
        return;
      }
      if (f.resultado === "volver_a_contactar" && !f.proximoContacto) {
        setError('Con "Volver a contactar" pon la fecha en que te comprometiste a contactarlo.');
        return;
      }
    }
    setError(null);
    setGuardandoId(c.id);
    // Seguimiento de procedimientos: se guardan si se alcanzaron a diligenciar,
    // sin importar cuál haya sido el resultado del contacto (son opcionales).
    const aplicaCalificaciones = tipo === "seguimiento_procedimiento" && !f.yaTieneCita && !f.enConsulta;
    const { error: err } = await supabase.from("fidelizacion_seguimientos").insert({
      caso_id: c.id,
      sede_id: sedeId,
      llamo: f.llamo,
      b2chat: f.llamo && f.b2chat,
      observacion: f.observacion.trim() || null,
      resultado: f.yaTieneCita ? "agendo_cita" : f.enConsulta ? RESULTADO_EN_CONSULTA.value : f.resultado,
      proximo_contacto: f.yaTieneCita || f.enConsulta ? null : f.proximoContacto || null,
      fecha_consulta: !f.yaTieneCita && f.enConsulta ? f.fechaConsulta : null,
      fecha_cita: f.yaTieneCita || (!f.enConsulta && f.resultado === "agendo_cita") ? f.fechaCita : null,
      ya_tenia_cita: f.yaTieneCita,
      seguimiento_tratamiento: aplicaCalificaciones ? f.seguimientoTratamiento || null : null,
      calificacion_servicio: aplicaCalificaciones ? f.calificacionServicio || null : null,
      registrado_por: perfil?.id ?? null,
      registrado_por_nombre: perfil?.nombre ?? null,
    });
    setGuardandoId(null);
    if (err) {
      setError(`No se pudo registrar: ${err.message}`);
      return;
    }
    setForms((prev) => {
      const next = { ...prev };
      delete next[c.id];
      return next;
    });
    await supabase.from("fidelizacion_casos").update({ borrador: null }).eq("id", c.id);
    await Promise.all([cargar(), cargarContactos(c.id)]);
    onCambio();
  }

  async function descartar(c: Caso) {
    if (!motivoDescarte.trim()) {
      setError("Escribe el motivo del descarte.");
      return;
    }
    setError(null);
    setGuardandoId(c.id);
    const { error: err } = await supabase
      .from("fidelizacion_casos")
      .update({
        estado: "descartado",
        motivo_descarte: motivoDescarte.trim(),
        cerrado_en: new Date().toISOString(),
        cerrado_por: perfil?.id ?? null,
        cerrado_por_nombre: perfil?.nombre ?? null,
        borrador: null,
      })
      .eq("id", c.id);
    setGuardandoId(null);
    if (err) {
      setError(`No se pudo descartar: ${err.message}`);
      return;
    }
    setDescartandoId(null);
    setMotivoDescarte("");
    setForms((prev) => {
      const next = { ...prev };
      delete next[c.id];
      return next;
    });
    await cargar();
    onCambio();
  }

  const visibles = useMemo(() => {
    const q = busqueda.trim().toLowerCase();
    return casos.filter((c) => {
      const cerrado = ESTADOS_CASO[c.estado]?.cerrado;
      if (filtro === "hoy" && !esParaHoy(c, hoy)) return false;
      if (filtro === "abiertos" && cerrado) return false;
      if (filtro === "vencidos" && (cerrado || c.estado !== "pendiente" || c.fecha_limite >= hoy)) return false;
      if (filtro === "no_asistio" && c.estado !== "no_asistio") return false;
      if (filtro === "descartados" && c.estado !== "descartado") return false;
      if (filtro === "cerrados" && !cerrado) return false;
      if (q && !(c.pacientes?.nombre ?? "").toLowerCase().includes(q) && !(c.pacientes?.telefono ?? "").includes(q)) return false;
      return true;
    });
  }, [casos, filtro, busqueda, hoy]);

  const conteo = useMemo(
    () => ({
      hoy: casos.filter((c) => esParaHoy(c, hoy)).length,
      abiertos: casos.filter((c) => !ESTADOS_CASO[c.estado]?.cerrado).length,
      vencidos: casos.filter((c) => c.estado === "pendiente" && c.fecha_limite < hoy).length,
      no_asistio: casos.filter((c) => c.estado === "no_asistio").length,
      descartados: casos.filter((c) => c.estado === "descartado").length,
      cerrados: casos.filter((c) => ESTADOS_CASO[c.estado]?.cerrado).length,
    }),
    [casos, hoy],
  );

  const FILTROS: { value: typeof filtro; label: string }[] = [
    { value: "hoy", label: `Para hoy (${conteo.hoy})` },
    { value: "abiertos", label: `Abiertos (${conteo.abiertos})` },
    { value: "vencidos", label: `Vencidos (${conteo.vencidos})` },
    { value: "no_asistio", label: `No asistió (${conteo.no_asistio})` },
    { value: "descartados", label: `Descartados (${conteo.descartados})` },
    { value: "cerrados", label: `Cerrados (${conteo.cerrados})` },
    { value: "todos", label: "Todos" },
  ];

  return (
    <div className="space-y-3">
      <div className="bg-white rounded-xl border border-gray-200 p-4">
        <h1 className="text-lg font-semibold text-tinta">{lista.label}</h1>
        <p className="text-sm text-gray-500">{lista.descripcion} {tipo === "seguimiento_procedimiento"
            ? "Se llama el día 8 después del procedimiento. Si no contesta, queda para el día siguiente; si tampoco contesta, se cierra solo."
            : `Plazo máximo para el primer contacto: ${PLAZO_DIAS[tipo]} días desde la atención.`}</p>
        <div className="flex flex-wrap items-center gap-2 mt-3">
          {FILTROS.map((f) => (
            <button
              key={f.value}
              onClick={() => setFiltro(f.value)}
              className={`px-3 py-1.5 rounded-md text-xs font-medium border ${
                filtro === f.value ? "bg-[var(--acento)] text-white border-transparent" : "border-gray-200 text-gray-600"
              }`}
            >
              {f.label}
            </button>
          ))}
          <input
            value={busqueda}
            onChange={(e) => setBusqueda(e.target.value)}
            placeholder="Buscar paciente o teléfono"
            className="ml-auto rounded-lg border border-gray-300 px-3 py-1.5 text-sm"
          />
        </div>
      </div>

      {error && <p className="text-sm text-red-600">{error}</p>}

      {cargando ? (
        <p className="text-sm text-gray-400">Cargando…</p>
      ) : visibles.length === 0 ? (
        <p className="text-sm text-gray-400 bg-white rounded-xl border border-gray-200 p-4">
          {casos.length === 0
            ? "Todavía no hay pacientes en esta lista. Se agregan solos cuando Consultorio guarda la atención."
            : "No hay pacientes con este filtro."}
        </p>
      ) : (
        <div className="space-y-2">
          {visibles.map((c) => {
            const sem = semaforo(c, hoy);
            const est = ESTADOS_CASO[c.estado];
            const f = formDe(c.id);
            return (
              <div key={c.id} className="bg-white rounded-xl border border-gray-200">
                <button onClick={() => alternar(c.id)} className="w-full flex items-start gap-2 px-4 py-3 text-left">
                  {abiertos[c.id] ? <ChevronDown size={16} className="mt-1 shrink-0" /> : <ChevronRight size={16} className="mt-1 shrink-0" />}
                  <div className="flex-1 min-w-0">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-medium text-tinta">{c.pacientes?.nombre ?? "—"}</span>
                      {tieneBorrador(c.id) && (
                        <span className="text-xs font-medium px-2 py-0.5 rounded-full bg-amber-100 text-amber-800">✎ Contacto sin guardar</span>
                      )}
                      {c.pacientes?.telefono && (
                        <span className="inline-flex items-center gap-1 text-xs text-gray-500">
                          <Phone size={12} /> {c.pacientes.telefono}
                        </span>
                      )}
                      <span className={`text-xs font-medium px-2 py-0.5 rounded-full ${est?.color ?? ""}`}>{est?.label ?? c.estado}</span>
                      {sem && <span className={`text-xs font-medium px-2 py-0.5 rounded-full ${sem.clase}`}>{sem.texto}</span>}
                      {c.reabierto_desde && !ESTADOS_CASO[c.estado]?.cerrado && (
                        <span className="text-xs font-medium px-2 py-0.5 rounded-full bg-red-100 text-red-700">
                          No asistió a la cita del {fechaCorta(c.reabierto_desde)} — volver a contactar
                          {c.inasistencias > 1 ? ` (${c.inasistencias}ª vez)` : ""}
                        </span>
                      )}
                      {c.estado === "agendo_cita" &&
                        (c.asistio_fecha ? (
                          <span className="text-xs font-medium px-2 py-0.5 rounded-full bg-emerald-100 text-emerald-800">
                            Asistió el {fechaCorta(c.asistio_fecha)}
                          </span>
                        ) : c.fecha_cita && c.fecha_cita < hoy ? (
                          <span className="text-xs font-medium px-2 py-0.5 rounded-full bg-red-100 text-red-700">
                            No asistió (cita {fechaCorta(c.fecha_cita)})
                          </span>
                        ) : c.fecha_cita ? (
                          <span className="text-xs font-medium px-2 py-0.5 rounded-full bg-sky-50 text-sky-700">
                            Cita el {fechaCorta(c.fecha_cita)}
                          </span>
                        ) : null)}
                    </div>
                    <p className="text-xs text-gray-500 mt-0.5">
                      Atención {c.fecha_atencion} · {c.doctoras?.nombre ?? "—"}
                      {c.detalle ? ` · ${c.detalle}` : ""}
                      {c.estado === "seguimiento_en_consulta" && c.fecha_consulta ? ` · consulta el ${fechaCorta(c.fecha_consulta)}` : ""}
                      {c.estado === "descartado" && c.motivo_descarte ? ` · motivo: ${c.motivo_descarte}` : ""}
                      {est?.cerrado && c.cerrado_por_nombre ? ` · cerrado por ${c.cerrado_por_nombre}` : ""}
                    </p>
                  </div>
                </button>

                {abiertos[c.id] && (
                  <div className="border-t border-gray-100 px-4 py-3 space-y-3">
                    {!est?.cerrado && (
                      <div className="rounded-lg bg-gray-50 p-3 space-y-2">
                        <p className="text-xs font-semibold text-gray-500">Registrar contacto de hoy</p>
                        {LISTAS_CON_YA_TIENE_CITA.includes(tipo) && (
                          <div className="rounded-md border border-emerald-200 bg-emerald-50 px-3 py-2 space-y-1">
                            <label className="flex items-center gap-2 text-sm font-medium text-emerald-900">
                              <input
                                type="checkbox"
                                checked={f.yaTieneCita}
                                onChange={(e) => actualizarForm(c.id, { yaTieneCita: e.target.checked })}
                              />
                              📅 Ya tiene cita agendada
                            </label>
                            {f.yaTieneCita && (
                              <label className="flex flex-wrap items-center gap-2 text-xs text-emerald-900 pl-6">
                                Fecha en la que viene el paciente
                                <input
                                  type="date"
                                  value={f.fechaCita}
                                  onChange={(e) => actualizarForm(c.id, { fechaCita: e.target.value })}
                                  className="rounded-lg border border-gray-300 px-2 py-1 text-sm bg-white"
                                />
                                <span className="text-emerald-700">(cierra el caso; el sistema verifica si vino)</span>
                              </label>
                            )}
                          </div>
                        )}
                        {tipo === "seguimiento_procedimiento" && (
                          <div className="rounded-md border border-emerald-200 bg-emerald-50 px-3 py-2 space-y-1">
                            <label className="flex items-center gap-2 text-sm font-medium text-emerald-900">
                              <input
                                type="checkbox"
                                checked={f.enConsulta}
                                onChange={(e) => actualizarForm(c.id, { enConsulta: e.target.checked })}
                              />
                              El seguimiento será en consulta
                            </label>
                            {f.enConsulta && (
                              <label className="flex flex-wrap items-center gap-2 text-xs text-emerald-900 pl-6">
                                Fecha de la consulta del paciente
                                <input
                                  type="date"
                                  value={f.fechaConsulta}
                                  onChange={(e) => actualizarForm(c.id, { fechaConsulta: e.target.value })}
                                  className="rounded-lg border border-gray-300 px-2 py-1 text-sm bg-white"
                                />
                                <span className="text-emerald-700">(cierra el caso)</span>
                              </label>
                            )}
                          </div>
                        )}
                        {!f.yaTieneCita && (
                        <div className="space-y-1.5">
                          <label className="flex items-center gap-2 text-sm">
                            <input
                              type="checkbox"
                              checked={f.llamo}
                              onChange={(e) => actualizarForm(c.id, { llamo: e.target.checked, ...(e.target.checked ? {} : { b2chat: false }) })}
                            />
                            <span className="font-medium">1. Llamada</span>
                            {f.llamo && <span className="text-xs text-gray-500">— {fechaCorta(hoy)} (fecha automática)</span>}
                          </label>
                          <label className={`flex items-center gap-2 text-sm ${f.llamo ? "" : "opacity-50"}`}>
                            <input
                              type="checkbox"
                              disabled={!f.llamo}
                              checked={f.b2chat}
                              onChange={(e) => actualizarForm(c.id, { b2chat: e.target.checked })}
                            />
                            <span className="font-medium">2. B2Chat</span>
                            <span className="text-xs text-gray-500">— no contestó la llamada</span>
                          </label>
                        </div>
                        )}
                        {!f.enConsulta && !f.yaTieneCita && (
                          <div className="flex flex-wrap gap-2">
                            <select
                              value={f.resultado}
                              onChange={(e) => actualizarForm(c.id, { resultado: e.target.value })}
                              className="rounded-lg border border-gray-300 px-2 py-1.5 text-sm bg-white"
                            >
                              <option value="">Resultado…</option>
                              {RESULTADOS_CONTACTO.map((r) => (
                                <option key={r.value} value={r.value}>
                                  {r.label}
                                  {r.cierra ? " (cierra el caso)" : ""}
                                </option>
                              ))}
                              {tipo === "seguimiento_procedimiento" && (
                                <option value={RESULTADO_NO_CONTESTO.value}>{RESULTADO_NO_CONTESTO.label} (cierra el caso)</option>
                              )}
                            </select>
                            {f.resultado === "agendo_cita" && (
                              <label className="flex items-center gap-1 text-xs text-gray-600">
                                Fecha de la cita
                                <input
                                  type="date"
                                  min={hoy}
                                  value={f.fechaCita}
                                  onChange={(e) => actualizarForm(c.id, { fechaCita: e.target.value })}
                                  className="rounded-lg border border-gray-300 px-2 py-1 text-sm"
                                />
                              </label>
                            )}
                            {tipo === "seguimiento_procedimiento" && f.resultado === "no_contesta" && (
                              <span className="text-xs text-gray-500">
                                Queda para mañana; si mañana tampoco contesta, se cierra solo.
                              </span>
                            )}
                            {(f.resultado === "volver_a_contactar" || (f.resultado === "no_contesta" && tipo !== "seguimiento_procedimiento")) && (
                              <label className="flex items-center gap-1 text-xs text-gray-600">
                                Volver a contactar el
                                <input
                                  type="date"
                                  min={hoy}
                                  value={f.proximoContacto}
                                  onChange={(e) => actualizarForm(c.id, { proximoContacto: e.target.value })}
                                  className="rounded-lg border border-gray-300 px-2 py-1 text-sm"
                                />
                              </label>
                            )}
                          </div>
                        )}
                        <textarea
                          value={f.observacion}
                          onChange={(e) => actualizarForm(c.id, { observacion: e.target.value })}
                          placeholder="¿Qué dijo el paciente?"
                          rows={2}
                          className="w-full rounded-lg border border-gray-300 px-3 py-2 text-sm"
                        />
                        {tipo === "seguimiento_procedimiento" && !f.enConsulta && !f.yaTieneCita && (
                          <div className="flex flex-wrap gap-3">
                            <label className="flex items-center gap-1 text-xs text-gray-600">
                              Seguimiento tratamiento
                              <select
                                value={f.seguimientoTratamiento}
                                onChange={(e) => actualizarForm(c.id, { seguimientoTratamiento: e.target.value })}
                                className="rounded-lg border border-gray-300 px-2 py-1 text-sm bg-white"
                              >
                                <option value="">…</option>
                                {CALIFICACIONES.map((op) => (
                                  <option key={op.value} value={op.value}>
                                    {op.label}
                                  </option>
                                ))}
                              </select>
                            </label>
                            <label className="flex items-center gap-1 text-xs text-gray-600">
                              Calificación del servicio
                              <select
                                value={f.calificacionServicio}
                                onChange={(e) => actualizarForm(c.id, { calificacionServicio: e.target.value })}
                                className="rounded-lg border border-gray-300 px-2 py-1 text-sm bg-white"
                              >
                                <option value="">…</option>
                                {CALIFICACIONES.map((op) => (
                                  <option key={op.value} value={op.value}>
                                    {op.label}
                                  </option>
                                ))}
                              </select>
                            </label>
                          </div>
                        )}
                        <div className="flex items-center gap-3">
                          <button
                            onClick={() => registrar(c)}
                            disabled={guardandoId === c.id}
                            className="rounded-lg bg-[var(--acento)] text-white text-sm font-medium px-4 py-1.5 disabled:opacity-50"
                          >
                            {guardandoId === c.id ? "Guardando…" : "Registrar contacto"}
                          </button>
                          <button
                            onClick={() => guardarBorrador(c.id, f)}
                            disabled={estadoBorrador[c.id] === "guardando"}
                            className="rounded-lg border border-gray-300 text-gray-600 text-sm font-medium px-4 py-1.5 disabled:opacity-50"
                          >
                            {estadoBorrador[c.id] === "guardando" ? "Guardando…" : "Guardar progreso"}
                          </button>
                          {estadoBorrador[c.id] === "guardado" && <span className="text-xs text-emerald-600">✓ Guardado</span>}
                          {estadoBorrador[c.id] === "error" && (
                            <span className="text-xs font-semibold text-red-600">No se pudo guardar — revisa tu conexión</span>
                          )}
                        </div>
                      </div>
                    )}

                    {!est?.cerrado && (
                      <div>
                        {descartandoId === c.id ? (
                          <div className="rounded-lg border border-red-200 bg-red-50 p-3 space-y-2">
                            <p className="text-xs font-semibold text-red-700">Descartar este caso</p>
                            <textarea
                              value={motivoDescarte}
                              onChange={(e) => setMotivoDescarte(e.target.value)}
                              placeholder="Motivo (ej. el paciente se fue del país, número equivocado…)"
                              rows={2}
                              className="w-full rounded-lg border border-red-300 px-3 py-2 text-sm"
                            />
                            <div className="flex items-center gap-2">
                              <button
                                onClick={() => descartar(c)}
                                disabled={guardandoId === c.id}
                                className="rounded-lg bg-red-600 text-white text-sm font-medium px-4 py-1.5 disabled:opacity-50"
                              >
                                {guardandoId === c.id ? "Guardando…" : "Confirmar descarte"}
                              </button>
                              <button
                                onClick={() => {
                                  setDescartandoId(null);
                                  setMotivoDescarte("");
                                }}
                                className="text-sm text-gray-500"
                              >
                                Cancelar
                              </button>
                            </div>
                          </div>
                        ) : (
                          <button onClick={() => setDescartandoId(c.id)} className="text-xs text-red-500 hover:text-red-700">
                            Descartar este caso…
                          </button>
                        )}
                      </div>
                    )}

                    <div>
                      <p className="text-xs font-semibold text-gray-500 mb-1">Historial de contactos</p>
                      {!contactos[c.id] ? (
                        <p className="text-xs text-gray-400">Cargando…</p>
                      ) : contactos[c.id].length === 0 ? (
                        <p className="text-xs text-gray-400">Todavía no se ha contactado.</p>
                      ) : (
                        <div className="divide-y divide-gray-100 rounded-lg border border-gray-200">
                          {contactos[c.id].map((k) => (
                            <div key={k.id} className="px-3 py-2 text-sm">
                              <p className="text-xs text-gray-500">
                                {new Date(k.created_at).toLocaleString("es-CO", { dateStyle: "medium", timeStyle: "short" })} ·{" "}
                                {pasosDe(k)} ·{" "}
                                <span className="font-medium text-gray-700">
                                  {k.resultado === RESULTADO_EN_CONSULTA.value
                                    ? `${RESULTADO_EN_CONSULTA.label}${k.fecha_consulta ? ` el ${fechaCorta(k.fecha_consulta)}` : ""}`
                                    : k.resultado === RESULTADO_NO_CONTESTO.value
                                      ? `${RESULTADO_NO_CONTESTO.label} — se cerró`
                                    : k.ya_tenia_cita
                                      ? `Ya tenía cita agendada${k.fecha_cita ? ` para el ${fechaCorta(k.fecha_cita)}` : ""}`
                                      : `${RESULTADOS_CONTACTO.find((r) => r.value === k.resultado)?.label ?? k.resultado}${
                                          k.resultado === "agendo_cita" && k.fecha_cita ? ` para el ${fechaCorta(k.fecha_cita)}` : ""
                                        }`}
                                </span>
                                {k.proximo_contacto ? ` · volver a contactar el ${k.proximo_contacto}` : ""}
                                {k.seguimiento_tratamiento ? ` · tratamiento: ${CALIFICACIONES.find((o) => o.value === k.seguimiento_tratamiento)?.label ?? k.seguimiento_tratamiento}` : ""}
                                {k.calificacion_servicio ? ` · servicio: ${CALIFICACIONES.find((o) => o.value === k.calificacion_servicio)?.label ?? k.calificacion_servicio}` : ""}
                                {k.registrado_por_nombre ? ` · ${k.registrado_por_nombre}` : ""}
                              </p>
                              {k.observacion && <p className="text-gray-700">{k.observacion}</p>}
                            </div>
                          ))}
                        </div>
                      )}
                    </div>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
