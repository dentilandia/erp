import { useEffect, useMemo, useRef, useState } from "react";
import { LogIn, LogOut, Coffee, Utensils, Sunrise, PartyPopper, Eye, EyeOff } from "lucide-react";
import { supabase } from "../lib/supabase";
import { useAuth } from "../auth/AuthContext";
import {
  TIPOS_ASISTENCIA,
  type AsistenciaRegistro,
  type TipoAsistencia,
  type FestivoColombia,
  type PeriodoLiquidacion,
  type Doctora,
  type SolicitudHorasExtra,
  type ColaboradorHorasExtra,
} from "../lib/types";

// Jornada ordinaria: 8:30am-6:00pm con 1h de almuerzo entre semana (8.5h),
// 8am-12m el sábado sin almuerzo (4h). Un día de vacaciones/incapacidad
// resta esto de la meta semanal de esa semana, y también es lo que se usa
// para calcular cuánto le "falta" a un día compensado (ver más abajo).
function jornadaOrdinariaHoras(fechaYMD: string): number {
  return diaDeSemana(fechaYMD) === 6 ? 4 : 8.5;
}

/** Hora a la que "empieza a contar" la jornada ese día: la normal (8:30
 *  entre semana, 8:00 sábado) salvo que admin haya autorizado una distinta
 *  para esa persona ese día puntual (ej. reunión desde las 8am, alguien
 *  autorizado a entrar a las 10am). */
function horaInicioEsperada(fechaYMD: string, horaAutorizada?: string | null): string {
  // Postgres devuelve un "time" como "10:00:00" (con segundos) — se recorta
  // a "HH:MM" para poder concatenarle ":00" siempre de forma segura abajo.
  return (horaAutorizada || horasPorDefecto(fechaYMD).llegada).slice(0, 5);
}

/** Si llegó antes de la hora esperada, la llegada "efectiva" para contar
 *  horas es la hora esperada, no la real — llegar temprano no debe generar
 *  horas de más, ya que de todas formas empieza antes de lo que le tocaba. */
function llegadaEfectivaISO(marcadoEnLlegada: string, fechaYMD: string, horaAutorizada?: string | null): string {
  const inicioISO = new Date(`${fechaYMD}T${horaInicioEsperada(fechaYMD, horaAutorizada)}:00-05:00`).toISOString();
  return marcadoEnLlegada < inicioISO ? inicioISO : marcadoEnLlegada;
}

/** Horas realmente trabajadas ese día según sus marcas, para efectos de
 *  calcular el faltante del día (Compensado) — no el mismo total que se ve
 *  en el reporte semanal. Llegar antes de la hora esperada de ese día no
 *  suma horas de más — se cuenta desde ahí, no desde la marca real. Salir
 *  DESPUÉS del cierre normal tampoco rellena el faltante — esa cola es
 *  horas extra (otro concepto, en el reporte de horas extra), no
 *  "recuperación" de una entrada tarde autorizada. El almuerzo entre semana
 *  siempre se descuenta como 1h fija (nunca la duración real marcada) — la
 *  jornada ordinaria (8.5h) ya asume un almuerzo de exactamente 1h, así que
 *  usar la duración real metería minutos de más o de menos que no tienen
 *  nada que ver con la hora de entrada/salida autorizada, que es lo único
 *  que debe mover este número. Esa hora fija solo se descuenta si el turno
 *  de verdad cruza la ventana de almuerzo normal (si ya entró después de
 *  que el almuerzo hubiera terminado, ej. autorizada a entrar la 1pm, nunca
 *  tuvo un almuerzo que perderse). El sábado no tiene almuerzo, no aplica. */
function horasTrabajadasDeMarcas(
  marcas: { tipo: TipoAsistencia; marcado_en: string }[],
  fecha: string,
  horaEntradaAutorizada?: string | null,
): number {
  const porTipo: Partial<Record<TipoAsistencia, string>> = {};
  for (const m of marcas) if (!porTipo[m.tipo]) porTipo[m.tipo] = m.marcado_en;
  if (!porTipo.llegada || !porTipo.salida) return 0;
  const llegadaEfectiva = llegadaEfectivaISO(porTipo.llegada, fecha, horaEntradaAutorizada);
  const horario = horasPorDefecto(fecha);
  const finNormalISO = new Date(`${fecha}T${horario.salida}:00-05:00`).toISOString();
  const salidaEfectiva = porTipo.salida > finNormalISO ? finNormalISO : porTipo.salida;
  let horas = (new Date(salidaEfectiva).getTime() - new Date(llegadaEfectiva).getTime()) / 3_600_000;
  if (diaDeSemana(fecha) !== 6) {
    const almuerzoInicioISO = new Date(`${fecha}T${horario.salida_almuerzo}:00-05:00`).toISOString();
    const almuerzoFinISO = new Date(`${fecha}T${horario.entrada_almuerzo}:00-05:00`).toISOString();
    if (llegadaEfectiva < almuerzoFinISO && salidaEfectiva > almuerzoInicioISO) {
      horas -= 1;
    }
  }
  return Math.max(0, horas);
}

/** Separa el faltante YA CALCULADO de un día (minutosGuardado —
 *  jornadaOrdinariaHoras - horasTrabajadasDeMarcas, la fuente de verdad) en
 *  Compensadas (dentro de una autorización de admin, entrada o salida) y lo
 *  que queda sin perdonar, repartido por RAZÓN: Ingreso (tardanza de
 *  entrada sin autorizar) y Finalización jornada (salida temprano sin
 *  autorizar) — antes esos dos se mezclaban en un solo "Ingreso" sin decir
 *  cuál de los dos pasó. Ojo con la entrada: si hay una hora de entrada
 *  autorizada MÁS TARDE que la normal (ej. "autorizada a entrar a la 1pm"),
 *  la tardanza se mide contra ESA hora, nunca contra la normal — compararla
 *  contra la normal fija fue el bug original: un día 100% autorizado (llegó
 *  justo a la hora autorizada) aparecía con cientos de minutos de "Ingreso"
 *  solo por ser más tarde que las 8:30 de siempre.
 *  Se calcula la tardanza real de entrada y la salida temprana real por
 *  separado (sin tope de autorización), se les resta lo que sí está
 *  autorizado en cada una, y lo que sobra de cada una es Ingreso/
 *  Finalización jornada respectivamente — recortado para que entre los 3
 *  nunca sumen más que minutosGuardado (un turno autorizado que cruza el
 *  almuerzo puede desajustar un poco la cuenta exacta). */
function descomponerCompensadoDia(
  marcas: { tipo: TipoAsistencia; marcado_en: string }[],
  fecha: string,
  horaEntradaAutorizada: string | null | undefined,
  horaSalidaAutorizada: string | null | undefined,
  minutosGuardado: number,
): {
  minutosCompensadas: number;
  minutosIngresoEntrada: number;
  minutosIngresoSalida: number;
  horaLlegadaIso: string | null;
  horaSalidaIso: string | null;
} {
  const porTipo: Partial<Record<TipoAsistencia, string>> = {};
  for (const m of marcas) if (!porTipo[m.tipo]) porTipo[m.tipo] = m.marcado_en;
  if (!porTipo.llegada || !porTipo.salida) {
    // Sin marcas todavía (día programado de un día para otro, antes de que
    // la persona marque) — no hay de dónde separar por razón, se usa el
    // booleano simple como mejor estimado hasta que haya marcas reales.
    return horaEntradaAutorizada || horaSalidaAutorizada
      ? { minutosCompensadas: minutosGuardado, minutosIngresoEntrada: 0, minutosIngresoSalida: 0, horaLlegadaIso: null, horaSalidaIso: null }
      : { minutosCompensadas: 0, minutosIngresoEntrada: minutosGuardado, minutosIngresoSalida: 0, horaLlegadaIso: null, horaSalidaIso: null };
  }
  const horario = horasPorDefecto(fecha);
  const inicioNormalMs = new Date(`${fecha}T${horario.llegada}:00-05:00`).getTime();
  const finNormalMs = new Date(`${fecha}T${horario.salida}:00-05:00`).getTime();

  // Entrada: el tramo completo [normal, entrada autorizada] es tiempo que
  // admin ya decidió que no cuenta en contra — sin importar a qué hora
  // llegó realmente dentro de (o antes de) ese tramo. Si la hora autorizada
  // es más TEMPRANO que la normal (ej. "reunión desde las 8am"), no hay
  // ningún tramo que perdonar (no es un permiso para llegar tarde).
  let minutosEntradaAutorizada = 0;
  if (horaEntradaAutorizada) {
    const autorizadaMs = new Date(`${fecha}T${horaEntradaAutorizada.slice(0, 5)}:00-05:00`).getTime();
    minutosEntradaAutorizada = Math.max(0, (autorizadaMs - inicioNormalMs) / 60_000);
  }

  // Salida: autorizado el tramo desde la hora de salida autorizada en
  // adelante que de verdad se usó (si salió después de esa hora, usó menos
  // del permiso; si salió antes, el resto es sin autorizar).
  let minutosSalidaAutorizada = 0;
  if (horaSalidaAutorizada) {
    const autorizadaMs = new Date(`${fecha}T${horaSalidaAutorizada.slice(0, 5)}:00-05:00`).getTime();
    const salidaEfectivaMs = Math.min(new Date(porTipo.salida).getTime(), finNormalMs);
    const pisoMs = Math.max(salidaEfectivaMs, autorizadaMs);
    minutosSalidaAutorizada = Math.max(0, (finNormalMs - pisoMs) / 60_000);
  }

  // Tardanza y salida-temprano REALES, sin tope de autorización — llegar
  // temprano nunca cuenta como tardanza (la jornada no "empieza antes"), y
  // salir después del cierre normal nunca cuenta como salida temprana (esa
  // cola es horas extra, otro concepto, en otro reporte).
  const llegadaMs = new Date(porTipo.llegada).getTime();
  const salidaMs = Math.min(new Date(porTipo.salida).getTime(), finNormalMs);
  const tardanzaRealMin = Math.max(0, (llegadaMs - inicioNormalMs) / 60_000);
  const salidaTempranoRealMin = Math.max(0, (finNormalMs - salidaMs) / 60_000);

  const ingresoEntradaCrudo = Math.max(0, tardanzaRealMin - minutosEntradaAutorizada);
  const ingresoSalidaCrudo = Math.max(0, salidaTempranoRealMin - minutosSalidaAutorizada);
  const crudoTotal = ingresoEntradaCrudo + ingresoSalidaCrudo;
  const ingresoTotal = Math.min(Math.round(crudoTotal), minutosGuardado);
  const minutosIngresoEntrada = crudoTotal > 0 ? Math.round((ingresoEntradaCrudo / crudoTotal) * ingresoTotal) : 0;
  const minutosIngresoSalida = ingresoTotal - minutosIngresoEntrada;
  const minutosCompensadas = minutosGuardado - ingresoTotal;
  return { minutosCompensadas, minutosIngresoEntrada, minutosIngresoSalida, horaLlegadaIso: porTipo.llegada, horaSalidaIso: porTipo.salida };
}

/** Arma los días con faltante para el reporte semanal, EN VIVO contra las
 *  marcas reales de cada día — no depende de que un admin haya abierto ese
 *  día puntual en "Registro administrativo" (antes, si nadie lo visitaba,
 *  el faltante de ese día quedaba sin guardar en asistencia_notas_dia y por
 *  lo tanto invisible en el reporte, aunque la persona sí hubiera llegado
 *  tarde o salido temprano sin autorización). Misma fórmula que
 *  recalcularCompensadoDia. Las horas autorizadas, si existen, se siguen
 *  tomando de la nota guardada, para decidir cuánto de ese faltante se
 *  perdona. Un día sin llegada+salida todavía (programado de antemano) usa
 *  el estimado escrito a mano en la nota, si lo hay. */
function construirCompensaciones(
  filas: { perfil_id: string; tipo: TipoAsistencia; marcado_en: string }[],
  notasRows: {
    perfil_id: string;
    fecha: string;
    minutos_compensados: number;
    hora_entrada_autorizada: string | null;
    hora_salida_autorizada: string | null;
  }[],
): CompensacionReporte[] {
  const marcasPorPersonaYDia: Record<string, { tipo: TipoAsistencia; marcado_en: string }[]> = {};
  for (const r of filas) {
    (marcasPorPersonaYDia[`${r.perfil_id}|${fechaBogota(r.marcado_en)}`] ??= []).push({
      tipo: r.tipo,
      marcado_en: r.marcado_en,
    });
  }
  const notaPorClave = new Map<string, (typeof notasRows)[number]>();
  for (const n of notasRows) notaPorClave.set(`${n.perfil_id}|${n.fecha}`, n);
  const claves = new Set([...Object.keys(marcasPorPersonaYDia), ...notaPorClave.keys()]);
  const compensaciones: CompensacionReporte[] = [];
  for (const clave of claves) {
    const [perfilId, fecha] = clave.split("|");
    const marcasDia = marcasPorPersonaYDia[clave] ?? [];
    const nota = notaPorClave.get(clave);
    const hayLlegadaYSalida = marcasDia.some((m) => m.tipo === "llegada") && marcasDia.some((m) => m.tipo === "salida");
    const minutosGuardado = hayLlegadaYSalida
      ? Math.round(
          Math.max(
            0,
            jornadaOrdinariaHoras(fecha) - horasTrabajadasDeMarcas(marcasDia, fecha, nota?.hora_entrada_autorizada ?? null),
          ) * 60,
        )
      : (nota?.minutos_compensados ?? 0);
    if (!minutosGuardado) continue;
    compensaciones.push({
      perfil_id: perfilId,
      fecha,
      ...descomponerCompensadoDia(
        marcasDia,
        fecha,
        nota?.hora_entrada_autorizada ?? null,
        nota?.hora_salida_autorizada ?? null,
        minutosGuardado,
      ),
    });
  }
  return compensaciones;
}

/** Trazabilidad para la lista de "Observaciones" del reporte: un renglón
 *  SOLO por lo que de verdad quedó SIN compensar — no uno por cada llegada
 *  tarde/salida temprano real, sino por el remanente que descomponerCompensadoDia
 *  ya decidió que no se perdona (si un día está 100% autorizado, el faltante
 *  completo ya se ve en la nota de "Autorizada..." — no hace falta otro
 *  renglón aparte repitiéndolo con otro número, que fue justo el bug: dos
 *  renglones del mismo día con dos minutajes DISTINTOS porque se calculaban
 *  por separado). Usa el mismo minutosGuardado y el mismo
 *  descomponerCompensadoDia que construirCompensaciones, así que el número
 *  que aparece acá es exactamente el que resta de la semana — nunca otro. */
function construirHistorialTardanzas(
  filas: { perfil_id: string; tipo: TipoAsistencia; marcado_en: string }[],
  notasRows: {
    perfil_id: string;
    fecha: string;
    minutos_compensados: number;
    hora_entrada_autorizada: string | null;
    hora_salida_autorizada: string | null;
  }[],
): { perfil_id: string; fecha: string; texto: string; tipo: "entrada_tarde" | "salida_temprana" }[] {
  const marcasPorPersonaYDia: Record<string, { tipo: TipoAsistencia; marcado_en: string }[]> = {};
  for (const r of filas) {
    (marcasPorPersonaYDia[`${r.perfil_id}|${fechaBogota(r.marcado_en)}`] ??= []).push({
      tipo: r.tipo,
      marcado_en: r.marcado_en,
    });
  }
  const notaPorClave = new Map<string, (typeof notasRows)[number]>();
  for (const n of notasRows) notaPorClave.set(`${n.perfil_id}|${n.fecha}`, n);
  const formatoHora = (iso: string) =>
    new Date(iso).toLocaleTimeString("es-CO", { timeZone: "America/Bogota", hour: "numeric", minute: "2-digit" });

  // Nota: la salida DESPUÉS del cierre normal (quedarse tarde) ya se suma
  // como horas trabajadas/extra en armarReporteHoras — a propósito no se
  // lista acá como observación aparte (se sigue contabilizando, pero sin
  // mostrarse línea por línea).
  const resultado: { perfil_id: string; fecha: string; texto: string; tipo: "entrada_tarde" | "salida_temprana" }[] = [];
  const claves = new Set([...Object.keys(marcasPorPersonaYDia), ...notaPorClave.keys()]);
  for (const clave of claves) {
    const [perfilId, fecha] = clave.split("|");
    const marcasDia = marcasPorPersonaYDia[clave] ?? [];
    const nota = notaPorClave.get(clave);
    const hayLlegadaYSalida = marcasDia.some((m) => m.tipo === "llegada") && marcasDia.some((m) => m.tipo === "salida");
    if (!hayLlegadaYSalida) continue; // sin marcas no hay hora que mostrar
    const minutosGuardado = Math.round(
      Math.max(0, jornadaOrdinariaHoras(fecha) - horasTrabajadasDeMarcas(marcasDia, fecha, nota?.hora_entrada_autorizada ?? null)) * 60,
    );
    if (!minutosGuardado) continue;
    const { minutosIngresoEntrada, minutosIngresoSalida, horaLlegadaIso, horaSalidaIso } = descomponerCompensadoDia(
      marcasDia,
      fecha,
      nota?.hora_entrada_autorizada ?? null,
      nota?.hora_salida_autorizada ?? null,
      minutosGuardado,
    );
    if (minutosIngresoEntrada > 0 && horaLlegadaIso) {
      resultado.push({
        perfil_id: perfilId,
        fecha,
        texto: `Llegó ${formatoHora(horaLlegadaIso)} (${minutosIngresoEntrada}min tarde)`,
        tipo: "entrada_tarde",
      });
    }
    if (minutosIngresoSalida > 0 && horaSalidaIso) {
      resultado.push({
        perfil_id: perfilId,
        fecha,
        texto: `Salió ${formatoHora(horaSalidaIso)} (${minutosIngresoSalida}min antes)`,
        tipo: "salida_temprana",
      });
    }
  }
  return resultado;
}

/** Escapa texto libre (nombres, notas) antes de interpolarlo en el HTML del
 *  PDF, para no romper el documento si alguien escribió comillas o símbolos. */
function escPdf(texto: string): string {
  return texto
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

/** Si el día ya tenía un "compensado" guardado pero después cambiaron las
 *  marcas de ese día (ej. se corrigió la llegada, o se cargó la salida de
 *  una hora extra), el valor guardado queda desactualizado — se recalcula
 *  contra las marcas actuales y se corrige en la base si no coincide. */
async function recalcularCompensadoDia(perfilId: string, fecha: string): Promise<number> {
  const { data: nota } = await supabase
    .from("asistencia_notas_dia")
    .select("nota, minutos_compensados, hora_entrada_autorizada, hora_salida_autorizada")
    .eq("perfil_id", perfilId)
    .eq("fecha", fecha)
    .maybeSingle();
  const minutosGuardados = nota?.minutos_compensados ?? 0;
  const desde = `${fecha}T00:00:00-05:00`;
  const hasta = `${sumarDias(fecha, 1)}T00:00:00-05:00`;
  const { data: marcas } = await supabase
    .from("asistencia_registros")
    .select("tipo, marcado_en")
    .eq("perfil_id", perfilId)
    .gte("marcado_en", desde)
    .lt("marcado_en", hasta)
    .order("marcado_en");
  const marcasTyped = (marcas as { tipo: TipoAsistencia; marcado_en: string }[]) ?? [];
  // Sin llegada y salida cargadas todavía (ej. se dejó "compensado"
  // programado de un día para otro, antes de que la persona marque), no hay
  // nada real contra qué recalcular — horasTrabajadasDeMarcas([]) da 0, lo
  // que haría creer que faltó la jornada COMPLETA y pisaría el estimado
  // escrito a mano con el total del día. Se deja el valor guardado intacto.
  if (!(marcasTyped.some((m) => m.tipo === "llegada") && marcasTyped.some((m) => m.tipo === "salida"))) {
    return minutosGuardados;
  }
  const recalculado = Math.round(
    Math.max(
      0,
      jornadaOrdinariaHoras(fecha) - horasTrabajadasDeMarcas(marcasTyped, fecha, nota?.hora_entrada_autorizada),
    ) * 60,
  );
  if (recalculado !== minutosGuardados) {
    // upsert (no update): si el día nunca se había abierto en Registro
    // administrativo, tampoco existía la fila — antes esto se quedaba sin
    // guardar para siempre porque un update sobre una fila inexistente no
    // hace nada. Se preservan nota/horas autorizadas ya guardadas.
    await supabase.from("asistencia_notas_dia").upsert(
      {
        perfil_id: perfilId,
        fecha,
        nota: nota?.nota ?? "",
        minutos_compensados: recalculado,
        hora_entrada_autorizada: nota?.hora_entrada_autorizada ?? null,
        hora_salida_autorizada: nota?.hora_salida_autorizada ?? null,
      },
      { onConflict: "perfil_id,fecha" },
    );
  }
  return recalculado;
}

const ETIQUETAS_AUSENCIA: Record<"vacaciones" | "incapacidad" | "descanso", string> = {
  vacaciones: "Vacaciones",
  incapacidad: "Incapacidad",
  descanso: "Descanso sabatino",
};

// Un color distinto por tipo de ausencia en las observaciones del reporte —
// antes las tres compartían el mismo azul y no se distinguían a simple vista.
const COLOR_AUSENCIA: Record<"vacaciones" | "incapacidad" | "descanso", string> = {
  vacaciones: "text-sky-700",
  incapacidad: "text-rose-600",
  descanso: "text-orange-600",
};

const ICONOS: Record<TipoAsistencia, typeof LogIn> = {
  llegada: LogIn,
  salida_almuerzo: Coffee,
  entrada_almuerzo: Utensils,
  salida: LogOut,
};

// Un color distinto por botón, en el mismo orden en que pasan durante el
// día (llegada → salida almuerzo → regreso almuerzo → salida) — antes los
// cuatro compartían el mismo color y era fácil tocar el que no era (pasó
// justo con la salida final en vez del regreso de almuerzo).
const COLOR_TIPO: Record<TipoAsistencia, string> = {
  llegada: "#009F98",
  salida_almuerzo: "#F5A524",
  entrada_almuerzo: "#3B82F6",
  salida: "#DC2626",
};

/** Convierte un timestamp a la fecha (YYYY-MM-DD) del día calendario en
 *  Bogotá — los marcado_en se guardan en UTC, así que agrupar por día sin
 *  esto correría el corte de jornada varias horas. */
function fechaBogota(iso: string): string {
  return new Date(iso).toLocaleDateString("en-CA", { timeZone: "America/Bogota" });
}

/** "31 de agosto de 2026" a partir de un YYYY-MM-DD. */
function formatFechaLarga(fechaYMD: string): string {
  const [y, m, d] = fechaYMD.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d)).toLocaleDateString("es-CO", {
    day: "numeric",
    month: "long",
    year: "numeric",
    timeZone: "UTC",
  });
}

/** Lunes (YYYY-MM-DD) de la semana ISO a la que pertenece esa fecha. */
function lunesDeSemana(fechaYMD: string): string {
  const [y, m, d] = fechaYMD.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  const dow = dt.getUTCDay();
  dt.setUTCDate(dt.getUTCDate() + (dow === 0 ? -6 : 1 - dow));
  return dt.toISOString().slice(0, 10);
}

function sumarDias(fechaYMD: string, dias: number): string {
  const [y, m, d] = fechaYMD.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  dt.setUTCDate(dt.getUTCDate() + dias);
  return dt.toISOString().slice(0, 10);
}

function horaBogotaAhora(): string {
  return new Date().toLocaleTimeString("en-GB", { timeZone: "America/Bogota", hour: "2-digit", minute: "2-digit" });
}

/** 0 = domingo ... 6 = sábado. */
// Debe coincidir con FECHA_INICIO_FRASES del edge function marcar-asistencia
// — antes de esta fecha no se mostró ningún mensaje, así que no tiene sentido
// avisar que "no lo leyó".
const FECHA_INICIO_FRASES = "2026-09-21";

function diaDeSemana(fechaYMD: string): number {
  const [y, m, d] = fechaYMD.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d)).getUTCDay();
}

// Sábado es media jornada (8am-12m, sin almuerzo) — el resto de la semana
// es la jornada ordinaria completa (8:30am-6:00pm con 1h de almuerzo).
function horasPorDefecto(fechaYMD: string): Record<TipoAsistencia, string> {
  if (diaDeSemana(fechaYMD) === 6) {
    return { llegada: "08:00", salida_almuerzo: "12:00", entrada_almuerzo: "13:00", salida: "12:00" };
  }
  return { llegada: "08:30", salida_almuerzo: "12:00", entrada_almuerzo: "13:00", salida: "18:00" };
}

interface RegistroReporte {
  perfil_id: string;
  nombre: string;
  tipo: TipoAsistencia;
  marcado_en: string;
}

interface SemanaReporte {
  lunes: string;
  horasTrabajadas: number;
  horas: number;
  horasExtra: number;
  diasAusencia: number;
  horasDescuentoAusencia: number;
  horasFestivo: number;
  // Minutos de faltante en días CON autorización puntual (admin dejó
  // entrar tarde/salir temprano ese día) — es lo que se resta del saldo
  // anterior para dar "Saldo restante".
  minutosCompensados: number;
  // Minutos de faltante en días SIN autorización, repartidos por razón —
  // tardanza de entrada vs salida antes de la hora de cierre ("Finalización
  // jornada"). Los dos se restan aparte en la Liquidación.
  minutosIngresoEntrada: number;
  minutosIngresoSalida: number;
  cuentaParaEsteMes: boolean;
}

interface FilaPersona {
  perfilId: string;
  nombre: string;
  semanas: SemanaReporte[];
  totalHorasExtra: number;
}

interface AusenciaReporte {
  perfil_id: string;
  nombre: string;
  fecha: string;
  tipo: "vacaciones" | "incapacidad" | "descanso";
}

interface CompensacionReporte {
  perfil_id: string;
  fecha: string;
  // Ya separados por descomponerCompensadoDia: minutos de ese día que caen
  // dentro de una autorización de admin (Compensadas) vs por fuera de
  // cualquier autorización, repartidos por razón — Ingreso (entrada) y
  // Finalización jornada (salida). Un mismo día puede tener de los tres.
  minutosCompensadas: number;
  minutosIngresoEntrada: number;
  minutosIngresoSalida: number;
}

interface AutorizacionReporte {
  perfil_id: string;
  fecha: string;
  hora: string;
}

type HeColabRow = {
  perfil_id: string;
  hora_salida: string;
  asistencia_horas_extra: {
    fecha: string;
    hora_ingreso_consultorio: string | null;
    paciente_nombre: string | null;
    motivo: string;
  } | null;
};

/** Decide si una solicitud de horas extra por atención fue interrupción de
 *  almuerzo (el paciente/urgencia entró DENTRO de la ventana real del
 *  almuerzo, 12:00–13:00) o extensión del cierre (cualquier otro caso,
 *  incluido cualquier sábado, que no tiene almuerzo) — de eso depende cuál
 *  marca real de asistencia hay que usar como la salida real de esa persona
 *  ese día (salida_almuerzo vs salida). Se decide por CUÁNDO entró el
 *  paciente, nunca por lo que alguien haya escrito de salida. */
function tipoInterrupcionHE(fechaHE: string, horaIngreso: string | null): "almuerzo" | "cierre" {
  if (!horaIngreso || diaDeSemana(fechaHE) === 6) return "cierre";
  const horario = horasPorDefecto(fechaHE);
  const ingresoMs = new Date(`${fechaHE}T${horaIngreso.slice(0, 5)}:00-05:00`).getTime();
  const inicioAlmuerzoMs = new Date(`${fechaHE}T${horario.salida_almuerzo}:00-05:00`).getTime();
  const entradaAlmuerzoMs = new Date(`${fechaHE}T${horario.entrada_almuerzo}:00-05:00`).getTime();
  return ingresoMs >= inicioAlmuerzoMs && ingresoMs < entradaAlmuerzoMs ? "almuerzo" : "cierre";
}

/** De las horas extra por atención de paciente/otro motivo (finalizadas),
 *  separa cuánto ya quedó reflejado en la marca real de salida (fin de
 *  jornada — esa cola ya suma dentro de "horas" en armarReporteHoras, vía
 *  asistencia_registros) de cuánto NO (interrupción de mediodía — nunca
 *  tocó asistencia_registros, así que si no se suma aparte desaparece del
 *  total de horas extra, aunque sí se vea en la columna "Atención pac.").
 *
 *  La hora de salida que se escribe a mano en el formulario es solo un
 *  estimado de quien cierra la solicitud — puede quedarse corta frente a lo
 *  que de verdad marcó esa persona ese día (ej. anotan que terminaron de
 *  atender a las 12:10 pero en realidad siguieron ocupadas con otra cosa y
 *  no marcaron la salida a almuerzo hasta las 12:17). Por eso se cruza
 *  contra la marca real de asistencia de ese mismo día y se usa la más
 *  tardía de las dos — nunca menos de lo escrito, pero tampoco menos de lo
 *  que de verdad pasó.
 *
 *  Si fue interrupción de almuerzo o extensión del cierre se decide por
 *  CUÁNDO entró el paciente/urgencia (hora_ingreso_consultorio) — nunca por
 *  la hora de salida escrita a mano, que es justo el dato que puede estar
 *  desactualizado: una urgencia que entró a las 5:48pm y "se resolvió" a
 *  las 5:49pm (antes de las 6pm) NO es una interrupción de almuerzo solo
 *  porque lo escrito quedó antes del cierre — comparado contra las 12:00
 *  eso se disparaba a más de 300 minutos, cuando lo real es la cola después
 *  del cierre que sí se haya quedado, si la hubo. */
function separarExtraAtencion(
  rows: HeColabRow[],
  registros: { perfil_id: string; tipo: TipoAsistencia; marcado_en: string }[],
  desde: string,
  hasta: string,
) {
  const marcasPorPersonaYDia: Record<string, Partial<Record<TipoAsistencia, string>>> = {};
  for (const r of registros) {
    const porTipo = (marcasPorPersonaYDia[`${r.perfil_id}|${fechaBogota(r.marcado_en)}`] ??= {});
    if (!porTipo[r.tipo]) porTipo[r.tipo] = r.marcado_en;
  }
  const total = new Map<string, number>();
  const sinMarca = new Map<string, number>();
  const porDia = new Map<string, number>();
  const motivoPorDia = new Map<string, string>();
  for (const row of rows) {
    const fechaHE = row.asistencia_horas_extra?.fecha;
    if (!fechaHE || fechaHE < desde || fechaHE >= hasta) continue;
    const horario = horasPorDefecto(fechaHE);
    const finNormalMs = new Date(`${fechaHE}T${horario.salida}:00-05:00`).getTime();
    const salidaTipadaMs = new Date(row.hora_salida).getTime();
    const marcasDia = marcasPorPersonaYDia[`${row.perfil_id}|${fechaHE}`] ?? {};
    const horaIngreso = row.asistencia_horas_extra?.hora_ingreso_consultorio ?? null;
    let extra: number;
    let reflejadoEnMarca: boolean;
    if (tipoInterrupcionHE(fechaHE, horaIngreso) === "almuerzo") {
      const inicioAlmuerzoMs = new Date(`${fechaHE}T${horario.salida_almuerzo}:00-05:00`).getTime();
      const marcaRealMs = marcasDia.salida_almuerzo ? new Date(marcasDia.salida_almuerzo).getTime() : null;
      const salidaMs = marcaRealMs ? Math.max(salidaTipadaMs, marcaRealMs) : salidaTipadaMs;
      extra = Math.max(0, (salidaMs - inicioAlmuerzoMs) / 3_600_000);
      reflejadoEnMarca = false;
    } else {
      const marcaRealMs = marcasDia.salida ? new Date(marcasDia.salida).getTime() : null;
      const salidaMs = marcaRealMs ? Math.max(salidaTipadaMs, marcaRealMs) : salidaTipadaMs;
      extra = Math.max(0, (salidaMs - finNormalMs) / 3_600_000);
      reflejadoEnMarca = true;
    }
    if (extra <= 0) continue;
    const claveSemana = `${row.perfil_id}|${lunesDeSemana(fechaHE)}`;
    total.set(claveSemana, (total.get(claveSemana) ?? 0) + extra);
    if (!reflejadoEnMarca) sinMarca.set(claveSemana, (sinMarca.get(claveSemana) ?? 0) + extra);
    const claveDia = `${row.perfil_id}|${fechaHE}`;
    porDia.set(claveDia, (porDia.get(claveDia) ?? 0) + extra);
    // El paciente es el motivo real solo cuando sí hay uno — para "otro
    // motivo" (paciente_nombre null) se usa el motivo tal cual escrito.
    motivoPorDia.set(
      claveDia,
      row.asistencia_horas_extra?.paciente_nombre
        ? `atención de paciente (${row.asistencia_horas_extra.paciente_nombre})`
        : (row.asistencia_horas_extra?.motivo ?? "otro motivo"),
    );
  }
  return { total, sinMarca, porDia, motivoPorDia };
}

/** Arma el reporte de horas del rango (mes calendario o período de
 *  liquidación): agrupa las marcas por persona y día calendario, calcula
 *  horas trabajadas (llegada→salida, descontando el almuerzo si hay
 *  salida/entrada de almuerzo, y sumando de vuelta los minutos ya
 *  compensados de un período anterior — si no, se le estaría restando esa
 *  diferencia dos veces) y las junta en semanas lunes-domingo.
 *  Se muestra cualquier semana que toque el rango (aunque arranque antes),
 *  pero el total de horas extra solo suma las semanas cuyo lunes cae DENTRO
 *  del rango — así una semana partida entre dos rangos se ve en ambos, pero
 *  solo se paga una vez, en el rango donde arrancó.
 */
function armarReporteHoras(
  registros: RegistroReporte[],
  ausencias: AusenciaReporte[],
  compensaciones: CompensacionReporte[],
  autorizaciones: AutorizacionReporte[],
  festivos: Set<string>,
  rangoInicio: string,
  rangoFin: string,
  metaSemanal: number,
  extraAtencionSinMarca: Map<string, number> = new Map(),
): FilaPersona[] {
  const horaAutorizadaPorDia = new Map<string, string>();
  for (const a of autorizaciones) horaAutorizadaPorDia.set(`${a.perfil_id}|${a.fecha}`, a.hora);

  const compensadasPorDia = new Map<string, number>();
  const ingresoEntradaPorDia = new Map<string, number>();
  const ingresoSalidaPorDia = new Map<string, number>();
  for (const c of compensaciones) {
    const clave = `${c.perfil_id}|${c.fecha}`;
    compensadasPorDia.set(clave, (compensadasPorDia.get(clave) ?? 0) + c.minutosCompensadas);
    ingresoEntradaPorDia.set(clave, (ingresoEntradaPorDia.get(clave) ?? 0) + c.minutosIngresoEntrada);
    ingresoSalidaPorDia.set(clave, (ingresoSalidaPorDia.get(clave) ?? 0) + c.minutosIngresoSalida);
  }

  const porPersonaYDia = new Map<string, { nombre: string; marcas: Record<string, string> }>();
  for (const r of registros) {
    const dia = fechaBogota(r.marcado_en);
    const clave = `${r.perfil_id}|${dia}`;
    if (!porPersonaYDia.has(clave)) porPersonaYDia.set(clave, { nombre: r.nombre, marcas: {} });
    const entrada = porPersonaYDia.get(clave)!;
    if (!entrada.marcas[r.tipo]) entrada.marcas[r.tipo] = r.marcado_en;
  }

  // Por ley, un festivo entre semana no se le puede descontar a nadie de la
  // meta — se le debe sumar como si hubiera trabajado, igual que el
  // compensado. Es automático (no depende de que alguien lo marque): para
  // cada persona con actividad ese mes, si trabajó menos que la jornada ese
  // día festivo (o nada), se le suma de vuelta la diferencia.
  const personasConocidas = new Map<string, string>();
  for (const clave of porPersonaYDia.keys()) {
    const [perfilId] = clave.split("|");
    if (!personasConocidas.has(perfilId)) personasConocidas.set(perfilId, porPersonaYDia.get(clave)!.nombre);
  }
  const creditoFestivoPorDia = new Map<string, number>();
  for (const [perfilId, nombre] of personasConocidas) {
    for (const fecha of festivos) {
      if (diaDeSemana(fecha) === 6 || diaDeSemana(fecha) === 0) continue; // festivo en fin de semana no aplica
      const marcas = porPersonaYDia.get(`${perfilId}|${fecha}`)?.marcas;
      let horasReales = 0;
      if (marcas?.llegada && marcas?.salida) {
        horasReales = (new Date(marcas.salida).getTime() - new Date(marcas.llegada).getTime()) / 3_600_000;
        if (marcas.salida_almuerzo && marcas.entrada_almuerzo) {
          horasReales -= (new Date(marcas.entrada_almuerzo).getTime() - new Date(marcas.salida_almuerzo).getTime()) / 3_600_000;
        } else {
          // Este bucle ya excluyó los festivos de fin de semana arriba, así
          // que si llegamos acá siempre es un día entre semana.
          horasReales -= 1;
        }
      }
      const credito = Math.max(0, jornadaOrdinariaHoras(fecha) - horasReales);
      if (credito > 0) creditoFestivoPorDia.set(`${perfilId}|${fecha}|${nombre}`, credito);
    }
  }

  const porPersonaYSemana = new Map<
    string,
    {
      nombre: string;
      horas: number;
      horasSabado: number;
      minutosCompensados: number;
      minutosIngresoEntrada: number;
      minutosIngresoSalida: number;
      horasFestivo: number;
    }
  >();
  for (const [clave, { nombre, marcas }] of porPersonaYDia) {
    const [perfilId, dia] = clave.split("|");
    if (!marcas.llegada || !marcas.salida) continue;
    // Llegar antes de la hora esperada (normal, o autorizada puntualmente
    // por admin ese día) no suma horas de más — se cuenta desde ahí.
    const llegadaEfectiva = llegadaEfectivaISO(marcas.llegada, dia, horaAutorizadaPorDia.get(clave));
    let horas = (new Date(marcas.salida).getTime() - new Date(llegadaEfectiva).getTime()) / 3_600_000;
    if (marcas.salida_almuerzo && marcas.entrada_almuerzo) {
      horas -= (new Date(marcas.entrada_almuerzo).getTime() - new Date(marcas.salida_almuerzo).getTime()) / 3_600_000;
    } else if (diaDeSemana(dia) !== 6) {
      // No marcó las dos horas de almuerzo entre semana — se asume 1h fija
      // en vez de contarla como trabajada (el sábado no aplica).
      horas -= 1;
    }
    const minutosCompensadasDia = compensadasPorDia.get(clave) ?? 0;
    const minutosIngresoEntradaDia = ingresoEntradaPorDia.get(clave) ?? 0;
    const minutosIngresoSalidaDia = ingresoSalidaPorDia.get(clave) ?? 0;
    horas += (minutosCompensadasDia + minutosIngresoEntradaDia + minutosIngresoSalidaDia) / 60;
    if (horas <= 0) continue;
    const lunes = lunesDeSemana(dia);
    const claveSemana = `${perfilId}|${lunes}`;
    const acumulado = porPersonaYSemana.get(claveSemana);
    // El faltante del día ya viene repartido en 3 cajas desde
    // descomponerCompensadoDia (Compensadas = dentro de una autorización de
    // admin, Ingreso/Finalización jornada = por fuera, por razón) — las 3 ya
    // están sumadas de vuelta en "horas" arriba, solo se reparten distinto
    // para el desglose.
    porPersonaYSemana.set(claveSemana, {
      nombre,
      horas: (acumulado?.horas ?? 0) + horas,
      // El sábado siempre fue tiempo extra por encima de la jornada entre
      // semana, nunca parte de la meta de 42h — se guarda aparte para que
      // Extra lo sume completo en vez de dejar que "rellene" un faltante
      // entre semana (ver uso más abajo).
      horasSabado: (acumulado?.horasSabado ?? 0) + (diaDeSemana(dia) === 6 ? horas : 0),
      minutosCompensados: (acumulado?.minutosCompensados ?? 0) + minutosCompensadasDia,
      minutosIngresoEntrada: (acumulado?.minutosIngresoEntrada ?? 0) + minutosIngresoEntradaDia,
      minutosIngresoSalida: (acumulado?.minutosIngresoSalida ?? 0) + minutosIngresoSalidaDia,
      horasFestivo: acumulado?.horasFestivo ?? 0,
    });
  }
  for (const [clave, credito] of creditoFestivoPorDia) {
    const [perfilId, dia, nombre] = clave.split("|");
    const lunes = lunesDeSemana(dia);
    const claveSemana = `${perfilId}|${lunes}`;
    const acumulado = porPersonaYSemana.get(claveSemana);
    porPersonaYSemana.set(claveSemana, {
      nombre: acumulado?.nombre ?? nombre,
      horas: (acumulado?.horas ?? 0) + credito,
      horasSabado: acumulado?.horasSabado ?? 0,
      minutosCompensados: acumulado?.minutosCompensados ?? 0,
      minutosIngresoEntrada: acumulado?.minutosIngresoEntrada ?? 0,
      minutosIngresoSalida: acumulado?.minutosIngresoSalida ?? 0,
      horasFestivo: (acumulado?.horasFestivo ?? 0) + credito,
    });
  }

  // Un día de vacaciones/incapacidad resta una jornada ordinaria (8.5h) de
  // la meta semanal, para no marcarlo como déficit — entre semana sola
  // (8.5h × 5 días = 42.5h) ya se alcanza la meta legal de 42h/semana, así
  // que perder un día entre semana sí puede dejar a alguien por debajo.
  // El descanso sabatino NO resta nada: el sábado siempre fue tiempo extra
  // por encima de esas 42.5h entre semana, nunca parte de la meta — así que
  // descansarlo no crea ningún faltante que compensar.
  const ausenciasPorSemana = new Map<string, { nombre: string; dias: number; horasDescuento: number }>();
  for (const a of ausencias) {
    const lunes = lunesDeSemana(a.fecha);
    const claveSemana = `${a.perfil_id}|${lunes}`;
    const acumulado = ausenciasPorSemana.get(claveSemana);
    ausenciasPorSemana.set(claveSemana, {
      nombre: a.nombre,
      dias: (acumulado?.dias ?? 0) + 1,
      horasDescuento: (acumulado?.horasDescuento ?? 0) + (a.tipo === "descanso" ? 0 : jornadaOrdinariaHoras(a.fecha)),
    });
  }

  const clavesSemana = new Set([...porPersonaYSemana.keys(), ...ausenciasPorSemana.keys()]);

  const porPersona = new Map<string, FilaPersona>();
  for (const claveSemana of clavesSemana) {
    const [perfilId, lunes] = claveSemana.split("|");
    const domingo = sumarDias(lunes, 6);
    // La semana se muestra si toca el rango (aunque haya arrancado antes del
    // rango); el total solo cuenta las semanas que arrancan dentro de él.
    if (domingo < rangoInicio || lunes >= rangoFin) continue;
    const cuentaParaEsteMes = lunes >= rangoInicio && lunes < rangoFin;
    const horas = porPersonaYSemana.get(claveSemana)?.horas ?? 0;
    const horasSabado = porPersonaYSemana.get(claveSemana)?.horasSabado ?? 0;
    const minutosCompensados = porPersonaYSemana.get(claveSemana)?.minutosCompensados ?? 0;
    const minutosIngresoEntrada = porPersonaYSemana.get(claveSemana)?.minutosIngresoEntrada ?? 0;
    const minutosIngresoSalida = porPersonaYSemana.get(claveSemana)?.minutosIngresoSalida ?? 0;
    const horasFestivo = porPersonaYSemana.get(claveSemana)?.horasFestivo ?? 0;
    const diasAusencia = ausenciasPorSemana.get(claveSemana)?.dias ?? 0;
    const nombre = porPersonaYSemana.get(claveSemana)?.nombre ?? ausenciasPorSemana.get(claveSemana)?.nombre ?? "—";
    const horasDescuentoAusencia = ausenciasPorSemana.get(claveSemana)?.horasDescuento ?? 0;
    if (!porPersona.has(perfilId)) porPersona.set(perfilId, { perfilId, nombre, semanas: [], totalHorasExtra: 0 });
    const fila = porPersona.get(perfilId)!;
    // La parte de horas extra por atención de paciente/otro motivo que NO
    // quedó reflejada en la marca real de salida (interrupción de mediodía)
    // se suma aparte — si no, esas horas quedan documentadas y visibles en
    // "Atención pac." pero nunca cuentan para el total de horas extra ni
    // para el saldo/liquidación.
    const extraAtencion = extraAtencionSinMarca.get(claveSemana) ?? 0;
    // Ojo: Extra usa metaSemanal completa (SIN el descuento por ausencia) —
    // si no, alguien con incapacidad/vacaciones que trabajó normal los días
    // que sí estuvo mostraría "horas extra" solo porque la meta se achicó,
    // sin haber trabajado de más de verdad (la hora extra real se consolida
    // el viernes en la tarde, cuando ya se llevan las 42h de la semana
    // completa — quien no llegó hasta ahí por estar incapacitado no pudo
    // haber generado extra).
    // El sábado se suma COMPLETO aparte (nunca neteado contra la meta de
    // 42h junto con el resto de la semana) — si no, un sábado trabajado con
    // una semana floja entre semana no generaba ninguna hora extra, aunque
    // el sábado en sí siempre fue tiempo extra por definición.
    const horasExtra = Math.max(0, horas - horasSabado - metaSemanal) + horasSabado + extraAtencion;
    // "Trabajadas" resta el faltante TOTAL del día (autorizado + sin
    // autorizar) — ya está sumado de vuelta en "horas", así que hay que
    // quitarlo completo, sin importar en cuál de las dos cajas cayó.
    const horasTrabajadas =
      horas - (minutosCompensados + minutosIngresoEntrada + minutosIngresoSalida) / 60 - horasFestivo;
    fila.semanas.push({
      lunes,
      horasTrabajadas,
      horas,
      horasExtra,
      diasAusencia,
      horasDescuentoAusencia,
      horasFestivo,
      minutosCompensados,
      minutosIngresoEntrada,
      minutosIngresoSalida,
      cuentaParaEsteMes,
    });
    if (cuentaParaEsteMes) fila.totalHorasExtra += horasExtra;
  }

  return Array.from(porPersona.values())
    .map((f) => ({ ...f, semanas: f.semanas.sort((a, b) => a.lunes.localeCompare(b.lunes)) }))
    .sort((a, b) => a.nombre.localeCompare(b.nombre));
}

/** Marcar la jornada (llegada, salida/entrada de almuerzo, salida final) — la
 *  IP se valida del lado del servidor (edge function marcar-asistencia), no
 *  acá, porque un dato mandado desde el navegador se podría falsificar. Al
 *  marcar llegada o salida final, el edge function devuelve una frase del
 *  día (motivadora o de agradecimiento) que hay que cerrar para continuar. */
export function Asistencia() {
  const { perfil } = useAuth();
  const [marcando, setMarcando] = useState<TipoAsistencia | null>(null);
  const [mensaje, setMensaje] = useState<{ tipo: "ok" | "error"; texto: string } | null>(null);
  const [registros, setRegistros] = useState<AsistenciaRegistro[]>([]);
  const [frase, setFrase] = useState<{ tipo: "llegada" | "salida"; texto: string; fecha: string } | null>(null);

  // Alerta administrativa: cada intento de marcar rechazado por no estar en
  // la red de la sede queda acá — para que Tomás/Sirley vean quién intentó
  // marcar sin estar físicamente presente. Se puede marcar como "leído" para
  // que desaparezca de la alerta activa sin borrarse — el historial completo
  // (leídos incluidos) queda aparte, más abajo.
  const [intentosBloqueados, setIntentosBloqueados] = useState<
    { id: string; nombre: string; tipo: TipoAsistencia; ip: string | null; creado_en: string }[]
  >([]);
  const [historialIntentos, setHistorialIntentos] = useState<
    { id: string; nombre: string; tipo: TipoAsistencia; ip: string | null; creado_en: string; leido: boolean }[]
  >([]);
  const [verHistorialIntentos, setVerHistorialIntentos] = useState(false);

  async function cargarIntentosBloqueados() {
    if (perfil?.rol !== "admin") return;
    const { data } = await supabase
      .from("asistencia_intentos_bloqueados")
      .select("id, tipo, ip, creado_en, perfiles(nombre)")
      .eq("leido", false)
      .order("creado_en", { ascending: false })
      .limit(20);
    setIntentosBloqueados(
      ((data as unknown as {
        id: string; tipo: TipoAsistencia; ip: string | null; creado_en: string; perfiles: { nombre: string } | null;
      }[]) ?? []).map((r) => ({ id: r.id, nombre: r.perfiles?.nombre ?? "—", tipo: r.tipo, ip: r.ip, creado_en: r.creado_en })),
    );
  }

  async function cargarHistorialIntentos() {
    const { data } = await supabase
      .from("asistencia_intentos_bloqueados")
      .select("id, tipo, ip, creado_en, leido, perfiles(nombre)")
      .order("creado_en", { ascending: false })
      .limit(100);
    setHistorialIntentos(
      ((data as unknown as {
        id: string; tipo: TipoAsistencia; ip: string | null; creado_en: string; leido: boolean;
        perfiles: { nombre: string } | null;
      }[]) ?? []).map((r) => ({
        id: r.id, nombre: r.perfiles?.nombre ?? "—", tipo: r.tipo, ip: r.ip, creado_en: r.creado_en, leido: r.leido,
      })),
    );
  }

  async function marcarLeidoIntento(id: string) {
    await supabase.from("asistencia_intentos_bloqueados").update({ leido: true }).eq("id", id);
    setIntentosBloqueados((prev) => prev.filter((i) => i.id !== id));
    if (verHistorialIntentos) cargarHistorialIntentos();
  }

  useEffect(() => {
    cargarIntentosBloqueados();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [perfil?.rol]);

  useEffect(() => {
    if (!verHistorialIntentos) return;
    cargarHistorialIntentos();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [verHistorialIntentos]);

  // Dashboard del día para admin: quién ha marcado y a qué hora — de un
  // vistazo, sin tener que abrir persona por persona en "Registrar
  // asistencia". Por defecto hoy, pero se puede mirar cualquier otro día.
  const [fechaDashboard, setFechaDashboard] = useState(() => fechaBogota(new Date().toISOString()));
  const [marcasDashboard, setMarcasDashboard] = useState<Record<string, Partial<Record<TipoAsistencia, string>>>>({});
  // Sede real donde marcó ese día (de la marca en sí, no la sede fija del
  // perfil) — para alguien como Sirley, que no tiene una sede fija asignada
  // y puede marcar en cualquiera de las dos, así se ve dónde estuvo hoy en
  // vez de quedar siempre en blanco.
  const [sedeDelDiaDashboard, setSedeDelDiaDashboard] = useState<Record<string, string>>({});
  // Hora de entrada autorizada ese día por persona (si admin ya la puso) —
  // para saber si una llegada distinta a la normal ya está justificada o
  // todavía hay que revisarla.
  const [horaAutorizadaDashboard, setHoraAutorizadaDashboard] = useState<Record<string, string>>({});
  const [horaSalidaAutorizadaDashboard, setHoraSalidaAutorizadaDashboard] = useState<Record<string, string>>({});
  // Quién confirmó haber leído el mensaje de llegada/salida ese día (clave
  // "perfilId|tipo") — para avisar a admin quién no lo está leyendo.
  const [frasesLeidasDashboard, setFrasesLeidasDashboard] = useState<Set<string>>(new Set());
  const [cargandoDashboard, setCargandoDashboard] = useState(true);

  async function cargarDashboardHoy() {
    setCargandoDashboard(true);
    const desde = `${fechaDashboard}T00:00:00-05:00`;
    const hasta = `${sumarDias(fechaDashboard, 1)}T00:00:00-05:00`;
    const { data } = await supabase
      .from("asistencia_registros")
      .select("perfil_id, tipo, marcado_en, sedes(nombre)")
      .gte("marcado_en", desde)
      .lt("marcado_en", hasta)
      .order("marcado_en");
    const mapa: Record<string, Partial<Record<TipoAsistencia, string>>> = {};
    const sedeDia: Record<string, string> = {};
    for (const r of (data as unknown as {
      perfil_id: string; tipo: TipoAsistencia; marcado_en: string; sedes: { nombre: string } | null;
    }[]) ?? []) {
      const entrada = (mapa[r.perfil_id] ??= {});
      if (!entrada[r.tipo]) entrada[r.tipo] = r.marcado_en;
      // La sede de la llegada manda; si no marcó llegada ese día, se queda
      // con la de la primera marca que sí tenga (por el order() de arriba).
      if (r.sedes?.nombre && (r.tipo === "llegada" || !sedeDia[r.perfil_id])) {
        sedeDia[r.perfil_id] = r.sedes.nombre;
      }
    }
    setMarcasDashboard(mapa);
    setSedeDelDiaDashboard(sedeDia);
    const { data: notasData } = await supabase
      .from("asistencia_notas_dia")
      .select("perfil_id, hora_entrada_autorizada, hora_salida_autorizada")
      .eq("fecha", fechaDashboard)
      .or("hora_entrada_autorizada.not.is.null,hora_salida_autorizada.not.is.null");
    const autorizadas: Record<string, string> = {};
    const autorizadasSalida: Record<string, string> = {};
    for (const n of (notasData as {
      perfil_id: string; hora_entrada_autorizada: string | null; hora_salida_autorizada: string | null;
    }[]) ?? []) {
      if (n.hora_entrada_autorizada) autorizadas[n.perfil_id] = n.hora_entrada_autorizada.slice(0, 5);
      if (n.hora_salida_autorizada) autorizadasSalida[n.perfil_id] = n.hora_salida_autorizada.slice(0, 5);
    }
    setHoraAutorizadaDashboard(autorizadas);
    setHoraSalidaAutorizadaDashboard(autorizadasSalida);
    const { data: leidasData } = await supabase
      .from("asistencia_frases_leidas")
      .select("perfil_id, tipo")
      .eq("fecha", fechaDashboard);
    setFrasesLeidasDashboard(
      new Set((leidasData as { perfil_id: string; tipo: string }[] ?? []).map((l) => `${l.perfil_id}|${l.tipo}`)),
    );
    setCargandoDashboard(false);
  }

  useEffect(() => {
    if (perfil?.rol !== "admin") return;
    cargarDashboardHoy();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [perfil?.rol, fechaDashboard]);

  const [metaSemanal, setMetaSemanal] = useState(42);
  const [reporte, setReporte] = useState<FilaPersona[]>([]);
  const [cargandoReporte, setCargandoReporte] = useState(true);
  const [notasPorPersona, setNotasPorPersona] = useState<
    Record<string, { fecha: string; nota: string; minutosCompensados: number }[]>
  >({});
  const [historialTardanzasPorPersona, setHistorialTardanzasPorPersona] = useState<
    Record<string, { fecha: string; texto: string; tipo: "entrada_tarde" | "salida_temprana" }[]>
  >({});
  const [ausenciasPorPersona, setAusenciasPorPersona] = useState<
    Record<string, { fecha: string; tipo: "vacaciones" | "incapacidad" | "descanso" }[]>
  >({});

  // El reporte se puede ver por mes calendario o por período de liquidación
  // real (ej. 31 ago - 27 sept) — el ciclo de pago no coincide con el mes.
  const [periodosLiquidacion, setPeriodosLiquidacion] = useState<PeriodoLiquidacion[]>([]);
  const [periodoReporteId, setPeriodoReporteId] = useState("");
  const [etiquetaPeriodoNueva, setEtiquetaPeriodoNueva] = useState("");
  const [inicioPeriodoNuevo, setInicioPeriodoNuevo] = useState("");
  const [finPeriodoNuevo, setFinPeriodoNuevo] = useState("");
  const [guardandoPeriodo, setGuardandoPeriodo] = useState(false);
  const [errorPeriodoLiq, setErrorPeriodoLiq] = useState<string | null>(null);

  // Festivos de Colombia — aplican parejo a todo el mundo, no se marcan
  // persona por persona.
  const [festivos, setFestivos] = useState<FestivoColombia[]>([]);
  const [fechaFestivoNueva, setFechaFestivoNueva] = useState("");
  const [nombreFestivoNuevo, setNombreFestivoNuevo] = useState("");
  const [guardandoFestivo, setGuardandoFestivo] = useState(false);
  const [errorFestivo, setErrorFestivo] = useState<string | null>(null);

  // Registro administrativo: admin carga/corrige la asistencia de cualquier
  // persona (para cargar retroactivo un período completo) y deja notas por
  // día explicando horas fuera de lo normal — inserta directo a la tabla
  // (RLS lo permite solo a admin), sin pasar por el edge function de
  // marcado en vivo, que no aplica acá.
  const [personas, setPersonas] = useState<
    {
      id: string;
      nombre: string;
      sede_id: string | null;
      sedeNombre: string | null;
      saldoAnterior: number;
      saldoAnteriorFecha: string | null;
    }[]
  >([]);
  const [personaAdminId, setPersonaAdminId] = useState("");
  const [fechaAdmin, setFechaAdmin] = useState(() => fechaBogota(new Date().toISOString()));

  // Reporte de tardanzas por sede — para procesos disciplinarios. Reusa
  // construirHistorialTardanzas (misma lógica que ya se ve en el reporte de
  // horas, con horas autorizadas y jornada de sábado ya tenidas en cuenta),
  // nunca una cuenta aparte que pudiera no cuadrar con lo que la persona ya
  // vio reflejado en su liquidación.
  const [sedeTardanzas, setSedeTardanzas] = useState("Clínica Las Américas");
  const [inicioTardanzas, setInicioTardanzas] = useState(() => sumarDias(fechaBogota(new Date().toISOString()), -30));
  const [finTardanzas, setFinTardanzas] = useState(() => fechaBogota(new Date().toISOString()));
  const [cargandoTardanzas, setCargandoTardanzas] = useState(false);
  const [resumenTardanzas, setResumenTardanzas] = useState<
    { perfilId: string; nombre: string; veces: number; detalle: { fecha: string; texto: string }[] }[]
  >([]);

  async function cargarResumenTardanzas() {
    setCargandoTardanzas(true);
    const desde = `${inicioTardanzas}T00:00:00-05:00`;
    const hasta = `${sumarDias(finTardanzas, 1)}T00:00:00-05:00`;
    const { data: marcasData } = await supabase
      .from("asistencia_registros")
      .select("perfil_id, tipo, marcado_en")
      .gte("marcado_en", desde)
      .lt("marcado_en", hasta)
      .order("marcado_en");
    const { data: notasData } = await supabase
      .from("asistencia_notas_dia")
      .select("perfil_id, fecha, minutos_compensados, hora_entrada_autorizada, hora_salida_autorizada")
      .gte("fecha", inicioTardanzas)
      .lte("fecha", finTardanzas);
    const filas = (marcasData as { perfil_id: string; tipo: TipoAsistencia; marcado_en: string }[]) ?? [];
    const notasRows =
      (notasData as {
        perfil_id: string;
        fecha: string;
        minutos_compensados: number;
        hora_entrada_autorizada: string | null;
        hora_salida_autorizada: string | null;
      }[]) ?? [];
    const historial = construirHistorialTardanzas(filas, notasRows);
    const idsDeLaSede = new Set(personas.filter((p) => p.sedeNombre === sedeTardanzas).map((p) => p.id));
    const porPersona = new Map<string, { fecha: string; texto: string }[]>();
    for (const h of historial) {
      if (h.tipo !== "entrada_tarde") continue; // solo llegadas tarde, no salidas
      if (!idsDeLaSede.has(h.perfil_id)) continue;
      if (h.fecha < inicioTardanzas || h.fecha > finTardanzas) continue;
      (porPersona.get(h.perfil_id) ?? porPersona.set(h.perfil_id, []).get(h.perfil_id)!).push({ fecha: h.fecha, texto: h.texto });
    }
    const nombrePorId = new Map(personas.map((p) => [p.id, p.nombre]));
    const resumen = Array.from(porPersona.entries())
      .map(([perfilId, detalle]) => ({
        perfilId,
        nombre: nombrePorId.get(perfilId) ?? "—",
        veces: detalle.length,
        detalle: detalle.sort((a, b) => a.fecha.localeCompare(b.fecha)),
      }))
      .sort((a, b) => b.veces - a.veces);
    setResumenTardanzas(resumen);
    setCargandoTardanzas(false);
  }

  function imprimirResumenTardanzas() {
    const filas = resumenTardanzas
      .map(
        (r) => `<tr>
          <td>${escPdf(r.nombre)}</td>
          <td class="num">${r.veces}</td>
          <td>${r.detalle.map((d) => `${formatFechaLarga(d.fecha)}: ${escPdf(d.texto)}`).join("<br/>")}</td>
        </tr>`,
      )
      .join("");
    const html = `<!doctype html>
      <html>
        <head>
          <meta charset="utf-8" />
          <title>Reporte de tardanzas — ${escPdf(sedeTardanzas)}</title>
          <style>
            body { font-family: Arial, sans-serif; padding: 24px; color: #2a2438; }
            h1 { font-size: 18px; margin-bottom: 4px; }
            .subtitulo { color: #777; font-size: 12px; margin-bottom: 20px; }
            table { width: 100%; border-collapse: collapse; font-size: 12px; }
            th, td { padding: 6px 8px; border-bottom: 1px solid #eee; text-align: left; vertical-align: top; }
            th { color: #888; font-weight: 500; }
            td.num { text-align: center; font-weight: 600; }
            .btn-imprimir { margin-bottom: 16px; }
            @media print { .btn-imprimir { display: none; } }
          </style>
        </head>
        <body>
          <button class="btn-imprimir" onclick="window.print()">Imprimir / Guardar PDF</button>
          <h1>Reporte de tardanzas — ${escPdf(sedeTardanzas)}</h1>
          <p class="subtitulo">Del ${formatFechaLarga(inicioTardanzas)} al ${formatFechaLarga(finTardanzas)}</p>
          <table>
            <thead><tr><th>Nombre</th><th>Veces tarde</th><th>Detalle</th></tr></thead>
            <tbody>${filas || `<tr><td colspan="3">Sin tardanzas en este rango.</td></tr>`}</tbody>
          </table>
        </body>
      </html>`;
    const ventana = window.open("", "_blank");
    if (!ventana) {
      window.alert("El navegador bloqueó la ventana emergente. Habilítala para poder descargar el PDF.");
      return;
    }
    ventana.document.write(html);
    ventana.document.close();
    ventana.focus();
  }
  // Evita que una carga vieja (de un día/persona que ya se dejó de ver)
  // pise en el formulario los datos del día que se está viendo ahora si
  // llega tarde — ver cargarMarcasPersona.
  const cargaAdminRef = useRef("");
  const [marcasPersona, setMarcasPersona] = useState<AsistenciaRegistro[]>([]);
  const [notaPersona, setNotaPersona] = useState("");
  const [notaOriginal, setNotaOriginal] = useState("");
  const [esCompensado, setEsCompensado] = useState(false);
  const [esCompensadoOriginal, setEsCompensadoOriginal] = useState(false);
  // Minutos de faltante del día (para un día con marcas reales) — valor
  // neutral: todavía no se sabe si queda compensado o descontado, eso
  // depende de si se autoriza una hora de entrada/salida más abajo.
  const [minutosFaltanteDia, setMinutosFaltanteDia] = useState(0);
  // Hora en la que admin autoriza puntualmente que empiece a contar la
  // jornada ese día (ej. reunión desde las 8am, alguien autorizado a
  // entrar a las 10am) — llegar antes de esto no suma horas de más.
  const [horaEntradaAutorizada, setHoraEntradaAutorizada] = useState("");
  const [horaEntradaAutorizadaOriginal, setHoraEntradaAutorizadaOriginal] = useState("");
  // Igual que arriba pero para la salida — no cambia el cálculo de horas
  // (salir temprano de verdad resta horas trabajadas; para perdonar eso está
  // "Compensado de tiempo"), solo apaga la alerta del dashboard una vez
  // revisada.
  const [horaSalidaAutorizada, setHoraSalidaAutorizada] = useState("");
  const [horaSalidaAutorizadaOriginal, setHoraSalidaAutorizadaOriginal] = useState("");
  // Para dejar "Compensado" programado ANTES de que la persona marque ese
  // día (ej. hoy programar mañana) — como todavía no hay llegada/salida
  // reales, no se puede calcular el faltante solo, así que se escribe a
  // mano. Una vez la persona marque, recalcularCompensadoDia lo recalcula
  // contra las marcas reales y corrige el número solo, sin volver acá.
  const [minutosCompensadoManual, setMinutosCompensadoManual] = useState("");
  const [minutosCompensadoManualOriginal, setMinutosCompensadoManualOriginal] = useState("");
  const [ausenciaPersona, setAusenciaPersona] = useState<{
    id: string;
    tipo: "vacaciones" | "incapacidad" | "descanso";
  } | null>(null);
  const [horaNueva, setHoraNueva] = useState<Record<TipoAsistencia, string>>(() =>
    horasPorDefecto(fechaBogota(new Date().toISOString())),
  );
  const [guardandoAdmin, setGuardandoAdmin] = useState(false);
  const [errorAdmin, setErrorAdmin] = useState<string | null>(null);

  // Listado aparte de control de vacaciones/incapacidades/descansos —
  // independiente del reporte de horas, para verlos todos juntos por mes.
  const [controlMes, setControlMes] = useState(() => new Date().toISOString().slice(0, 7));
  const [controlAusencias, setControlAusencias] = useState<
    { perfil_id: string; nombre: string; fecha: string; tipo: "vacaciones" | "incapacidad" | "descanso" }[]
  >([]);

  // Solicitudes de horas extra por atención de un paciente fuera de la
  // jornada normal — antes se avisaba por un grupo de WhatsApp aparte y no
  // quedaba nada registrado. Al finalizar la solicitud se carga sola la
  // hora de salida real de cada colaborador involucrado.
  const [doctoras, setDoctoras] = useState<Doctora[]>([]);
  const [solicitudesHE, setSolicitudesHE] = useState<
    (SolicitudHorasExtra & { colaboradores: (ColaboradorHorasExtra & { nombre: string })[] })[]
  >([]);
  const [heFecha, setHeFecha] = useState(() => fechaBogota(new Date().toISOString()));
  // Editable en vez de fijarse siempre a "ahora" — para poder cargar
  // retroactivo (ej. días después) sin que quede la hora de cuando se tipeó
  // en el sistema en vez de la hora real en que pasó.
  const [heHoraIngreso, setHeHoraIngreso] = useState(() => horaBogotaAhora());
  const [heDoctoraId, setHeDoctoraId] = useState("");
  const [heColaboradoresIds, setHeColaboradoresIds] = useState<string[]>([]);
  // Horas extra que no son por atención de un paciente (ej. una visita
  // sorpresa de la secretaría de salud) — quita la exigencia de doctora y
  // nombre de paciente, dejando "motivo" como el único lugar para explicar.
  const [heOtroMotivo, setHeOtroMotivo] = useState(false);
  const [hePacienteNombre, setHePacienteNombre] = useState("");
  const [heMotivo, setHeMotivo] = useState("");
  const [guardandoHE, setGuardandoHE] = useState(false);
  const [errorHE, setErrorHE] = useState<string | null>(null);
  const [finalizarForm, setFinalizarForm] = useState<
    Record<string, { pacientePago: boolean | null; seAgendoCita: boolean | null; tareas: Record<string, string> }>
  >({});
  const [guardandoFinalizarHE, setGuardandoFinalizarHE] = useState<string | null>(null);
  // Marcas reales de asistencia (salida_almuerzo y salida) de cada
  // colaborador de una solicitud ABIERTA, para la fecha de esa solicitud —
  // clave "perfilId|fecha". La salida ya no se escribe a mano: se toma de
  // acá (cuál de las dos según tipoInterrupcionHE). Si la que corresponde no
  // está, esa persona todavía no puede finalizarse (no ha marcado salida).
  const [marcasRealesHE, setMarcasRealesHE] = useState<
    Record<string, { salida_almuerzo?: { id: string; marcado_en: string }; salida?: { id: string; marcado_en: string } }>
  >({});

  // Horas extra de atención acumuladas por persona y semana (a partir de las
  // solicitudes finalizadas de arriba) — se muestran aparte en el reporte
  // para diferenciarlas del resto de horas trabajadas normales.
  const [extraAtencionPorPersonaYSemana, setExtraAtencionPorPersonaYSemana] = useState<Record<string, number>>({});
  const [extraAtencionPorPersonaYDia, setExtraAtencionPorPersonaYDia] = useState<Record<string, number>>({});
  const [extraAtencionMotivoPorPersonaYDia, setExtraAtencionMotivoPorPersonaYDia] = useState<Record<string, string>>({});
  // Solo la parte de extraAtencionPorPersonaYSemana que NO quedó reflejada en
  // la marca real de salida (interrupción de mediodía) — la misma que se le
  // suma a horasExtra en armarReporteHoras. Se usa para que "Totales" cuadre
  // con Trabajadas + Compensadas + Atención pac., sin sumar dos veces el caso
  // de fin de jornada (ese ya está dentro de "Trabajadas" vía la marca real).
  const [extraAtencionSinMarcaPorPersonaYSemana, setExtraAtencionSinMarcaPorPersonaYSemana] = useState<Record<string, number>>({});

  async function cargarPersonas() {
    // Operación también necesita esta lista para elegir colaboradores en
    // "Horas extra por atención de paciente" — el resto de usos de `personas`
    // (correcciones manuales, dashboard del día) siguen ocultos para ellos
    // porque esas secciones de abajo se quedan admin-only.
    if (perfil?.rol !== "admin" && perfil?.rol !== "operacion") return;
    const { data } = await supabase
      .from("perfiles")
      // El laboratorio externo (ej. Ruby) no marca asistencia por sede — se
      // excluye acá para que no aparezca en las correcciones manuales, en
      // las horas extra por atención ni en el dashboard del día.
      .select("id, nombre, sede_id, sedes(nombre), saldo_horas_extra_anterior, saldo_horas_extra_anterior_fecha")
      .neq("rol", "laboratorio")
      .eq("activo", true)
      .order("nombre");
    const rows =
      (data as unknown as {
        id: string; nombre: string; sede_id: string | null; sedes: { nombre: string } | null;
        saldo_horas_extra_anterior: number; saldo_horas_extra_anterior_fecha: string | null;
      }[]) ?? [];
    const filas = rows.map((p) => ({
      id: p.id,
      nombre: p.nombre,
      sede_id: p.sede_id,
      sedeNombre: p.sedes?.nombre ?? null,
      saldoAnterior: Number(p.saldo_horas_extra_anterior),
      saldoAnteriorFecha: p.saldo_horas_extra_anterior_fecha,
    }));
    setPersonas(filas);
    // Solo admin usa "Registro administrativo" (más abajo) — a operación no
    // le hace falta preseleccionar a nadie ahí.
    if (perfil?.rol === "admin" && filas.length > 0) setPersonaAdminId((prev) => prev || filas[0].id);
  }

  useEffect(() => {
    cargarPersonas();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [perfil?.rol]);

  async function cargarMarcasPersona() {
    if (!personaAdminId) return;
    // Si mientras estas consultas están en vuelo el admin ya cambió de día o
    // de persona (ej. revisando varios días seguidos rápido), esta carga
    // queda vieja — sin este freno, sus datos podían llegar DESPUÉS que los
    // del día que sí se está viendo ahora y pisar el formulario con la
    // información de un día distinto; si en ese momento se guarda sin
    // notarlo, se graba en el día equivocado. Se descarta en silencio.
    const clave = `${personaAdminId}|${fechaAdmin}`;
    cargaAdminRef.current = clave;
    const desde = `${fechaAdmin}T00:00:00-05:00`;
    const hasta = `${sumarDias(fechaAdmin, 1)}T00:00:00-05:00`;
    const { data } = await supabase
      .from("asistencia_registros")
      .select("*")
      .eq("perfil_id", personaAdminId)
      .gte("marcado_en", desde)
      .lt("marcado_en", hasta)
      .order("marcado_en");
    const marcas = (data as AsistenciaRegistro[]) ?? [];
    const { data: nota } = await supabase
      .from("asistencia_notas_dia")
      .select("nota, hora_entrada_autorizada, hora_salida_autorizada")
      .eq("perfil_id", personaAdminId)
      .eq("fecha", fechaAdmin)
      .maybeSingle();
    const minutosCompensados = await recalcularCompensadoDia(personaAdminId, fechaAdmin);
    const { data: ausencia } = await supabase
      .from("asistencia_ausencias")
      .select("id, tipo")
      .eq("perfil_id", personaAdminId)
      .eq("fecha", fechaAdmin)
      .maybeSingle();
    if (cargaAdminRef.current !== clave) return;
    setMarcasPersona(marcas);
    setNotaPersona(nota?.nota ?? "");
    setNotaOriginal(nota?.nota ?? "");
    setEsCompensado(minutosCompensados > 0);
    setEsCompensadoOriginal(minutosCompensados > 0);
    setMinutosFaltanteDia(minutosCompensados);
    // Si ese día no hay llegada y salida cargadas todavía, "compensado" no se
    // pudo calcular solo — lo que haya guardado es el estimado escrito a mano.
    const hayLlegadaYSalida = marcas.some((m) => m.tipo === "llegada") && marcas.some((m) => m.tipo === "salida");
    const manual = !hayLlegadaYSalida && minutosCompensados > 0 ? String(minutosCompensados) : "";
    setMinutosCompensadoManual(manual);
    setMinutosCompensadoManualOriginal(manual);
    const horaAutorizada = nota?.hora_entrada_autorizada?.slice(0, 5) ?? "";
    setHoraEntradaAutorizada(horaAutorizada);
    setHoraEntradaAutorizadaOriginal(horaAutorizada);
    const horaSalidaAutorizadaValor = nota?.hora_salida_autorizada?.slice(0, 5) ?? "";
    setHoraSalidaAutorizada(horaSalidaAutorizadaValor);
    setHoraSalidaAutorizadaOriginal(horaSalidaAutorizadaValor);
    setAusenciaPersona(ausencia ?? null);
  }

  useEffect(() => {
    cargarMarcasPersona();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [personaAdminId, fechaAdmin]);

  useEffect(() => {
    setHoraNueva(horasPorDefecto(fechaAdmin));
  }, [fechaAdmin]);

  async function agregarMarcaPersona(tipo: TipoAsistencia) {
    const persona = personas.find((p) => p.id === personaAdminId);
    if (!persona) return;
    setGuardandoAdmin(true);
    setErrorAdmin(null);
    const marcadoEn = new Date(`${fechaAdmin}T${horaNueva[tipo]}:00-05:00`).toISOString();
    const { error } = await supabase.from("asistencia_registros").insert({
      perfil_id: persona.id,
      sede_id: persona.sede_id,
      tipo,
      marcado_en: marcadoEn,
    });
    setGuardandoAdmin(false);
    if (error) {
      setErrorAdmin(error.message);
      return;
    }
    await cargarMarcasPersona();
    cargarReporte();
    cargarDashboardHoy();
  }

  async function eliminarMarcaPersona(id: string) {
    setErrorAdmin(null);
    const { error } = await supabase.from("asistencia_registros").delete().eq("id", id);
    if (error) {
      setErrorAdmin(error.message);
      return;
    }
    await cargarMarcasPersona();
    cargarReporte();
    cargarDashboardHoy();
  }

  async function guardarNotaPersona() {
    // El check de "compensado" no pide un número — calcula solo cuánto le
    // faltó ese día contra la jornada ordinaria (8.5h entre semana, 4h
    // sábado) y ese faltante se suma de vuelta a las horas de la semana en
    // el reporte, para no descontarlo dos veces (ya estaba a su favor de un
    // período anterior).
    // Si todavía no hay llegada y salida cargadas ese día (ej. se está
    // programando de un día para otro, antes de que la persona marque), no
    // se puede calcular el faltante solo — se usa el estimado escrito a
    // mano. Una vez la persona marque, recalcularCompensadoDia lo corrige
    // solo contra las horas reales la próxima vez que se abra este día.
    const hayLlegadaYSalida = marcasPersona.some((m) => m.tipo === "llegada") && marcasPersona.some((m) => m.tipo === "salida");
    if (esCompensado && !hayLlegadaYSalida && !minutosCompensadoManual.trim()) {
      setErrorAdmin(
        'Todavía no hay llegada y salida cargadas ese día — escribe cuántos minutos aproximados vas a compensarle (se ajusta solo cuando la persona marque).',
      );
      return;
    }
    setGuardandoAdmin(true);
    setErrorAdmin(null);
    const minutosCompensados = esCompensado
      ? hayLlegadaYSalida
        ? Math.round(
            Math.max(
              0,
              jornadaOrdinariaHoras(fechaAdmin) - horasTrabajadasDeMarcas(marcasPersona, fechaAdmin, horaEntradaAutorizada || null),
            ) * 60,
          )
        : Math.max(0, Math.round(Number(minutosCompensadoManual) || 0))
      : 0;
    const { error } = await supabase.from("asistencia_notas_dia").upsert(
      {
        perfil_id: personaAdminId,
        fecha: fechaAdmin,
        nota: notaPersona.trim(),
        minutos_compensados: minutosCompensados,
        hora_entrada_autorizada: horaEntradaAutorizada || null,
        hora_salida_autorizada: horaSalidaAutorizada || null,
        created_by: perfil?.id ?? null,
      },
      { onConflict: "perfil_id,fecha" },
    );
    setGuardandoAdmin(false);
    if (error) {
      setErrorAdmin(error.message);
      return;
    }
    setNotaOriginal(notaPersona.trim());
    setEsCompensadoOriginal(esCompensado);
    setHoraEntradaAutorizadaOriginal(horaEntradaAutorizada);
    setHoraSalidaAutorizadaOriginal(horaSalidaAutorizada);
    setMinutosCompensadoManualOriginal(minutosCompensadoManual);
    cargarReporte();
    cargarDashboardHoy();
  }

  async function marcarAusencia(tipo: "vacaciones" | "incapacidad" | "descanso") {
    setGuardandoAdmin(true);
    setErrorAdmin(null);
    const { data, error } = await supabase
      .from("asistencia_ausencias")
      .upsert(
        { perfil_id: personaAdminId, fecha: fechaAdmin, tipo, created_by: perfil?.id ?? null },
        { onConflict: "perfil_id,fecha" },
      )
      .select("id, tipo")
      .single();
    setGuardandoAdmin(false);
    if (error) {
      setErrorAdmin(error.message);
      return;
    }
    setAusenciaPersona(data);
    cargarReporte();
    cargarControlAusencias();
  }

  async function quitarAusencia() {
    if (!ausenciaPersona) return;
    setGuardandoAdmin(true);
    setErrorAdmin(null);
    const { error } = await supabase.from("asistencia_ausencias").delete().eq("id", ausenciaPersona.id);
    setGuardandoAdmin(false);
    if (error) {
      setErrorAdmin(error.message);
      return;
    }
    setAusenciaPersona(null);
    cargarReporte();
    cargarControlAusencias();
  }

  async function cargarRegistros() {
    if (!perfil) return;
    const hoy = fechaBogota(new Date().toISOString());
    const desde = `${hoy}T00:00:00-05:00`;
    const hasta = `${sumarDias(hoy, 1)}T00:00:00-05:00`;
    const { data } = await supabase
      .from("asistencia_registros")
      .select("*")
      .eq("perfil_id", perfil.id)
      .gte("marcado_en", desde)
      .lt("marcado_en", hasta)
      .order("marcado_en", { ascending: false });
    setRegistros((data as AsistenciaRegistro[]) ?? []);
  }

  useEffect(() => {
    cargarRegistros();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [perfil?.id]);

  useEffect(() => {
    supabase
      .from("precios_config")
      .select("valor")
      .eq("clave", "horas_semana_meta")
      .maybeSingle()
      .then(({ data }) => {
        if (data) setMetaSemanal(Number(data.valor));
      });
  }, []);

  // Rango real que se está mostrando: el período de liquidación elegido
  // (ej. 31 ago - 27 sept, que no coincide con el mes calendario).
  function rangoReporte(): { inicio: string; fin: string } | null {
    const p = periodosLiquidacion.find((x) => x.id === periodoReporteId);
    if (!p) return null;
    return { inicio: p.fecha_inicio, fin: sumarDias(p.fecha_fin, 1) };
  }

  async function cargarReporte() {
    const rango = rangoReporte();
    if (!rango) {
      setReporte([]);
      setCargandoReporte(false);
      return;
    }
    setCargandoReporte(true);
    // Se pide con 8 días de colchón a cada lado para que las semanas que
    // cruzan el borde del rango queden completas (armarReporteHoras las
    // filtra después por si el lunes de cada semana cae dentro o no).
    const desde = sumarDias(rango.inicio, -8);
    const hasta = sumarDias(rango.fin, 8);
    const { data } = await supabase
      .from("asistencia_registros")
      .select("perfil_id, tipo, marcado_en, perfiles(nombre)")
      // -05:00 explícito: sin esto, Postgres interpreta la fecha sola como
      // medianoche UTC (no medianoche Bogotá), corriendo el corte 5 horas —
      // el colchón de 8 días de arriba lo disimula, pero mejor no depender
      // de eso. order() hace determinista cuál marca "gana" si algún día
      // llega a quedar más de una del mismo tipo (ver armarReporteHoras).
      .gte("marcado_en", `${desde}T00:00:00-05:00`)
      .lt("marcado_en", `${hasta}T00:00:00-05:00`)
      .order("marcado_en");
    const filas = ((data as unknown as { perfil_id: string; tipo: TipoAsistencia; marcado_en: string; perfiles: { nombre: string } | null }[]) ?? []).map(
      (r) => ({ perfil_id: r.perfil_id, tipo: r.tipo, marcado_en: r.marcado_en, nombre: r.perfiles?.nombre ?? "—" }),
    );

    const { data: ausenciasData } = await supabase
      .from("asistencia_ausencias")
      .select("perfil_id, fecha, tipo, perfiles!asistencia_vacaciones_perfil_id_fkey(nombre)")
      .gte("fecha", desde)
      .lt("fecha", hasta);
    const ausenciasRows =
      (ausenciasData as unknown as {
        perfil_id: string;
        fecha: string;
        tipo: "vacaciones" | "incapacidad" | "descanso";
        perfiles: { nombre: string } | null;
      }[]) ?? [];
    const ausencias: AusenciaReporte[] = ausenciasRows.map((a) => ({
      perfil_id: a.perfil_id,
      fecha: a.fecha,
      nombre: a.perfiles?.nombre ?? "—",
      tipo: a.tipo,
    }));
    const ausenciasAgrupadas: Record<string, { fecha: string; tipo: "vacaciones" | "incapacidad" | "descanso" }[]> = {};
    for (const a of ausenciasRows) {
      (ausenciasAgrupadas[a.perfil_id] ??= []).push({ fecha: a.fecha, tipo: a.tipo });
    }
    setAusenciasPorPersona(ausenciasAgrupadas);

    const { data: notas } = await supabase
      .from("asistencia_notas_dia")
      .select("perfil_id, fecha, nota, minutos_compensados, hora_entrada_autorizada, hora_salida_autorizada")
      .gte("fecha", desde)
      .lt("fecha", hasta);
    const notasRows =
      (notas as {
        perfil_id: string; fecha: string; nota: string; minutos_compensados: number;
        hora_entrada_autorizada: string | null; hora_salida_autorizada: string | null;
      }[]) ?? [];
    // Solo notas con texto de verdad — una fila sin nota pero con
    // minutos_compensados > 0 es el valor que recalcularCompensadoDia dejó
    // guardado solo con ABRIR el día en "Registro administrativo" (no
    // significa que de verdad esté autorizado/perdonado); mostrarla acá como
    // "(+Xmin comp.)" sin más contexto duplicaba y contradecía el renglón de
    // Llegó/Salió de abajo, que sí refleja si en realidad se perdonó o no.
    const notasAgrupadas: Record<string, { fecha: string; nota: string; minutosCompensados: number }[]> = {};
    for (const n of notasRows) {
      if (n.nota && n.nota.trim()) {
        (notasAgrupadas[n.perfil_id] ??= []).push({ fecha: n.fecha, nota: n.nota, minutosCompensados: n.minutos_compensados });
      }
    }
    setNotasPorPersona(notasAgrupadas);
    const historialTardanzasAgrupado: Record<string, { fecha: string; texto: string; tipo: "entrada_tarde" | "salida_temprana" }[]> = {};
    for (const h of construirHistorialTardanzas(filas, notasRows)) {
      (historialTardanzasAgrupado[h.perfil_id] ??= []).push({ fecha: h.fecha, texto: h.texto, tipo: h.tipo });
    }
    setHistorialTardanzasPorPersona(historialTardanzasAgrupado);
    const compensaciones = construirCompensaciones(filas, notasRows);
    const autorizaciones: AutorizacionReporte[] = notasRows
      .filter((n) => n.hora_entrada_autorizada)
      .map((n) => ({ perfil_id: n.perfil_id, fecha: n.fecha, hora: n.hora_entrada_autorizada as string }));

    const { data: festivosData } = await supabase.from("festivos_colombia").select("fecha").gte("fecha", desde).lt("fecha", hasta);
    const festivosSet = new Set((festivosData ?? []).map((f) => f.fecha as string));

    // Horas extra por atención de paciente ya cargadas (ver sección de
    // solicitudes arriba) — ver separarExtraAtencion para la distinción
    // entre lo que ya quedó reflejado en la marca real de salida (fin de
    // jornada) y lo que no (interrupción de mediodía, "otro motivo").
    const { data: heData } = await supabase
      .from("asistencia_horas_extra_colaboradores")
      .select("perfil_id, hora_salida, asistencia_horas_extra(fecha, hora_ingreso_consultorio, paciente_nombre, motivo)")
      .not("hora_salida", "is", null);
    const { total: extraAtencion, sinMarca: extraAtencionSinMarca, porDia: extraAtencionDia, motivoPorDia: extraAtencionMotivoDia } =
      separarExtraAtencion((heData as unknown as HeColabRow[]) ?? [], filas, desde, hasta);
    setExtraAtencionPorPersonaYSemana(Object.fromEntries(extraAtencion));
    setExtraAtencionPorPersonaYDia(Object.fromEntries(extraAtencionDia));
    setExtraAtencionMotivoPorPersonaYDia(Object.fromEntries(extraAtencionMotivoDia));
    setExtraAtencionSinMarcaPorPersonaYSemana(Object.fromEntries(extraAtencionSinMarca));

    setReporte(
      armarReporteHoras(
        filas, ausencias, compensaciones, autorizaciones, festivosSet, rango.inicio, rango.fin, metaSemanal,
        extraAtencionSinMarca,
      ),
    );
    setCargandoReporte(false);
  }

  useEffect(() => {
    cargarReporte();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [metaSemanal, periodoReporteId]);

  // PDF de la liquidación del período que se está viendo, con un espacio de
  // firma por persona junto a sus horas compensadas/incapacidades — para
  // que cada quien firme que está de acuerdo con lo que se le está pagando.
  function descargarReportePdf() {
    const rango = rangoReporte();
    const etiquetaRango = periodosLiquidacion.find((p) => p.id === periodoReporteId)?.etiqueta ?? "Período";

    const bloques = reporte
      .map((fila) => {
        const filasSemana = fila.semanas
          .map(
            (s) => `<tr class="${s.cuentaParaEsteMes ? "" : "fuera"}">
              <td>${s.lunes} — ${sumarDias(s.lunes, 6)}</td>
              <td class="num">${s.horasTrabajadas.toFixed(1)}</td>
              <td class="num">${s.minutosCompensados > 0 ? (s.minutosCompensados / 60).toFixed(1) : "—"}</td>
              <td class="num">${s.horasFestivo > 0 ? "+" + s.horasFestivo.toFixed(1) : "—"}</td>
              <td class="num">${
                (extraAtencionPorPersonaYSemana[`${fila.perfilId}|${s.lunes}`] ?? 0) > 0
                  ? (extraAtencionPorPersonaYSemana[`${fila.perfilId}|${s.lunes}`] ?? 0).toFixed(1)
                  : "—"
              }</td>
              <td class="num">${s.horasDescuentoAusencia > 0 ? "+" + s.horasDescuentoAusencia.toFixed(1) : "—"}</td>
              <td class="num tot">${(
                s.horas + s.horasDescuentoAusencia + (extraAtencionSinMarcaPorPersonaYSemana[`${fila.perfilId}|${s.lunes}`] ?? 0)
              ).toFixed(1)}</td>
              <td class="num">${s.horasExtra > 0 ? s.horasExtra.toFixed(1) : "—"}</td>
              <td class="num">${s.minutosIngresoEntrada > 0 ? (s.minutosIngresoEntrada / 60).toFixed(1) : "—"}</td>
              <td class="num">${s.minutosIngresoSalida > 0 ? (s.minutosIngresoSalida / 60).toFixed(1) : "—"}</td>
            </tr>`,
          )
          .join("");
        const COLOR_AUSENCIA_HEX: Record<"vacaciones" | "incapacidad" | "descanso", string> = {
          vacaciones: "#0369a1",
          incapacidad: "#e11d48",
          descanso: "#ea580c",
        };
        const observaciones = [
          ...(ausenciasPorPersona[fila.perfilId] ?? []).map((a) => ({
            fecha: a.fecha,
            texto: ETIQUETAS_AUSENCIA[a.tipo],
            color: COLOR_AUSENCIA_HEX[a.tipo],
          })),
          ...(notasPorPersona[fila.perfilId] ?? []).map((n) => ({
            fecha: n.fecha,
            texto: n.nota + (n.minutosCompensados > 0 ? ` (+${n.minutosCompensados}min comp.)` : ""),
            color: "#666",
          })),
          ...Object.entries(extraAtencionPorPersonaYDia)
            .filter(([clave]) => clave.startsWith(`${fila.perfilId}|`))
            .map(([clave, horas]) => ({
              fecha: clave.split("|")[1],
              texto: `${Math.round(horas * 60)} minutos extra acumulados por ${extraAtencionMotivoPorPersonaYDia[clave] ?? "atención de paciente"}`,
              color: "#db2777",
            })),
          ...(historialTardanzasPorPersona[fila.perfilId] ?? []).map((h) => ({
            fecha: h.fecha,
            texto: h.texto,
            color: h.tipo === "salida_temprana" ? "#2563eb" : "#b45309",
          })),
        ].sort((a, b) => a.fecha.localeCompare(b.fecha));
        const observacionesHtml =
          observaciones.length > 0
            ? `<div class="obs">${observaciones
                .map((o) => `<p style="color:${o.color}"><strong>${formatFechaLarga(o.fecha)}:</strong> ${escPdf(o.texto)}</p>`)
                .join("")}</div>`
            : "";
        return `<div class="persona">
          <div class="col-tabla">
            <div class="nombre-linea">
              <strong>${escPdf(fila.nombre)}</strong>
              <span>Horas extra: <strong>${fila.totalHorasExtra.toFixed(1)} h</strong></span>
            </div>
            <table>
              <thead><tr><th>Semana</th><th>Trabaj.</th><th>Comp.</th><th>Festivo</th><th>Atención</th><th>Ausencia</th><th>Total</th><th>Extra</th><th>Ingreso</th><th>Finaliz.</th></tr></thead>
              <tbody>${filasSemana}</tbody>
            </table>
            ${observacionesHtml}
          </div>
          <div class="col-firma">
            <p class="titulo-firma">Confirmo que estoy de acuerdo con esta liquidación de horas.</p>
            <div class="linea-firma">Firma</div>
            <div class="linea-firma">Fecha</div>
          </div>
        </div>`;
      })
      .join("");

    const html = `<!doctype html>
      <html>
        <head>
          <meta charset="utf-8" />
          <title>Liquidación de horas — ${escPdf(etiquetaRango)}</title>
          <style>
            body { font-family: Arial, sans-serif; padding: 24px; color: #2a2438; }
            h1 { font-size: 18px; margin-bottom: 4px; }
            .subtitulo { color: #777; font-size: 12px; margin-bottom: 20px; }
            .persona { display: flex; gap: 24px; border: 1px solid #ddd; border-radius: 8px; padding: 14px; margin-bottom: 16px; page-break-inside: avoid; }
            .col-tabla { flex: 2; }
            .col-firma { flex: 1; border-left: 1px dashed #bbb; padding-left: 18px; display: flex; flex-direction: column; justify-content: flex-end; }
            .nombre-linea { display: flex; justify-content: space-between; margin-bottom: 8px; font-size: 13px; }
            table { width: 100%; border-collapse: collapse; font-size: 11px; }
            th, td { padding: 4px 6px; border-bottom: 1px solid #eee; text-align: left; }
            th { color: #888; font-weight: 500; }
            td.num { text-align: right; }
            td.tot { font-weight: 600; }
            tr.fuera { opacity: 0.5; }
            .obs { margin-top: 8px; font-size: 10px; color: #666; }
            .obs p { margin: 2px 0; }
            .titulo-firma { font-size: 11px; color: #555; margin-bottom: 40px; }
            .linea-firma { border-top: 1px solid #333; padding-top: 4px; font-size: 11px; color: #555; margin-top: 28px; }
            .btn-imprimir { margin-bottom: 16px; }
            @media print { .btn-imprimir { display: none; } }
          </style>
        </head>
        <body>
          <button class="btn-imprimir" onclick="window.print()">Imprimir / Guardar PDF</button>
          <h1>Liquidación de horas — Dentilandia</h1>
          <p class="subtitulo">${escPdf(etiquetaRango)}${rango ? ` (${rango.inicio} — ${sumarDias(rango.fin, -1)})` : ""} · Meta: ${metaSemanal} h/semana</p>
          ${bloques}
        </body>
      </html>`;

    const ventana = window.open("", "_blank");
    if (!ventana) {
      window.alert("El navegador bloqueó la ventana emergente. Habilítala para poder descargar el PDF.");
      return;
    }
    ventana.document.write(html);
    ventana.document.close();
    ventana.focus();
  }

  async function cargarFestivos() {
    const { data } = await supabase.from("festivos_colombia").select("*").order("fecha");
    setFestivos((data as FestivoColombia[]) ?? []);
  }

  useEffect(() => {
    cargarFestivos();
  }, []);

  async function agregarFestivo() {
    if (!fechaFestivoNueva || !nombreFestivoNuevo.trim()) return;
    setGuardandoFestivo(true);
    setErrorFestivo(null);
    const { error } = await supabase
      .from("festivos_colombia")
      .insert({ fecha: fechaFestivoNueva, nombre: nombreFestivoNuevo.trim() });
    setGuardandoFestivo(false);
    if (error) {
      setErrorFestivo(error.message);
      return;
    }
    setFechaFestivoNueva("");
    setNombreFestivoNuevo("");
    cargarFestivos();
    cargarReporte();
  }

  async function eliminarFestivo(fecha: string) {
    await supabase.from("festivos_colombia").delete().eq("fecha", fecha);
    cargarFestivos();
    cargarReporte();
  }

  async function cargarPeriodosLiquidacion() {
    const { data } = await supabase.from("periodos_liquidacion").select("*").order("fecha_inicio", { ascending: false });
    const filas = (data as PeriodoLiquidacion[]) ?? [];
    setPeriodosLiquidacion(filas);
    if (filas.length > 0) setPeriodoReporteId((prev) => prev || filas[0].id);
  }

  useEffect(() => {
    cargarPeriodosLiquidacion();
  }, []);

  // Al cerrarse un período (porque ya se creó el siguiente), lo que ese
  // período generó de horas extra ("Horas extra del período", la misma
  // cuenta que ya se ve en el reporte) se suma al saldo de cada persona, y
  // lo que se haya compensado desde su fecha base hasta el fin de este
  // período se resta — así "Horas extra período anterior" del próximo
  // período queda al día solo, sin que nadie tenga que escribir un número.
  async function trasladarSaldoDePeriodo(periodo: PeriodoLiquidacion) {
    const inicio = periodo.fecha_inicio;
    const finExclusivo = sumarDias(periodo.fecha_fin, 1);
    const desde = sumarDias(inicio, -8);
    const hasta = sumarDias(finExclusivo, 8);
    const { data } = await supabase
      .from("asistencia_registros")
      .select("perfil_id, tipo, marcado_en, perfiles(nombre)")
      .gte("marcado_en", `${desde}T00:00:00-05:00`)
      .lt("marcado_en", `${hasta}T00:00:00-05:00`)
      .order("marcado_en");
    const filas = (
      (data as unknown as { perfil_id: string; tipo: TipoAsistencia; marcado_en: string; perfiles: { nombre: string } | null }[]) ?? []
    ).map((r) => ({ perfil_id: r.perfil_id, tipo: r.tipo, marcado_en: r.marcado_en, nombre: r.perfiles?.nombre ?? "—" }));

    const { data: ausenciasData } = await supabase
      .from("asistencia_ausencias")
      .select("perfil_id, fecha, tipo, perfiles!asistencia_vacaciones_perfil_id_fkey(nombre)")
      .gte("fecha", desde)
      .lt("fecha", hasta);
    const ausencias: AusenciaReporte[] = (
      (ausenciasData as unknown as {
        perfil_id: string; fecha: string; tipo: "vacaciones" | "incapacidad" | "descanso"; perfiles: { nombre: string } | null;
      }[]) ?? []
    ).map((a) => ({ perfil_id: a.perfil_id, fecha: a.fecha, nombre: a.perfiles?.nombre ?? "—", tipo: a.tipo }));

    const { data: notas } = await supabase
      .from("asistencia_notas_dia")
      .select("perfil_id, fecha, minutos_compensados, hora_entrada_autorizada, hora_salida_autorizada")
      .gte("fecha", desde)
      .lt("fecha", hasta);
    const notasRows =
      (notas as {
        perfil_id: string; fecha: string; minutos_compensados: number;
        hora_entrada_autorizada: string | null; hora_salida_autorizada: string | null;
      }[]) ?? [];
    const compensaciones = construirCompensaciones(filas, notasRows);
    const autorizaciones: AutorizacionReporte[] = notasRows
      .filter((n) => n.hora_entrada_autorizada)
      .map((n) => ({ perfil_id: n.perfil_id, fecha: n.fecha, hora: n.hora_entrada_autorizada as string }));

    const { data: festivosData } = await supabase.from("festivos_colombia").select("fecha").gte("fecha", desde).lt("fecha", hasta);
    const festivosSet = new Set((festivosData ?? []).map((f) => f.fecha as string));

    const { data: heData } = await supabase
      .from("asistencia_horas_extra_colaboradores")
      .select("perfil_id, hora_salida, asistencia_horas_extra(fecha, hora_ingreso_consultorio, paciente_nombre, motivo)")
      .not("hora_salida", "is", null);
    const { sinMarca: extraAtencionSinMarca } = separarExtraAtencion((heData as unknown as HeColabRow[]) ?? [], filas, desde, hasta);

    const filasReporte = armarReporteHoras(
      filas, ausencias, compensaciones, autorizaciones, festivosSet, inicio, finExclusivo, metaSemanal,
      extraAtencionSinMarca,
    );

    for (const fp of filasReporte) {
      // Se lee directo de la base (no del estado de React) por si se están
      // trasladando varios períodos pendientes seguidos en la misma
      // llamada — así el segundo ya ve el saldo que dejó el primero.
      const { data: perfilData } = await supabase
        .from("perfiles")
        .select("saldo_horas_extra_anterior")
        .eq("id", fp.perfilId)
        .single();
      const saldoActual = Number(perfilData?.saldo_horas_extra_anterior ?? 0);
      // Lo compensado (con autorización) e Ingreso (sin autorización) DE
      // ESTE PERÍODO — mismo rango y misma división (ya descompuesta por
      // descomponerCompensadoDia) que "Saldo restante" y "Liquidación" en
      // pantalla, para que el número que queda al cerrar sea el mismo que
      // se veía justo antes de cerrarlo.
      const delPeriodo = compensaciones.filter(
        (c) => c.perfil_id === fp.perfilId && c.fecha >= inicio && c.fecha < finExclusivo,
      );
      const compensadoHoras = delPeriodo.reduce((a, c) => a + c.minutosCompensadas, 0) / 60;
      const ingresoHoras = delPeriodo.reduce((a, c) => a + c.minutosIngresoEntrada + c.minutosIngresoSalida, 0) / 60;
      const nuevoSaldo = saldoActual - compensadoHoras - ingresoHoras + fp.totalHorasExtra;
      await supabase
        .from("perfiles")
        .update({ saldo_horas_extra_anterior: nuevoSaldo, saldo_horas_extra_anterior_fecha: finExclusivo })
        .eq("id", fp.perfilId);
    }
    await supabase.from("periodos_liquidacion").update({ saldo_trasladado: true }).eq("id", periodo.id);
  }

  async function crearPeriodoLiquidacion() {
    if (!etiquetaPeriodoNueva.trim() || !inicioPeriodoNuevo || !finPeriodoNuevo) return;
    setGuardandoPeriodo(true);
    setErrorPeriodoLiq(null);
    // Cualquier período anterior que ya haya terminado y todavía no haya
    // trasladado su saldo, se cierra primero — así el saldo de todos queda
    // al día antes de que se pueda ver el período nuevo.
    const { data: pendientes } = await supabase
      .from("periodos_liquidacion")
      .select("*")
      .eq("saldo_trasladado", false)
      .lt("fecha_fin", inicioPeriodoNuevo)
      .order("fecha_fin");
    for (const periodo of (pendientes as PeriodoLiquidacion[]) ?? []) {
      await trasladarSaldoDePeriodo(periodo);
    }
    const { data, error } = await supabase
      .from("periodos_liquidacion")
      .insert({
        etiqueta: etiquetaPeriodoNueva.trim(),
        fecha_inicio: inicioPeriodoNuevo,
        fecha_fin: finPeriodoNuevo,
        created_by: perfil?.id ?? null,
      })
      .select("id")
      .single();
    setGuardandoPeriodo(false);
    if (error) {
      setErrorPeriodoLiq(error.message);
      return;
    }
    setEtiquetaPeriodoNueva("");
    setInicioPeriodoNuevo("");
    setFinPeriodoNuevo("");
    await cargarPeriodosLiquidacion();
    await cargarPersonas();
    if (data) setPeriodoReporteId(data.id);
  }

  async function eliminarPeriodoLiquidacion(id: string) {
    await supabase.from("periodos_liquidacion").delete().eq("id", id);
    if (periodoReporteId === id) setPeriodoReporteId("");
    cargarPeriodosLiquidacion();
  }

  async function cargarControlAusencias() {
    if (perfil?.rol !== "admin") return;
    const desde = `${controlMes}-01`;
    const hasta = sumarDias(desde, 31).slice(0, 7) + "-01";
    const { data } = await supabase
      .from("asistencia_ausencias")
      .select("perfil_id, fecha, tipo, perfiles!asistencia_vacaciones_perfil_id_fkey(nombre)")
      .gte("fecha", desde)
      .lt("fecha", hasta);
    const filas = (
      (data as unknown as {
        perfil_id: string;
        fecha: string;
        tipo: "vacaciones" | "incapacidad" | "descanso";
        perfiles: { nombre: string } | null;
      }[]) ?? []
    ).map((r) => ({ perfil_id: r.perfil_id, fecha: r.fecha, tipo: r.tipo, nombre: r.perfiles?.nombre ?? "—" }));
    setControlAusencias(filas);
  }

  useEffect(() => {
    cargarControlAusencias();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [perfil?.rol, controlMes]);

  async function cargarDoctoras() {
    const { data } = await supabase.from("doctoras").select("*").eq("activa", true).order("nombre");
    setDoctoras((data as Doctora[]) ?? []);
  }

  async function cargarSolicitudesHE() {
    if (perfil?.rol !== "admin" && perfil?.rol !== "operacion") return;
    const { data } = await supabase
      .from("asistencia_horas_extra")
      .select("*, asistencia_horas_extra_colaboradores(*, perfiles(nombre))")
      .order("fecha", { ascending: false })
      .order("created_at", { ascending: false })
      .limit(30);
    const filas = (
      (data as unknown as (SolicitudHorasExtra & {
        asistencia_horas_extra_colaboradores: (ColaboradorHorasExtra & { perfiles: { nombre: string } | null })[];
      })[]) ?? []
    ).map((s) => ({
      ...s,
      colaboradores: s.asistencia_horas_extra_colaboradores.map((c) => ({ ...c, nombre: c.perfiles?.nombre ?? "—" })),
    }));
    setSolicitudesHE(filas);

    // Para las solicitudes ABIERTAS, trae las marcas reales de asistencia
    // (salida_almuerzo y salida) de ese mismo día de cada colaborador — de
    // ahí se toma la salida al finalizar, ya no se escribe a mano.
    const abiertas = filas.filter((s) => s.estado === "abierta");
    if (abiertas.length > 0) {
      const perfilIds = Array.from(new Set(abiertas.flatMap((s) => s.colaboradores.map((c) => c.perfil_id))));
      const fechas = Array.from(new Set(abiertas.map((s) => s.fecha)));
      const desde = fechas.reduce((a, b) => (b < a ? b : a));
      const hasta = sumarDias(fechas.reduce((a, b) => (b > a ? b : a)), 1);
      const { data: marcasData } = await supabase
        .from("asistencia_registros")
        .select("perfil_id, tipo, marcado_en, id")
        .in("perfil_id", perfilIds)
        .in("tipo", ["salida_almuerzo", "salida"])
        .gte("marcado_en", `${desde}T00:00:00-05:00`)
        .lt("marcado_en", `${hasta}T00:00:00-05:00`)
        .order("marcado_en");
      const marcas: typeof marcasRealesHE = {};
      for (const m of (marcasData as { perfil_id: string; tipo: "salida_almuerzo" | "salida"; marcado_en: string; id: string }[]) ?? []) {
        const clave = `${m.perfil_id}|${fechaBogota(m.marcado_en)}`;
        const entrada = (marcas[clave] ??= {});
        if (!entrada[m.tipo]) entrada[m.tipo] = { id: m.id, marcado_en: m.marcado_en };
      }
      setMarcasRealesHE(marcas);
    } else {
      setMarcasRealesHE({});
    }
  }

  useEffect(() => {
    if (perfil?.rol !== "admin" && perfil?.rol !== "operacion") return;
    cargarDoctoras();
    cargarSolicitudesHE();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [perfil?.rol]);

  async function crearSolicitudHE() {
    if (
      heColaboradoresIds.length === 0 ||
      !heMotivo.trim() ||
      (!heOtroMotivo && (!heDoctoraId || !hePacienteNombre.trim()))
    )
      return;
    setGuardandoHE(true);
    setErrorHE(null);
    const { data: solicitud, error } = await supabase
      .from("asistencia_horas_extra")
      .insert({
        fecha: heFecha,
        doctora_id: heOtroMotivo ? null : heDoctoraId,
        paciente_nombre: heOtroMotivo ? null : hePacienteNombre.trim(),
        motivo: heMotivo.trim(),
        hora_ingreso_consultorio: heHoraIngreso,
        created_by: perfil?.id ?? null,
      })
      .select("id")
      .single();
    if (error || !solicitud) {
      setGuardandoHE(false);
      setErrorHE(error?.message ?? "No se pudo crear la solicitud.");
      return;
    }
    const { error: errorColab } = await supabase
      .from("asistencia_horas_extra_colaboradores")
      .insert(heColaboradoresIds.map((perfilId) => ({ solicitud_id: solicitud.id, perfil_id: perfilId })));
    setGuardandoHE(false);
    if (errorColab) {
      setErrorHE(errorColab.message);
      return;
    }
    setHeDoctoraId("");
    setHeColaboradoresIds([]);
    setHeOtroMotivo(false);
    setHePacienteNombre("");
    setHeMotivo("");
    setHeHoraIngreso(horaBogotaAhora());
    cargarSolicitudesHE();
  }

  // Antes la salida se escribía a mano (por defecto "ahora", pero casi
  // siempre se aceptaba sin corregir) — así quedaron guardadas, por ejemplo,
  // solicitudes "finalizadas" 1 minuto después de que entró el paciente,
  // que nunca fue lo que de verdad pasó. Ahora la salida de cada
  // colaborador se toma directo de su marca real de asistencia de ese día
  // (salida_almuerzo si el paciente entró durante el almuerzo, salida si
  // fue más tarde — ver tipoInterrupcionHE) — si todavía no la ha marcado,
  // no se puede finalizar esa solicitud.
  function marcaRealSalidaHE(
    solicitud: SolicitudHorasExtra,
    perfilId: string,
  ): { id: string; marcado_en: string } | null {
    const tipo = tipoInterrupcionHE(solicitud.fecha, solicitud.hora_ingreso_consultorio);
    const entrada = marcasRealesHE[`${perfilId}|${solicitud.fecha}`];
    return (tipo === "almuerzo" ? entrada?.salida_almuerzo : entrada?.salida) ?? null;
  }

  async function finalizarSolicitudHE(
    solicitud: SolicitudHorasExtra & { colaboradores: (ColaboradorHorasExtra & { nombre: string })[] },
  ) {
    const form = finalizarForm[solicitud.id] ?? { pacientePago: null, seAgendoCita: null, tareas: {} };
    // "¿Pagó?"/"¿Se agendó cita?" solo aplican cuando sí hay un paciente de
    // por medio — para "otro motivo" esas preguntas no tienen sentido.
    if (solicitud.paciente_nombre !== null && (form.pacientePago === null || form.seAgendoCita === null)) return;
    const marcas = solicitud.colaboradores.map((c) => ({ c, marca: marcaRealSalidaHE(solicitud, c.perfil_id) }));
    if (marcas.some(({ marca }) => !marca)) return; // alguien todavía no marca su salida real
    setGuardandoFinalizarHE(solicitud.id);
    setErrorHE(null);
    for (const { c, marca } of marcas) {
      const tarea = form.tareas[c.id]?.trim();
      const { error: errorUpd } = await supabase
        .from("asistencia_horas_extra_colaboradores")
        .update({
          hora_salida: marca!.marcado_en,
          marca_registro_id: marca!.id,
          ...(tarea ? { tareas_realizadas: tarea } : {}),
        })
        .eq("id", c.id);
      if (errorUpd) {
        setGuardandoFinalizarHE(null);
        setErrorHE(errorUpd.message);
        return;
      }
    }
    const { error } = await supabase
      .from("asistencia_horas_extra")
      .update({
        estado: "finalizada",
        paciente_pago: form.pacientePago,
        se_agendo_cita: form.seAgendoCita,
        finalizada_en: new Date().toISOString(),
      })
      .eq("id", solicitud.id);
    setGuardandoFinalizarHE(null);
    if (error) {
      setErrorHE(error.message);
      return;
    }
    cargarSolicitudesHE();
    cargarReporte();
  }

  async function cancelarSolicitudHE(id: string) {
    await supabase.from("asistencia_horas_extra").delete().eq("id", id);
    cargarSolicitudesHE();
  }

  const yaMarcado = useMemo(() => new Set(registros.map((r) => r.tipo)), [registros]);

  // Recordatorio de almuerzo: si ya pasaron las 11:55 y no ha marcado salida
  // de almuerzo, o ya pasó la 1:00pm y salió pero no ha marcado la entrada —
  // se calcula al entrar/recargar la pantalla (no en vivo mientras la deja
  // abierta), así que si entra después de la hora igual le aparece.
  const recordatorioAlmuerzo = useMemo(() => {
    if (yaMarcado.has("salida")) return null;
    const horaActual = horaBogotaAhora();
    if (!yaMarcado.has("salida_almuerzo") && horaActual >= "11:55") {
      return "Recuerda marcar la salida de almuerzo.";
    }
    if (yaMarcado.has("salida_almuerzo") && !yaMarcado.has("entrada_almuerzo") && horaActual >= "13:00") {
      return "Recuerda marcar la entrada de almuerzo.";
    }
    return null;
  }, [yaMarcado]);

  // Orden de la jornada, pero flexible: la salida final siempre queda
  // habilitada apenas hay llegada (sin exigir pasar por el almuerzo), para
  // no bloquear a quien solo trabaja media jornada compensando horas.
  function habilitado(tipo: TipoAsistencia): boolean {
    if (yaMarcado.has(tipo) || yaMarcado.has("salida")) return false;
    if (tipo === "llegada") return true;
    if (!yaMarcado.has("llegada")) return false;
    if (tipo === "salida") return true;
    if (tipo === "salida_almuerzo") return true;
    if (tipo === "entrada_almuerzo") return yaMarcado.has("salida_almuerzo");
    return false;
  }

  async function marcar(tipo: TipoAsistencia) {
    setMarcando(tipo);
    setMensaje(null);
    let { data, error } = await supabase.functions.invoke("marcar-asistencia", {
      body: { tipo },
    });
    // El celular/tablet se queda abierto horas entre una marca y la
    // siguiente (llegada a las 8am, salida a almuerzo al mediodía...) — de
    // fondo, el sistema operativo puede suspender la pestaña y el token de
    // sesión vence sin que alcance a renovarse solo. Antes de mostrar el
    // error, se intenta refrescar la sesión y reintentar una sola vez.
    if (data?.error === "Sesión inválida.") {
      const { error: errorRefresh } = await supabase.auth.refreshSession();
      if (!errorRefresh) {
        ({ data, error } = await supabase.functions.invoke("marcar-asistencia", { body: { tipo } }));
      }
    }
    setMarcando(null);
    if (error || data?.error) {
      // supabase-js no pone el body del error (ej. "Debes estar conectado a
      // la red de la sede...") en `error.message` cuando el edge function
      // responde con un código distinto de 2xx — solo dice "Edge Function
      // returned a non-2xx status code". El mensaje real hay que sacarlo del
      // Response crudo en error.context.
      let texto = data?.error ?? "No se pudo registrar la marca.";
      const contexto = (error as { context?: Response } | null)?.context;
      if (!data?.error && contexto) {
        try {
          const cuerpo = await contexto.json();
          texto = cuerpo?.error ?? error?.message ?? texto;
        } catch {
          texto = error?.message ?? texto;
        }
      } else if (!data?.error && error?.message) {
        texto = error.message;
      }
      setMensaje({ tipo: "error", texto });
      cargarIntentosBloqueados();
      return;
    }
    const etiqueta = TIPOS_ASISTENCIA.find((t) => t.value === tipo)?.label ?? tipo;
    setMensaje({ tipo: "ok", texto: `${etiqueta} registrada.` });
    if (data?.frase && (tipo === "llegada" || tipo === "salida")) {
      setFrase({ tipo, texto: data.frase, fecha: fechaBogota(new Date().toISOString()) });
    }
    cargarRegistros();
    cargarReporte();
    if (perfil?.rol === "admin") cargarDashboardHoy();
  }

  // Confirmación de que la persona sí vio el mensaje (para que admin pueda
  // saber quién no lo está leyendo, no solo quién marcó) — se registra al
  // cerrar el mensaje con "Entendido", que es el único botón para cerrarlo.
  async function confirmarLecturaFrase() {
    if (!frase || !perfil) return;
    await supabase
      .from("asistencia_frases_leidas")
      .upsert({ perfil_id: perfil.id, fecha: frase.fecha, tipo: frase.tipo }, { onConflict: "perfil_id,fecha,tipo" });
    setFrase(null);
  }

  return (
    <div className="max-w-4xl mx-auto space-y-4">
      {perfil?.rol === "admin" && intentosBloqueados.length > 0 && (
        <div className="bg-red-50 border-2 border-red-300 rounded-xl p-4 space-y-2">
          <h2 className="font-bold text-red-700">⚠ Intentos de marcado fuera de la sede</h2>
          <div className="space-y-1.5">
            {intentosBloqueados.map((i) => (
              <label key={i.id} className="flex items-start gap-2 text-sm text-red-700 cursor-pointer">
                <input
                  type="checkbox"
                  className="mt-0.5"
                  checked={false}
                  onChange={() => marcarLeidoIntento(i.id)}
                />
                <span>
                  <span className="font-semibold">{i.nombre}</span> intentó marcar "
                  {TIPOS_ASISTENCIA.find((t) => t.value === i.tipo)?.label ?? i.tipo}" el{" "}
                  {new Date(i.creado_en).toLocaleString("es-CO")}
                  {i.ip && ` desde la IP ${i.ip}`} — no estaba en la red de una sede.
                </span>
              </label>
            ))}
          </div>
          <p className="text-xs text-red-500">Marca la casilla para quitarla de acá — queda igual en el historial.</p>
        </div>
      )}

      {perfil?.rol === "admin" && (
        <div className="bg-white rounded-xl border border-gray-200 p-4">
          <button
            onClick={() => setVerHistorialIntentos((v) => !v)}
            className="text-sm font-medium text-[var(--acento)]"
          >
            {verHistorialIntentos ? "Ocultar historial de intentos fuera de la sede" : "Ver historial de intentos fuera de la sede"}
          </button>
          {verHistorialIntentos && (
            <div className="mt-3 divide-y divide-gray-50">
              {historialIntentos.length === 0 && <p className="text-sm text-gray-400">Sin registros.</p>}
              {historialIntentos.map((i) => (
                <div key={i.id} className="flex items-center justify-between py-1.5 text-sm gap-2">
                  <span className={i.leido ? "text-gray-400" : "text-red-700 font-medium"}>
                    <span className="font-semibold">{i.nombre}</span> — {TIPOS_ASISTENCIA.find((t) => t.value === i.tipo)?.label ?? i.tipo}
                    {i.ip && ` · IP ${i.ip}`}
                  </span>
                  <span className="text-xs text-gray-400 whitespace-nowrap">
                    {new Date(i.creado_en).toLocaleString("es-CO")}
                  </span>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {perfil?.rol === "admin" && (
        <div className="bg-white rounded-xl border border-gray-200 p-4 space-y-3">
          <div className="flex items-center justify-between flex-wrap gap-2">
            <h2 className="font-semibold text-tinta">
              {fechaDashboard === fechaBogota(new Date().toISOString()) ? "Hoy — quién ha marcado" : `Quién marcó el ${fechaDashboard}`}
            </h2>
            <input
              type="date"
              value={fechaDashboard}
              onChange={(e) => setFechaDashboard(e.target.value)}
              className="rounded-lg border border-gray-300 px-2 py-1.5 text-sm"
            />
          </div>
          {cargandoDashboard ? (
            <p className="text-sm text-gray-400">Cargando…</p>
          ) : personas.length === 0 ? (
            <p className="text-sm text-gray-400">Sin personas registradas.</p>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead>
                  <tr className="text-xs text-gray-400 text-left">
                    <th className="font-normal pb-1.5 pr-3">Nombre</th>
                    <th className="font-normal pb-1.5 pr-3">Sede</th>
                    <th className="font-normal pb-1.5 pr-3 text-right">Llegada</th>
                    <th className="font-normal pb-1.5 pr-3 text-right">S. almuerzo</th>
                    <th className="font-normal pb-1.5 pr-3 text-right">E. almuerzo</th>
                    <th className="font-normal pb-1.5 text-right">Salida</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-gray-50">
                  {personas.map((p) => {
                    const marcas = marcasDashboard[p.id] ?? {};
                    const esHoy = fechaDashboard === fechaBogota(new Date().toISOString());
                    const horaLimiteLlegada = diaDeSemana(fechaDashboard) === 6 ? "08:15" : "08:45";
                    const faltaLlegada =
                      !marcas.llegada && esHoy && diaDeSemana(fechaDashboard) !== 0 && horaBogotaAhora() >= horaLimiteLlegada;
                    // Llegada distinta (antes o después) a la esperada de ese
                    // día, sin que quede una hora autorizada guardada — para
                    // que no se pierda de vista sin tener que revisar marca
                    // por marca. Más de 5 min de diferencia para no marcar
                    // ruido por segundos de diferencia al marcar.
                    const horaAutorizada = horaAutorizadaDashboard[p.id];
                    const llegadaSinAutorizar =
                      marcas.llegada &&
                      !horaAutorizada &&
                      Math.abs(
                        new Date(marcas.llegada).getTime() -
                          new Date(`${fechaDashboard}T${horasPorDefecto(fechaDashboard).llegada}:00-05:00`).getTime(),
                      ) >
                        5 * 60_000;
                    // Salida antes de la hora normal, sin hora de salida
                    // autorizada guardada — igual que llegada, una vez que
                    // admin la revisa y la guarda, deja de avisar.
                    const horaSalidaAutorizada = horaSalidaAutorizadaDashboard[p.id];
                    const salidaSinAutorizar =
                      marcas.salida &&
                      !horaSalidaAutorizada &&
                      new Date(marcas.salida).getTime() <
                        new Date(`${fechaDashboard}T${horasPorDefecto(fechaDashboard).salida}:00-05:00`).getTime() - 5 * 60_000;
                    return (
                      <tr key={p.id}>
                        <td className="py-1.5 pr-3 font-medium">{p.nombre}</td>
                        <td className="py-1.5 pr-3 text-gray-500">{sedeDelDiaDashboard[p.id] ?? p.sedeNombre ?? "—"}</td>
                        {TIPOS_ASISTENCIA.map((t) => {
                          const marca = marcas[t.value];
                          const revisar = (t.value === "llegada" && llegadaSinAutorizar) || (t.value === "salida" && salidaSinAutorizar);
                          // Si vio (confirmó con "Entendido") el mensaje que le
                          // salió al marcar — solo aplica desde que existen los
                          // mensajes, y solo a llegada/salida (no almuerzo).
                          const mostrarLectura =
                            marca && (t.value === "llegada" || t.value === "salida") && fechaDashboard >= FECHA_INICIO_FRASES;
                          const leyoMensaje = mostrarLectura && frasesLeidasDashboard.has(`${p.id}|${t.value}`);
                          return (
                            <td
                              key={t.value}
                              title={revisar ? "Distinto a la hora normal — sin hora autorizada guardada. Revisar en Registro administrativo." : undefined}
                              className={`py-1.5 pr-3 text-right ${
                                marca
                                  ? revisar
                                    ? "text-amber-600 font-semibold"
                                    : "text-tinta"
                                  : t.value === "llegada" && faltaLlegada
                                    ? "text-red-600 font-semibold"
                                    : "text-gray-300"
                              }`}
                            >
                              <span className="inline-flex items-center gap-1">
                                {marca ? new Date(marca).toLocaleTimeString("es-CO", { hour: "2-digit", minute: "2-digit" }) : "—"}
                                {revisar && "⚠"}
                                {mostrarLectura &&
                                  (leyoMensaje ? (
                                    <span title="Confirmó haber leído el mensaje">
                                      <Eye size={12} className="text-green-500" />
                                    </span>
                                  ) : (
                                    <span title="No confirmó haber leído el mensaje">
                                      <EyeOff size={12} className="text-gray-400" />
                                    </span>
                                  ))}
                              </span>
                            </td>
                          );
                        })}
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}

      <div className="max-w-md mx-auto space-y-4">
      <div className="bg-white rounded-xl border border-gray-200 p-4 space-y-3">
        <h2 className="font-semibold text-tinta">Marcar asistencia</h2>
        <p className="text-xs text-gray-400">Solo funciona conectado a la red de la sede.</p>

        {recordatorioAlmuerzo && (
          <div className="rounded-lg bg-amber-100 border border-amber-300 px-3 py-2 text-sm font-medium text-amber-800">
            🍽️ {recordatorioAlmuerzo}
          </div>
        )}


        <div className="flex flex-col gap-2">
          {TIPOS_ASISTENCIA.map((t, i) => {
            const Icono = ICONOS[t.value];
            const marcadoHoy = yaMarcado.has(t.value);
            const puede = habilitado(t.value);
            return (
              <div key={t.value} className="flex flex-col items-center gap-1">
                {i > 0 && <span className="text-gray-300 text-sm leading-none">↓</span>}
                <button
                  onClick={() => marcar(t.value)}
                  disabled={marcando !== null || !puede}
                  style={marcadoHoy ? undefined : { background: COLOR_TIPO[t.value] }}
                  className={`w-full flex items-center justify-center gap-2 rounded-lg py-2.5 text-sm font-medium disabled:opacity-40 ${
                    marcadoHoy ? "bg-gray-100 text-gray-400" : "text-white"
                  }`}
                >
                  <Icono size={16} /> {marcando === t.value ? "Marcando…" : marcadoHoy ? `${t.label} ✓` : t.label}
                </button>
              </div>
            );
          })}
        </div>

        {mensaje && (
          <p className={mensaje.tipo === "ok" ? "text-sm text-emerald-700" : "text-sm font-bold text-red-600"}>
            {mensaje.texto}
          </p>
        )}
      </div>

      <div className="bg-white rounded-xl border border-gray-200 p-4">
        <h3 className="text-sm font-semibold text-gray-500 mb-2">
          Tus marcas de hoy
        </h3>
        {registros.length === 0 ? (
          <p className="text-sm text-gray-400">Todavía no has marcado nada ese día.</p>
        ) : (
          <div className="divide-y divide-gray-100">
            {registros.map((r) => (
              <div key={r.id} className="flex items-center justify-between py-1.5 text-sm">
                <span className="font-medium">{TIPOS_ASISTENCIA.find((t) => t.value === r.tipo)?.label ?? r.tipo}</span>
                <span className="text-gray-500">{new Date(r.marcado_en).toLocaleTimeString("es-CO")}</span>
              </div>
            ))}
          </div>
        )}
      </div>
      </div>

      {perfil?.rol === "admin" && (
        <div className="bg-white rounded-xl border border-gray-200 p-4 space-y-3">
          <h2 className="font-semibold text-tinta">Registrar asistencia (administración)</h2>
          <p className="text-xs text-gray-400">
            Para cargar retroactivo un período completo o corregir una marca — inserta directo, sin depender de que
            la persona lo haga desde su celular.
          </p>
          <div className="flex items-center gap-2 flex-wrap">
            <select
              value={personaAdminId}
              onChange={(e) => setPersonaAdminId(e.target.value)}
              className="rounded-lg border border-gray-300 px-3 py-2 text-sm min-w-[180px]"
            >
              {personas.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.nombre}
                </option>
              ))}
            </select>
            <input
              type="date"
              value={fechaAdmin}
              onChange={(e) => setFechaAdmin(e.target.value)}
              className="rounded-lg border border-gray-300 px-3 py-2 text-sm"
            />
          </div>

          <div className="rounded-lg bg-sky-50 border border-sky-200 px-3 py-2">
            {ausenciaPersona ? (
              <div className="flex items-center gap-2 text-sm">
                <span className="font-medium text-sky-800">Día de {ETIQUETAS_AUSENCIA[ausenciaPersona.tipo].toLowerCase()}</span>
                <button onClick={quitarAusencia} className="text-xs text-red-500 hover:underline">
                  Quitar
                </button>
              </div>
            ) : (
              <div className="flex items-center gap-2 flex-wrap text-sm">
                <span className="text-gray-500">Marcar este día como:</span>
                <button
                  onClick={() => marcarAusencia("vacaciones")}
                  className="text-xs font-medium px-2.5 py-1.5 rounded-md bg-sky-600 text-white"
                >
                  Vacaciones
                </button>
                <button
                  onClick={() => marcarAusencia("incapacidad")}
                  className="text-xs font-medium px-2.5 py-1.5 rounded-md bg-sky-600 text-white"
                >
                  Incapacidad
                </button>
                {diaDeSemana(fechaAdmin) === 6 && (
                  <button
                    onClick={() => marcarAusencia("descanso")}
                    className="text-xs font-medium px-2.5 py-1.5 rounded-md bg-sky-600 text-white"
                  >
                    Descansó
                  </button>
                )}
              </div>
            )}
            <p className="text-xs text-sky-700 mt-1">
              No cuenta como déficit de horas esa semana (resta {jornadaOrdinariaHoras(fechaAdmin)}h de la meta).
            </p>
          </div>

          <div className="space-y-2">
            {TIPOS_ASISTENCIA.filter(
              (t) => diaDeSemana(fechaAdmin) !== 6 || (t.value !== "salida_almuerzo" && t.value !== "entrada_almuerzo"),
            ).map((t) => {
              const marca = marcasPersona.find((m) => m.tipo === t.value);
              return (
                <div key={t.value} className="flex items-center gap-2 text-sm">
                  <span className="w-36 shrink-0">{t.label}</span>
                  {marca ? (
                    <div className="flex items-center gap-2 flex-1">
                      <span className="text-tinta font-medium">
                        {new Date(marca.marcado_en).toLocaleTimeString("es-CO")}
                      </span>
                      <button
                        onClick={() => eliminarMarcaPersona(marca.id)}
                        className="text-xs text-red-500 hover:underline"
                      >
                        Quitar
                      </button>
                    </div>
                  ) : (
                    <div className="flex items-center gap-2">
                      <input
                        type="time"
                        value={horaNueva[t.value]}
                        onChange={(e) => setHoraNueva((prev) => ({ ...prev, [t.value]: e.target.value }))}
                        className="rounded-md border border-gray-300 px-2 py-1 text-sm"
                      />
                      <button
                        onClick={() => agregarMarcaPersona(t.value)}
                        disabled={guardandoAdmin}
                        className="text-xs font-medium px-2.5 py-1.5 rounded-md bg-[var(--acento)] text-white disabled:opacity-40"
                      >
                        Agregar
                      </button>
                    </div>
                  )}
                </div>
              );
            })}
          </div>

          <div>
            <label className="block text-xs font-medium text-gray-500 mb-1">
              Nota del día (ej. "entró a la 1pm en vez de las 9am, autorizado")
            </label>
            <div className="flex items-center gap-2 flex-wrap">
              <input
                value={notaPersona}
                onChange={(e) => setNotaPersona(e.target.value)}
                placeholder="Sin nota"
                className="flex-1 min-w-[160px] rounded-lg border border-gray-300 px-3 py-2 text-sm"
              />
              <button
                onClick={guardarNotaPersona}
                disabled={
                  guardandoAdmin ||
                  (notaPersona.trim() === notaOriginal &&
                    esCompensado === esCompensadoOriginal &&
                    horaEntradaAutorizada === horaEntradaAutorizadaOriginal &&
                    horaSalidaAutorizada === horaSalidaAutorizadaOriginal &&
                    minutosCompensadoManual === minutosCompensadoManualOriginal)
                }
                className="rounded-lg bg-[var(--acento)] text-white px-4 py-2 text-sm font-medium disabled:opacity-40"
              >
                {guardandoAdmin ? "Guardando…" : "Guardar"}
              </button>
            </div>
            {marcasPersona.some((m) => m.tipo === "llegada") && marcasPersona.some((m) => m.tipo === "salida") ? (
              // Ya hay llegada y salida reales ese día — el faltante se
              // calcula y se guarda solo (recalcularCompensadoDia), sin que
              // nadie tenga que marcar nada. Antes esto se mostraba igual
              // como una casilla "Compensado de tiempo" que aparecía
              // marcada sola apenas había cualquier faltante (aunque nadie
              // lo hubiera autorizado) — confundía, parecía un chulo que
              // "alguien marcó" sin haber hecho nada, y si alguien lo
              // desmarcaba y le daba Guardar, borraba el faltante calculado
              // de la base de datos (aunque el reporte semanal lo recalcula
              // solo de nuevo la próxima vez que se abra este día, por eso
              // nunca llegó a afectar la liquidación). Ahora, para un día
              // con marcas reales, esto es solo informativo — usa "Hora de
              // entrada/salida autorizada" abajo para decidir cuánto de ese
              // faltante se perdona.
              //
              // Sin ninguna autorización puesta, el faltante completo cae
              // sin perdonar (Ingreso/Finalización jornada) — ahí sí se
              // puede decir con seguridad que es un descuento por llegar
              // tarde o salir temprano, no algo "compensado". Con alguna
              // autorización puesta, una parte (o todo) sí queda perdonada,
              // así que ahí se deja la palabra neutral.
              <p className="text-xs text-gray-500 mt-2">
                {minutosFaltanteDia <= 0 ? (
                  "Sin faltante este día."
                ) : horaEntradaAutorizada || horaSalidaAutorizada ? (
                  <>Faltante de este día: {minutosFaltanteDia} min — se reparte solo entre compensado y descontado según la autorización de arriba/abajo.</>
                ) : (
                  <>
                    Tiempo descontado por llegar tarde o salir temprano sin autorizar: {minutosFaltanteDia} min. Si
                    quieres perdonar parte o todo, pon una hora autorizada abajo.
                  </>
                )}
              </p>
            ) : (
              <>
                <label className="flex items-center gap-2 text-sm mt-2">
                  <input type="checkbox" checked={esCompensado} onChange={(e) => setEsCompensado(e.target.checked)} />
                  Compensado de tiempo
                </label>
                <p className="text-xs text-gray-400 mt-1">
                  Todavía no hay llegada y salida cargadas ese día (lo estás programando de un día para otro) y ya
                  sabes que va a tener un faltante que compensar: marca esto, escribe el estimado abajo y toca
                  "Guardar" — en cuanto la persona marque, se recalcula solo contra las horas reales.
                </p>
                {esCompensado && (
                  <div className="mt-2">
                    <label className="block text-xs font-medium text-gray-500 mb-1">
                      Minutos aproximados a compensar
                    </label>
                    <input
                      type="number"
                      min={0}
                      value={minutosCompensadoManual}
                      onChange={(e) => setMinutosCompensadoManual(e.target.value)}
                      placeholder="Ej. 60"
                      className="w-28 rounded-lg border border-gray-300 px-3 py-2 text-sm"
                    />
                    <p className="text-xs text-gray-400 mt-1">
                      En cuanto la persona marque llegada y salida ese día, este número se recalcula solo contra las
                      horas reales — no hay que volver a corregirlo a mano.
                    </p>
                  </div>
                )}
              </>
            )}
            <div className="mt-2">
              <label className="block text-xs font-medium text-gray-500 mb-1">
                Hora de entrada autorizada ese día (si es distinta a la normal — ej. reunión desde las 8am, o alguien
                autorizado a entrar más tarde)
              </label>
              <input
                type="time"
                value={horaEntradaAutorizada}
                onChange={(e) => setHoraEntradaAutorizada(e.target.value)}
                className="rounded-lg border border-gray-300 px-3 py-2 text-sm"
              />
              <p className="text-xs text-gray-400 mt-1">
                Llegar antes de esta hora (o de la jornada normal, {horasPorDefecto(fechaAdmin).llegada}, si dejas
                esto vacío) no suma horas de más — las horas trabajadas se cuentan desde acá, no desde la marca real.
                La tardanza por fuera de este permiso se resta de lo trabajado y queda en "Ingreso" del reporte, sin
                perdonar; la que cae dentro del permiso se perdona (queda en "Compensadas").
              </p>
            </div>
            <div className="mt-2">
              <label className="block text-xs font-medium text-gray-500 mb-1">
                Hora de salida autorizada ese día (si salió antes de la normal con permiso)
              </label>
              <input
                type="time"
                value={horaSalidaAutorizada}
                onChange={(e) => setHoraSalidaAutorizada(e.target.value)}
                className="rounded-lg border border-gray-300 px-3 py-2 text-sm"
              />
              <p className="text-xs text-gray-400 mt-1">
                Salir antes sí resta horas de verdad. El tiempo por fuera de este permiso (salió antes de esta hora)
                se resta de lo trabajado y queda en "Finalización jornada" del reporte, sin perdonar; el que cae
                dentro del permiso se perdona (queda en "Compensadas"). También apaga la alerta del dashboard de
                "Hoy — quién ha marcado".
              </p>
            </div>
          </div>

          {errorAdmin && <p className="text-sm text-red-600">{errorAdmin}</p>}
        </div>
      )}

      {(perfil?.rol === "admin" || perfil?.rol === "operacion") && (
        <div className="bg-white rounded-xl border border-gray-200 p-4 space-y-4">
          <div>
            <h2 className="font-semibold text-tinta">Horas extra por atención de paciente</h2>
            <p className="text-xs text-gray-400">
              Reemplaza el aviso por el grupo de WhatsApp — se registra acá y al finalizar se carga sola la hora de
              salida real de cada colaborador involucrado.
            </p>
          </div>

          <div className="rounded-lg bg-gray-50 border border-gray-200 p-3 space-y-2">
            <p className="text-sm font-medium text-gray-600">Nueva solicitud</p>
            <label className="flex items-center gap-2 text-xs text-gray-600">
              <input
                type="checkbox"
                checked={heOtroMotivo}
                onChange={(e) => {
                  const marcado = e.target.checked;
                  setHeOtroMotivo(marcado);
                  if (marcado) {
                    setHeDoctoraId("");
                    setHePacienteNombre("");
                  }
                }}
              />
              Otro motivo (no es atención de un paciente)
            </label>
            <div className="flex items-center gap-2 flex-wrap">
              <input
                type="date"
                value={heFecha}
                onChange={(e) => setHeFecha(e.target.value)}
                className="rounded-lg border border-gray-300 px-3 py-2 text-sm"
              />
              <input
                type="time"
                value={heHoraIngreso}
                onChange={(e) => setHeHoraIngreso(e.target.value)}
                title="Hora de ingreso — corrígela si estás cargando esto días después"
                className="rounded-lg border border-gray-300 px-3 py-2 text-sm"
              />
              {!heOtroMotivo && (
                <select
                  value={heDoctoraId}
                  onChange={(e) => setHeDoctoraId(e.target.value)}
                  className="rounded-lg border border-gray-300 px-3 py-2 text-sm"
                >
                  <option value="">Doctora…</option>
                  {doctoras.map((d) => (
                    <option key={d.id} value={d.id}>
                      {d.nombre}
                    </option>
                  ))}
                </select>
              )}
            </div>
            {!heOtroMotivo && (
              <input
                value={hePacienteNombre}
                onChange={(e) => setHePacienteNombre(e.target.value)}
                placeholder="Nombre del paciente"
                className="w-full rounded-lg border border-gray-300 px-3 py-2 text-sm"
              />
            )}
            <input
              value={heMotivo}
              onChange={(e) => setHeMotivo(e.target.value)}
              placeholder={heOtroMotivo ? "Motivo de la hora extra" : "Motivo del atraso"}
              className="w-full rounded-lg border border-gray-300 px-3 py-2 text-sm"
            />
            <div>
              <p className="text-xs text-gray-500 mb-1">Colaboradores que atendieron:</p>
              <div className="flex flex-wrap gap-2">
                {personas.map((p) => {
                  const marcado = heColaboradoresIds.includes(p.id);
                  return (
                    <button
                      key={p.id}
                      type="button"
                      onClick={() =>
                        setHeColaboradoresIds((prev) =>
                          marcado ? prev.filter((id) => id !== p.id) : [...prev, p.id],
                        )
                      }
                      className={`text-xs font-medium px-2.5 py-1.5 rounded-full border ${
                        marcado ? "bg-[var(--acento)] text-white border-[var(--acento)]" : "border-gray-300 text-gray-600"
                      }`}
                    >
                      {p.nombre}
                    </button>
                  );
                })}
              </div>
            </div>
            {errorHE && <p className="text-sm text-red-600">{errorHE}</p>}
            <button
              onClick={crearSolicitudHE}
              disabled={
                guardandoHE ||
                heColaboradoresIds.length === 0 ||
                !heMotivo.trim() ||
                (!heOtroMotivo && (!heDoctoraId || !hePacienteNombre.trim()))
              }
              className="rounded-lg bg-[var(--acento)] text-white px-4 py-2 text-sm font-medium disabled:opacity-40"
            >
              {guardandoHE ? "Guardando…" : "Registrar solicitud"}
            </button>
          </div>

          {solicitudesHE.length > 0 && (
            <div className="space-y-3">
              {solicitudesHE.map((s) => {
                const form = finalizarForm[s.id] ?? { pacientePago: null, seAgendoCita: null, tareas: {} };
                const marcasColaboradores =
                  s.estado === "abierta" ? s.colaboradores.map((c) => ({ c, marca: marcaRealSalidaHE(s, c.perfil_id) })) : [];
                const faltaAlguienPorMarcar = marcasColaboradores.some(({ marca }) => !marca);
                // Alerta si ya pasaron las 6pm de HOY y la solicitud sigue
                // abierta — para que no se quede olvidada sin finalizar.
                const yaPasaronLas6 =
                  s.estado === "abierta" && s.fecha === fechaBogota(new Date().toISOString()) && horaBogotaAhora() >= "18:00";
                return (
                  <div
                    key={s.id}
                    className={`border rounded-lg p-3 text-sm ${
                      s.estado === "finalizada" ? "border-gray-100 bg-gray-50" : "border-amber-200 bg-amber-50"
                    }`}
                  >
                    <div className="flex items-center justify-between flex-wrap gap-1 mb-1">
                      <p className="font-medium">
                        {formatFechaLarga(s.fecha)} — {s.paciente_nombre ?? s.motivo}
                        {s.estado === "finalizada" && (
                          <span className="ml-2 text-xs text-emerald-700 font-normal">Finalizada</span>
                        )}
                      </p>
                      {s.estado === "abierta" && (
                        <button onClick={() => cancelarSolicitudHE(s.id)} className="text-xs text-red-500 hover:underline">
                          Cancelar
                        </button>
                      )}
                    </div>
                    <p className="text-xs text-gray-500 mb-2">
                      {s.doctora_id && `Doctora: ${doctoras.find((d) => d.id === s.doctora_id)?.nombre ?? "—"} · `}
                      {s.hora_ingreso_consultorio && `Ingreso: ${s.hora_ingreso_consultorio} · `}Motivo: {s.motivo}
                    </p>
                    {yaPasaronLas6 && (
                      <p className="text-xs font-medium text-red-600 bg-red-50 border border-red-200 rounded-md px-2 py-1 mb-2">
                        ⚠ Ya pasaron las 6:00pm y esta solicitud sigue abierta — finalízala para que quede con la salida real de hoy.
                      </p>
                    )}
                    <div className="space-y-1.5">
                      {s.estado === "finalizada"
                        ? s.colaboradores.map((c) => (
                            <div key={c.id} className="flex items-center gap-2">
                              <span className="w-40 shrink-0">{c.nombre}</span>
                              {c.hora_salida ? (
                                <span className="text-tinta font-medium">
                                  Salida: {new Date(c.hora_salida).toLocaleTimeString("es-CO")}
                                </span>
                              ) : (
                                <span className="text-gray-400">Sin salida registrada</span>
                              )}
                            </div>
                          ))
                        : marcasColaboradores.map(({ c, marca }) => (
                            <div key={c.id} className="flex items-center gap-2">
                              <span className="w-40 shrink-0">{c.nombre}</span>
                              {marca ? (
                                <span className="text-tinta font-medium">
                                  Salida real: {new Date(marca.marcado_en).toLocaleTimeString("es-CO")}
                                </span>
                              ) : (
                                <span className="text-amber-600">Todavía no marca salida en el ERP</span>
                              )}
                            </div>
                          ))}
                    </div>

                    {s.estado === "abierta" && (
                      <div className="mt-3 pt-3 border-t border-amber-200 space-y-2">
                        <p className="text-xs font-medium text-gray-600">Para finalizar:</p>
                        {s.paciente_nombre !== null && (
                          <>
                            <div className="flex items-center gap-2 flex-wrap text-xs">
                              <span className="text-gray-500">¿El paciente pagó?</span>
                              {[true, false].map((v) => (
                                <button
                                  key={String(v)}
                                  onClick={() =>
                                    setFinalizarForm((prev) => ({ ...prev, [s.id]: { ...form, pacientePago: v } }))
                                  }
                                  className={`px-2.5 py-1 rounded-md font-medium ${
                                    form.pacientePago === v ? "bg-[var(--acento)] text-white" : "bg-white border border-gray-300 text-gray-600"
                                  }`}
                                >
                                  {v ? "Sí" : "No"}
                                </button>
                              ))}
                            </div>
                            <div className="flex items-center gap-2 flex-wrap text-xs">
                              <span className="text-gray-500">¿Se agendó cita?</span>
                              {[true, false].map((v) => (
                                <button
                                  key={String(v)}
                                  onClick={() =>
                                    setFinalizarForm((prev) => ({ ...prev, [s.id]: { ...form, seAgendoCita: v } }))
                                  }
                                  className={`px-2.5 py-1 rounded-md font-medium ${
                                    form.seAgendoCita === v ? "bg-[var(--acento)] text-white" : "bg-white border border-gray-300 text-gray-600"
                                  }`}
                                >
                                  {v ? "Sí" : "No"}
                                </button>
                              ))}
                            </div>
                          </>
                        )}
                        {s.colaboradores.map((c) => (
                          <input
                            key={c.id}
                            value={form.tareas[c.id] ?? ""}
                            onChange={(e) =>
                              setFinalizarForm((prev) => ({
                                ...prev,
                                [s.id]: { ...form, tareas: { ...form.tareas, [c.id]: e.target.value } },
                              }))
                            }
                            placeholder={`Tareas realizadas por ${c.nombre}`}
                            className="w-full rounded-lg border border-gray-300 px-3 py-2 text-sm"
                          />
                        ))}
                        <button
                          onClick={() => finalizarSolicitudHE(s)}
                          disabled={
                            (s.paciente_nombre !== null && (form.pacientePago === null || form.seAgendoCita === null)) ||
                            faltaAlguienPorMarcar ||
                            guardandoFinalizarHE === s.id
                          }
                          className="rounded-lg bg-emerald-600 text-white px-4 py-2 text-sm font-medium disabled:opacity-40"
                        >
                          {guardandoFinalizarHE === s.id
                            ? "Guardando…"
                            : faltaAlguienPorMarcar
                              ? "Falta que marquen salida"
                              : "Finalizar solicitud"}
                        </button>
                      </div>
                    )}

                    {s.estado === "finalizada" && (
                      <div className="mt-2 pt-2 border-t border-gray-200 text-xs text-gray-500 space-y-0.5">
                        {s.paciente_nombre !== null && (
                          <p>
                            Pagó: {s.paciente_pago ? "Sí" : "No"} · Cita agendada: {s.se_agendo_cita ? "Sí" : "No"}
                          </p>
                        )}
                        {s.colaboradores
                          .filter((c) => c.tareas_realizadas)
                          .map((c) => (
                            <p key={c.id}>
                              <span className="font-medium">{c.nombre}:</span> {c.tareas_realizadas}
                            </p>
                          ))}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}

      <div className="bg-white rounded-xl border border-gray-200 p-4 space-y-3">
        <div className="flex items-center justify-between flex-wrap gap-2">
          <h2 className="font-semibold text-tinta">Horas trabajadas por período</h2>
          <div className="flex items-center gap-2 flex-wrap">
            {perfil?.rol === "admin" && reporte.length > 0 && (
              <button
                onClick={descargarReportePdf}
                className="text-xs font-medium px-3 py-1.5 rounded-lg border border-gray-300 text-gray-600 hover:bg-gray-50"
              >
                Descargar PDF (con firma)
              </button>
            )}
            <select
              value={periodoReporteId}
              onChange={(e) => setPeriodoReporteId(e.target.value)}
              className="rounded-lg border border-gray-300 px-2 py-1.5 text-sm"
            >
              {periodosLiquidacion.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.etiqueta}
                </option>
              ))}
            </select>
          </div>
        </div>
        <p className="text-xs text-gray-400">
          Meta: {metaSemanal} h/semana (jornada legal). Las horas extra de cada semana se atribuyen al período en que
          empieza esa semana (lunes) — así se sabe cuánto se paga después.
        </p>
        {cargandoReporte ? (
          <p className="text-sm text-gray-400">Cargando…</p>
        ) : reporte.length === 0 ? (
          <p className="text-sm text-gray-400">Sin marcas completas (llegada + salida) en este período.</p>
        ) : (
          <div className="space-y-4">
            {reporte.map((fila) => {
              const persona = personas.find((p) => p.id === fila.perfilId);
              // Lo compensado de ESTE período (la misma suma que ya se ve
              // semana a semana en la columna "Compensadas") se le resta al
              // saldo que trajo del período anterior — así "Saldo restante"
              // sí baja a medida que se usa el tiempo a favor, en vez de
              // quedarse fijo hasta que se cierre el período.
              // Ojo: filtrar por cuentaParaEsteMes — si no, la semana que ya
              // se pagó en el corte anterior (se muestra atenuada, "se paga
              // el período anterior") se vuelve a sumar aquí, inflando
              // Compensadas/Ingreso y por lo tanto Saldo restante y
              // Liquidación. "Horas extra del período" (fila.totalHorasExtra)
              // ya filtraba bien; estas tres sumas eran las que faltaban.
              const semanasDeEstePeriodo = fila.semanas.filter((s) => s.cuentaParaEsteMes);
              const compensadoEstePeriodo = semanasDeEstePeriodo.reduce((a, s) => a + s.minutosCompensados, 0) / 60;
              const saldoRestante = persona ? persona.saldoAnterior - compensadoEstePeriodo : 0;
              // Ingreso: tardanzas SIN autorización puntual — se resta aparte,
              // solo hasta la Liquidación (no baja el "Saldo restante" en
              // vivo, que sigue siendo estrictamente saldo anterior menos lo
              // compensado con autorización).
              const ingresoEntradaEstePeriodo = semanasDeEstePeriodo.reduce((a, s) => a + s.minutosIngresoEntrada, 0) / 60;
              const ingresoSalidaEstePeriodo = semanasDeEstePeriodo.reduce((a, s) => a + s.minutosIngresoSalida, 0) / 60;
              const ingresoEstePeriodo = ingresoEntradaEstePeriodo + ingresoSalidaEstePeriodo;
              const liquidacion = saldoRestante + fila.totalHorasExtra - ingresoEstePeriodo;
              return (
              <div key={fila.perfilId} className="border border-gray-100 rounded-lg p-3">
                <div className="mb-2">
                  <p className="font-medium text-sm">{fila.nombre}</p>
                  {persona && (
                    <p className="text-xs text-gray-500">
                      Horas extra período anterior:{" "}
                      <span className="text-violet-700 font-semibold">{persona.saldoAnterior.toFixed(1)} h</span>
                    </p>
                  )}
                </div>
                <div className="overflow-x-auto">
                  <table className="w-full text-sm">
                    <thead>
                      <tr className="text-xs text-gray-400 text-left">
                        <th className="font-normal pb-1">Semana</th>
                        <th className="font-normal pb-1 text-right">Trabajadas</th>
                        <th className="font-normal pb-1 text-right">Compensadas</th>
                        <th className="font-normal pb-1 text-right">Festivo</th>
                        <th className="font-normal pb-1 text-right">Atención pac.</th>
                        <th className="font-normal pb-1 text-right">Ausencia</th>
                        <th className="font-normal pb-1 text-right">Totales</th>
                        <th className="font-normal pb-1 text-right">Extra</th>
                        <th className="font-normal pb-1 text-right">Ingreso</th>
                        <th className="font-normal pb-1 text-right">Finaliz.</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-gray-50">
                      {fila.semanas.map((s) => (
                        <tr key={s.lunes} className={s.cuentaParaEsteMes ? "" : "opacity-50"}>
                          <td className="py-1">
                            {s.lunes} — {sumarDias(s.lunes, 6)}
                            {!s.cuentaParaEsteMes && (
                              <span className="text-gray-400"> — se paga el período anterior</span>
                            )}
                          </td>
                          <td className="py-1 text-right">{s.horasTrabajadas.toFixed(1)}</td>
                          <td className="py-1 text-right text-violet-600">
                            {s.minutosCompensados > 0 ? (s.minutosCompensados / 60).toFixed(1) : "—"}
                          </td>
                          <td className="py-1 text-right text-indigo-600">{s.horasFestivo > 0 ? `+${s.horasFestivo.toFixed(1)}` : "—"}</td>
                          <td className="py-1 text-right text-pink-600">
                            {(extraAtencionPorPersonaYSemana[`${fila.perfilId}|${s.lunes}`] ?? 0) > 0
                              ? (extraAtencionPorPersonaYSemana[`${fila.perfilId}|${s.lunes}`] ?? 0).toFixed(1)
                              : "—"}
                          </td>
                          <td className="py-1 text-right text-sky-600">
                            {s.horasDescuentoAusencia > 0 ? `+${s.horasDescuentoAusencia.toFixed(1)}` : "—"}
                          </td>
                          <td className="py-1 text-right font-medium">
                            {(
                              s.horas +
                              s.horasDescuentoAusencia +
                              (extraAtencionSinMarcaPorPersonaYSemana[`${fila.perfilId}|${s.lunes}`] ?? 0)
                            ).toFixed(1)}
                          </td>
                          <td className="py-1 text-right text-emerald-700">{s.horasExtra > 0 ? s.horasExtra.toFixed(1) : "—"}</td>
                          <td className="py-1 text-right text-amber-600">
                            {s.minutosIngresoEntrada > 0 ? (s.minutosIngresoEntrada / 60).toFixed(1) : "—"}
                          </td>
                          <td className="py-1 text-right text-blue-600">
                            {s.minutosIngresoSalida > 0 ? (s.minutosIngresoSalida / 60).toFixed(1) : "—"}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                    <tfoot>
                      <tr className="border-t border-gray-200 font-medium">
                        <td className="py-1">Total</td>
                        <td className="py-1 text-right"></td>
                        <td className="py-1 text-right text-violet-700">
                          {compensadoEstePeriodo > 0 ? compensadoEstePeriodo.toFixed(1) : "—"}
                        </td>
                        <td className="py-1 text-right" colSpan={5}></td>
                        <td className="py-1 text-right text-amber-600">
                          {ingresoEntradaEstePeriodo > 0 ? ingresoEntradaEstePeriodo.toFixed(1) : "—"}
                        </td>
                        <td className="py-1 text-right text-blue-600">
                          {ingresoSalidaEstePeriodo > 0 ? ingresoSalidaEstePeriodo.toFixed(1) : "—"}
                        </td>
                      </tr>
                    </tfoot>
                  </table>
                </div>
                <div className="text-sm text-right mt-1.5 pt-1.5 border-t border-gray-100 space-y-0.5">
                  <p>
                    <span className="text-gray-500">Horas extra del período: </span>
                    <span className={`font-semibold ${fila.totalHorasExtra > 0 ? "text-emerald-700" : "text-gray-400"}`}>
                      {fila.totalHorasExtra.toFixed(1)} h
                    </span>
                  </p>
                  {persona?.saldoAnteriorFecha && (
                    <>
                      <p>
                        <span className="text-gray-500">Ingreso del período (tardanzas de entrada sin autorizar): </span>
                        <span
                          className={`font-semibold ${ingresoEntradaEstePeriodo > 0 ? "text-amber-600" : "text-gray-400"}`}
                        >
                          {ingresoEntradaEstePeriodo.toFixed(1)} h
                        </span>
                      </p>
                      <p>
                        <span className="text-gray-500">Finalización jornada del período (salida temprano sin autorizar): </span>
                        <span
                          className={`font-semibold ${ingresoSalidaEstePeriodo > 0 ? "text-blue-600" : "text-gray-400"}`}
                        >
                          {ingresoSalidaEstePeriodo.toFixed(1)} h
                        </span>
                      </p>
                      <p>
                        <span className="text-gray-500">Saldo anterior − Compensadas del período: </span>
                        <span className={`font-semibold ${saldoRestante >= 0 ? "text-violet-700" : "text-red-600"}`}>
                          {saldoRestante.toFixed(1)} h
                        </span>
                      </p>
                      <p>
                        <span className="text-gray-500">Liquidación (pasa como saldo al próximo período): </span>
                        <span className={`font-semibold ${liquidacion >= 0 ? "text-violet-700" : "text-red-600"}`}>
                          {liquidacion.toFixed(1)} h
                        </span>
                      </p>
                    </>
                  )}
                </div>
                {(() => {
                  const observaciones = [
                    ...(ausenciasPorPersona[fila.perfilId] ?? []).map((a) => ({
                      fecha: a.fecha,
                      texto: ETIQUETAS_AUSENCIA[a.tipo],
                      color: COLOR_AUSENCIA[a.tipo],
                      minutosCompensados: 0,
                    })),
                    ...(notasPorPersona[fila.perfilId] ?? []).map((n) => ({
                      fecha: n.fecha,
                      texto: n.nota,
                      color: "text-gray-500",
                      minutosCompensados: n.minutosCompensados,
                    })),
                    ...Object.entries(extraAtencionPorPersonaYDia)
                      .filter(([clave]) => clave.startsWith(`${fila.perfilId}|`))
                      .map(([clave, horas]) => ({
                        fecha: clave.split("|")[1],
                        texto: `${Math.round(horas * 60)} minutos extra acumulados por ${extraAtencionMotivoPorPersonaYDia[clave] ?? "atención de paciente"}`,
                        color: "text-pink-600",
                        minutosCompensados: 0,
                      })),
                    ...(historialTardanzasPorPersona[fila.perfilId] ?? []).map((h) => ({
                      fecha: h.fecha,
                      texto: h.texto,
                      color: h.tipo === "salida_temprana" ? "text-blue-600" : "text-amber-600",
                      minutosCompensados: 0,
                    })),
                  ].sort((a, b) => a.fecha.localeCompare(b.fecha));
                  if (observaciones.length === 0) return null;
                  return (
                    <div className="mt-2 pt-2 border-t border-gray-100 space-y-0.5">
                      {observaciones.map((o, i) => (
                        <p key={`${o.fecha}-${i}`} className={`text-xs ${o.color}`}>
                          <span className="font-medium">{formatFechaLarga(o.fecha)}:</span> {o.texto}
                          {o.minutosCompensados > 0 && (
                            <span className="text-violet-600 font-medium"> (+{o.minutosCompensados}min comp.)</span>
                          )}
                        </p>
                      ))}
                    </div>
                  );
                })()}
              </div>
              );
            })}
          </div>
        )}
      </div>

      {perfil?.rol === "admin" && (
        <div className="bg-white rounded-xl border border-gray-200 p-4 space-y-3">
          <h2 className="font-semibold text-tinta">Reporte de tardanzas</h2>
          <p className="text-xs text-gray-400">
            Cuántas veces ha llegado tarde (sin autorización) cada persona de una sede en un rango de fechas — para
            procesos disciplinarios. Mismo cálculo que ya se ve en "Horas trabajadas por período" arriba.
          </p>
          <div className="flex items-end gap-2 flex-wrap">
            <label className="text-xs text-gray-500">
              Sede
              <select
                value={sedeTardanzas}
                onChange={(e) => setSedeTardanzas(e.target.value)}
                className="block mt-0.5 rounded-lg border border-gray-300 px-3 py-2 text-sm"
              >
                {Array.from(new Set(personas.map((p) => p.sedeNombre).filter((s): s is string => !!s))).map((s) => (
                  <option key={s} value={s}>
                    {s}
                  </option>
                ))}
              </select>
            </label>
            <label className="text-xs text-gray-500">
              Desde
              <input
                type="date"
                value={inicioTardanzas}
                onChange={(e) => setInicioTardanzas(e.target.value)}
                className="block mt-0.5 rounded-lg border border-gray-300 px-3 py-2 text-sm"
              />
            </label>
            <label className="text-xs text-gray-500">
              Hasta
              <input
                type="date"
                value={finTardanzas}
                onChange={(e) => setFinTardanzas(e.target.value)}
                className="block mt-0.5 rounded-lg border border-gray-300 px-3 py-2 text-sm"
              />
            </label>
            <button
              onClick={cargarResumenTardanzas}
              disabled={cargandoTardanzas}
              className="rounded-lg bg-[var(--acento)] text-white px-4 py-2 text-sm font-medium disabled:opacity-40"
            >
              {cargandoTardanzas ? "Calculando…" : "Generar reporte"}
            </button>
            {resumenTardanzas.length > 0 && (
              <button onClick={imprimirResumenTardanzas} className="rounded-lg border border-gray-300 px-4 py-2 text-sm font-medium">
                Imprimir / PDF
              </button>
            )}
          </div>
          {resumenTardanzas.length > 0 && (
            <div className="divide-y divide-gray-100">
              {resumenTardanzas.map((r) => (
                <div key={r.perfilId} className="py-2">
                  <div className="flex items-center justify-between text-sm">
                    <span className="font-medium">{r.nombre}</span>
                    <span className="font-semibold text-amber-700">{r.veces} veces tarde</span>
                  </div>
                  <div className="mt-1 space-y-0.5">
                    {r.detalle.map((d, i) => (
                      <p key={i} className="text-xs text-gray-500">
                        {formatFechaLarga(d.fecha)}: {d.texto}
                      </p>
                    ))}
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {perfil?.rol === "admin" && (
        <div className="bg-white rounded-xl border border-gray-200 p-4 space-y-3">
          <h2 className="font-semibold text-tinta">Períodos de liquidación</h2>
          <p className="text-xs text-gray-400">
            El ciclo real de pago no coincide con el mes calendario (ej. 31 de agosto al 27 de septiembre). Crea acá
            esos rangos para poder ver el reporte de arriba agrupado por período en vez de por mes.
          </p>
          <div className="flex items-end gap-2 flex-wrap">
            <input
              value={etiquetaPeriodoNueva}
              onChange={(e) => setEtiquetaPeriodoNueva(e.target.value)}
              placeholder="Ej: 31 ago - 27 sept"
              className="flex-1 min-w-[140px] rounded-lg border border-gray-300 px-3 py-2 text-sm"
            />
            <input
              type="date"
              value={inicioPeriodoNuevo}
              onChange={(e) => setInicioPeriodoNuevo(e.target.value)}
              className="rounded-lg border border-gray-300 px-3 py-2 text-sm"
            />
            <span className="text-xs text-gray-400">a</span>
            <input
              type="date"
              value={finPeriodoNuevo}
              onChange={(e) => setFinPeriodoNuevo(e.target.value)}
              className="rounded-lg border border-gray-300 px-3 py-2 text-sm"
            />
            <button
              onClick={crearPeriodoLiquidacion}
              disabled={!etiquetaPeriodoNueva.trim() || !inicioPeriodoNuevo || !finPeriodoNuevo || guardandoPeriodo}
              className="rounded-lg bg-[var(--acento)] text-white px-4 py-2 text-sm font-medium disabled:opacity-40"
            >
              {guardandoPeriodo ? "Guardando…" : "Crear período"}
            </button>
          </div>
          {errorPeriodoLiq && <p className="text-sm text-red-600">{errorPeriodoLiq}</p>}
          {periodosLiquidacion.length > 0 && (
            <div className="divide-y divide-gray-50">
              {periodosLiquidacion.map((p) => (
                <div key={p.id} className="flex items-center justify-between py-1 text-sm">
                  <span>
                    {p.etiqueta} <span className="text-gray-400">({p.fecha_inicio} — {p.fecha_fin})</span>
                  </span>
                  <button onClick={() => eliminarPeriodoLiquidacion(p.id)} className="text-xs text-red-500 hover:underline">
                    Quitar
                  </button>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {perfil?.rol === "admin" && (
        <div className="bg-white rounded-xl border border-gray-200 p-4 space-y-4">
          <div className="flex items-center justify-between flex-wrap gap-2">
            <h2 className="font-semibold text-tinta">Control de vacaciones e incapacidades</h2>
            <input
              type="month"
              value={controlMes}
              onChange={(e) => setControlMes(e.target.value)}
              className="rounded-lg border border-gray-300 px-2 py-1 text-sm"
            />
          </div>
          {(["vacaciones", "incapacidad", "descanso"] as const).map((tipo) => {
            const filas = controlAusencias.filter((a) => a.tipo === tipo).sort((a, b) => a.fecha.localeCompare(b.fecha));
            return (
              <div key={tipo}>
                <h3 className="text-sm font-semibold text-gray-500 mb-1">
                  {ETIQUETAS_AUSENCIA[tipo]} ({filas.length})
                </h3>
                {filas.length === 0 ? (
                  <p className="text-xs text-gray-400">Sin registros este mes.</p>
                ) : (
                  <div className="divide-y divide-gray-50">
                    {filas.map((a) => (
                      <div key={`${a.perfil_id}-${a.fecha}`} className="flex items-center justify-between py-1 text-sm">
                        <span>{a.nombre}</span>
                        <span className="text-gray-500">{formatFechaLarga(a.fecha)}</span>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}

      {perfil?.rol === "admin" && (
        <div className="bg-white rounded-xl border border-gray-200 p-4 space-y-3">
          <h2 className="font-semibold text-tinta">Festivos de Colombia</h2>
          <p className="text-xs text-gray-400">
            Por ley el tiempo del festivo no se le puede descontar a nadie de la meta — se le suma a sus horas como si
            lo hubiera trabajado (igual que un compensado), automático para todo el mundo, sin marcarlo persona por
            persona.
          </p>
          <div className="flex items-end gap-2 flex-wrap">
            <input
              type="date"
              value={fechaFestivoNueva}
              onChange={(e) => setFechaFestivoNueva(e.target.value)}
              className="rounded-lg border border-gray-300 px-3 py-2 text-sm"
            />
            <input
              value={nombreFestivoNuevo}
              onChange={(e) => setNombreFestivoNuevo(e.target.value)}
              placeholder="Ej: Amor y amistad"
              className="flex-1 min-w-[160px] rounded-lg border border-gray-300 px-3 py-2 text-sm"
            />
            <button
              onClick={agregarFestivo}
              disabled={!fechaFestivoNueva || !nombreFestivoNuevo.trim() || guardandoFestivo}
              className="rounded-lg bg-[var(--acento)] text-white px-4 py-2 text-sm font-medium disabled:opacity-40"
            >
              {guardandoFestivo ? "Guardando…" : "Agregar"}
            </button>
          </div>
          {errorFestivo && <p className="text-sm text-red-600">{errorFestivo}</p>}
          {festivos.length > 0 && (
            <div className="divide-y divide-gray-50">
              {festivos.map((f) => (
                <div key={f.fecha} className="flex items-center justify-between py-1 text-sm">
                  <span>
                    {formatFechaLarga(f.fecha)} — {f.nombre}
                  </span>
                  <button onClick={() => eliminarFestivo(f.fecha)} className="text-xs text-red-500 hover:underline">
                    Quitar
                  </button>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {frase && (
        <div className="fixed inset-0 bg-black/60 flex items-center justify-center p-4 z-30">
          <div
            className={`relative max-w-sm w-full rounded-3xl p-8 text-white text-center shadow-2xl overflow-hidden ${
              frase.tipo === "llegada"
                ? "bg-gradient-to-br from-amber-400 via-orange-500 to-rose-500"
                : "bg-gradient-to-br from-indigo-600 via-violet-600 to-purple-700"
            }`}
          >
            <div className="absolute -top-12 -right-12 w-40 h-40 rounded-full bg-white/10" />
            <div className="absolute -bottom-16 -left-12 w-48 h-48 rounded-full bg-white/10" />

            <div className="relative space-y-5">
              <div className="mx-auto w-16 h-16 rounded-full bg-white/20 flex items-center justify-center">
                {frase.tipo === "llegada" ? <Sunrise size={30} /> : <PartyPopper size={30} />}
              </div>
              <div>
                <p className="text-xs font-bold uppercase tracking-widest opacity-80 mb-1">
                  {frase.tipo === "llegada" ? "Para arrancar el día" : "Fin de jornada"}
                </p>
                <p className="text-2xl font-extrabold leading-tight">
                  {frase.tipo === "llegada" ? "¡Buenos días!" : "¡Lo lograste!"}
                </p>
              </div>
              <p className="text-base font-medium leading-snug bg-white/15 rounded-xl px-4 py-3">{frase.texto}</p>
              <button
                onClick={confirmarLecturaFrase}
                className={`w-full rounded-xl bg-white py-3 text-sm font-bold hover:bg-white/90 ${
                  frase.tipo === "llegada" ? "text-orange-600" : "text-violet-700"
                }`}
              >
                Entendido
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
