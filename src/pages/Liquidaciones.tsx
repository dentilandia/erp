import { useEffect, useMemo, useState } from "react";
import { Download, Check, X } from "lucide-react";
import { supabase } from "../lib/supabase";
import { fmtCOP, mesActual, periodoCiclo2625, periodoMesCompleto } from "../lib/format";
import { fetchTodasLasFilas } from "../lib/db";
import { TIPOS_INSUMO_CONSULTA, type Doctora, type Sede, type Laboratorio, type Paciente } from "../lib/types";
import { PacienteAutocomplete } from "../components/PacienteAutocomplete";

const TIPOS_INSUMO_LABEL: Record<string, string> = Object.fromEntries(TIPOS_INSUMO_CONSULTA.map((t) => [t.value, t.label]));

const CONCEPTOS_SEDACION = [
  "Anticipo sedación intravenosa",
  "Sedación intravenosa",
  "Anticipo sedación óxido nitroso",
  "Sedación óxido nitroso",
];

// Desde que el anticipo/pago de sedación se registra como saldo a favor (no
// como concepto administrativo), hay que sumarlo aparte por su motivo — si no,
// desaparecería del reporte el mes en que se cobra el anticipo.
const MOTIVOS_SEDACION_SALDO = ["Anticipo sedación", "Pago sedación"];

const TABS = [
  { value: "doctoras", label: "Odontopediatra" },
  { value: "laboratorios", label: "Laboratorios" },
  { value: "sedacion", label: "Sedación" },
] as const;
type Tab = (typeof TABS)[number]["value"];

function descargarCSV(nombre: string, encabezado: string[], filas: (string | number)[][]) {
  const csv = [encabezado.join(","), ...filas.map((f) => f.join(","))].join("\n");
  const blob = new Blob([csv], { type: "text/csv" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = nombre;
  a.click();
  URL.revokeObjectURL(url);
}

export function Liquidaciones() {
  const [tab, setTab] = useState<Tab>("doctoras");
  const [mes, setMes] = useState(mesActual());
  const [sedes, setSedes] = useState<Sede[]>([]);
  const [sedeId, setSedeId] = useState("");

  useEffect(() => {
    supabase.from("sedes").select("id, nombre, color_acento").order("nombre").then(({ data }) => setSedes((data as Sede[]) ?? []));
  }, []);

  return (
    <div className="max-w-5xl mx-auto space-y-4">
      <div className="flex items-center justify-between flex-wrap gap-2">
        <div className="flex gap-1 bg-white rounded-lg border border-gray-200 p-1">
          {TABS.map((t) => (
            <button
              key={t.value}
              onClick={() => setTab(t.value)}
              className={`px-3 py-1.5 rounded-md text-sm font-medium ${
                tab === t.value ? "bg-[var(--acento)] text-white" : "text-gray-500"
              }`}
            >
              {t.label}
            </button>
          ))}
        </div>
        <div className="flex items-center gap-2">
          <input type="month" value={mes} onChange={(e) => setMes(e.target.value)} className="rounded-lg border border-gray-300 px-3 py-2 text-sm" />
          <select value={sedeId} onChange={(e) => setSedeId(e.target.value)} className="rounded-lg border border-gray-300 px-3 py-2 text-sm">
            <option value="">Todas las sedes</option>
            {sedes.map((s) => (
              <option key={s.id} value={s.id}>
                {s.nombre}
              </option>
            ))}
          </select>
        </div>
      </div>

      {tab === "doctoras" && <LiquidacionDoctoras mes={mes} sedeId={sedeId} sedes={sedes} />}
      {tab === "laboratorios" && <LiquidacionLaboratorios mes={mes} sedeId={sedeId} />}
      {tab === "sedacion" && <LiquidacionSedacion mes={mes} sedeId={sedeId} />}
    </div>
  );
}

// ============================================================
// Odontopediatra (doctoras)
// ============================================================

interface FilaDoctoraSede {
  sedeId: string;
  sedeNombre: string;
  ventas: number;
  labs: number;
  insumos: number;
}

interface DetalleLab {
  fecha: string | null;
  // Fecha real en la que se instaló el aparato — puede ser de un período
  // anterior a `fecha` cuando Tomás editó mes_liquidacion a mano para
  // meterlo en el período actual (factura que llegó tarde). Sirve solo
  // para mostrarle a la doctora que es de un período anterior; no afecta
  // ningún cálculo.
  fechaInstalado: string | null;
  sedeNombre: string;
  paciente: string;
  laboratorio: string;
  facturaNumero: string | null;
  valor: number;
  nota: string | null;
  // true cuando esta orden de laboratorio se editó (se marcó instalado, se le
  // puso la factura, etc.) DESPUÉS de que ya se había guardado la
  // liquidación de esta doctora para este período — esa foto guardada no se
  // actualiza sola, así que esto avisa que puede estar desactualizada.
  actualizadoDespuesDeGuardar: boolean;
}

/** Lo facturado (pagos de procedimientos) por la doctora en un día y sede. */
interface VentaDia {
  fecha: string;
  sedeNombre: string;
  ventas: number;
  pacientes: number;
}

/** Fila del resumen por día: facturado + laboratorios instalados ese día. */
interface ResumenDia {
  fecha: string;
  sedeNombre: string;
  pacientes: number;
  ventas: number;
  labsCantidad: number;
  labsValor: number;
}

/** Un laboratorio es "atrasado" cuando se instaló en un período anterior pero
 *  se metió a pagar en este (mes_liquidacion editado a mano) — ya tiene su
 *  propia página ("aparatos de períodos anteriores"), así que se excluye de
 *  la tabla y el resumen de ESTE período para no mostrarlo dos veces. */
function esAtrasado(d: DetalleLab): boolean {
  return !!(d.fechaInstalado && d.fechaInstalado !== d.fecha);
}

/** Junta lo facturado por día con los laboratorios instalados ese día (misma
 *  fecha con la que el aparato entra a esta liquidación), por fecha y sede.
 *  Los totales cuadran con totalVentas y totalLaboratorios (sin atrasados). */
function resumenDiario(f: FilaDoctora): ResumenDia[] {
  const porClave: Record<string, ResumenDia> = {};
  const fila = (fecha: string, sedeNombre: string) =>
    (porClave[`${fecha}|${sedeNombre}`] ??= { fecha, sedeNombre, pacientes: 0, ventas: 0, labsCantidad: 0, labsValor: 0 });
  for (const v of f.ventasDia) {
    const r = fila(v.fecha, v.sedeNombre);
    r.ventas += v.ventas;
    r.pacientes += v.pacientes;
  }
  for (const d of f.detalleLabs) {
    if (!d.fecha || esAtrasado(d)) continue;
    const r = fila(d.fecha, d.sedeNombre);
    r.labsCantidad += 1;
    r.labsValor += d.valor;
  }
  return Object.values(porClave).sort((a, b) => (a.fecha === b.fecha ? a.sedeNombre.localeCompare(b.sedeNombre) : a.fecha.localeCompare(b.fecha)));
}

interface DetalleInsumo {
  fecha: string;
  sedeNombre: string;
  paciente: string;
  tipo: string;
  valor: number;
}

/** Ajuste administrativo libre (liquidaciones_doctora_conceptos) — monto
 *  que Tomás agrega a mano y que se SUMA al subtotal, no una deducción. */
interface DetalleConcepto {
  id: string;
  concepto: string;
  valor: number;
}

interface FilaDoctora {
  doctora: Doctora;
  totalVentas: number;
  totalLaboratorios: number;
  totalInsumos: number;
  porSede: FilaDoctoraSede[];
  detalleLabs: DetalleLab[];
  detalleInsumos: DetalleInsumo[];
  detalleConceptos: DetalleConcepto[];
  ventasDia: VentaDia[];
  retencionValor: string;
  retencionDepuracionValor: string;
  guardando: boolean;
  guardado: boolean;
  detalleAbierto: boolean;
  historialAbierto: boolean;
  historial: HistorialLiquidacion[];
}

interface FormAtrasado {
  abierto: boolean;
  paciente: Paciente | null;
  laboratorioId: string;
  sedeId: string;
  facturaNumero: string;
  valor: string;
  fechaInstalado: string;
  // Fecha de emisión de la factura (fecha_emision_factura) — campo normal de
  // toda orden de laboratorio, distinto de la fecha de instalación.
  fechaFactura: string;
  guardando: boolean;
}

interface FormConcepto {
  abierto: boolean;
  concepto: string;
  valor: string;
  guardando: boolean;
}

interface HistorialLiquidacion {
  periodoInicio: string;
  periodoFin: string;
  totalVentas: number;
  totalPago: number;
  retencionValor: number | null;
  retencionDepuracionValor: number;
  estado: string;
}

function esc(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

/** El % de honorarios de un doctor en particular — el suyo propio si tiene
 *  un trato especial (doctoras.porcentaje_honorario_pct), si no el global. */
function pctDe(doctora: Doctora, pctGlobal: number): number {
  return doctora.porcentaje_honorario_pct != null ? Number(doctora.porcentaje_honorario_pct) : pctGlobal;
}

/** Página 1: el estado de cuenta en sí (para enviarle a la doctora) — refleja la misma ficha que se ve en pantalla. */
function paginaLiquidacion(periodo: { inicio: string; fin: string }, pctHonorario: number, f: FilaDoctora): string {
  const bruto = f.totalVentas * (pctHonorario / 100);
  const totalLabsAtrasados = f.detalleLabs.filter(esAtrasado).reduce((a, d) => a + d.valor, 0);
  const totalLabsNormal = f.totalLaboratorios - totalLabsAtrasados;
  const totalLaboratoriosInsumos = totalLabsNormal + f.totalInsumos;
  const deduccion = totalLaboratoriosInsumos * (pctHonorario / 100);
  const deduccionAtrasados = totalLabsAtrasados * (pctHonorario / 100);
  const retencionVoluntaria = Number(f.retencionValor) || 0;
  const retencionDepuracion = Number(f.retencionDepuracionValor) || 0;
  const totalConceptos = f.detalleConceptos.reduce((a, c) => a + c.valor, 0);
  const subtotal = bruto - deduccion - deduccionAtrasados + totalConceptos;
  const totalPago = subtotal - retencionVoluntaria - retencionDepuracion;
  const ibc = totalPago * 0.4;

  const filasPorSede = f.porSede
    .map(
      (s) =>
        `<tr><td>${esc(s.sedeNombre)}</td><td class="num">${esc(fmtCOP(s.ventas))}</td><td class="num">${esc(fmtCOP(s.labs))}</td><td class="num">${esc(fmtCOP(s.insumos))}</td></tr>`,
    )
    .join("");

  return `
  <h1>Liquidación — ${esc(f.doctora.nombre)}</h1>
  <p class="periodo">Período ${periodo.inicio} a ${periodo.fin}</p>

  <table>
    <thead><tr><th>Sede</th><th class="num">Ventas</th><th class="num">Laboratorios</th><th class="num">Otros aparatología</th></tr></thead>
    <tbody>
      ${filasPorSede}
      <tr class="total"><td>Total</td><td class="num">${esc(fmtCOP(f.totalVentas))}</td><td class="num">${esc(fmtCOP(f.totalLaboratorios))}</td><td class="num">${esc(fmtCOP(f.totalInsumos))}</td></tr>
    </tbody>
  </table>

  <div class="caja">
    <div class="fila"><span>Honorarios — ${pctHonorario}% de ${esc(fmtCOP(f.totalVentas))} en ventas</span><span class="mas">+${esc(fmtCOP(bruto))}</span></div>
    <div class="fila"><span>Laboratorios + otros aparatología — ${pctHonorario}% de ${esc(fmtCOP(totalLaboratoriosInsumos))} (labs ${esc(fmtCOP(totalLabsNormal))} + otros ${esc(fmtCOP(f.totalInsumos))})</span><span class="menos">-${esc(fmtCOP(deduccion))}</span></div>
    ${
      totalLabsAtrasados > 0
        ? `<div class="fila"><span>Laboratorios período anterior — ${pctHonorario}% de ${esc(fmtCOP(totalLabsAtrasados))}</span><span class="menos">-${esc(fmtCOP(deduccionAtrasados))}</span></div>`
        : ""
    }
    ${
      f.detalleConceptos.length > 0
        ? f.detalleConceptos
            .map(
              (c) =>
                `<div class="fila"><span>${esc(c.concepto)}</span><span class="${c.valor >= 0 ? "mas" : "menos"}">${c.valor >= 0 ? "+" : ""}${esc(fmtCOP(c.valor))}</span></div>`,
            )
            .join("")
        : ""
    }
    <div class="fila subtotal"><span>Total a pagar (valor de la cuenta de cobro)</span><span>${esc(fmtCOP(subtotal))}</span></div>
  </div>

  <div class="retenciones">
    <div class="fila"><span>Retención voluntaria</span><span>${esc(fmtCOP(retencionVoluntaria))}</span></div>
    <div class="fila"><span>Retención depuración de renta</span><span>${esc(fmtCOP(retencionDepuracion))}</span></div>
  </div>

  <div class="total-pagar">
    <span>Valor neto a transferir (después de retenciones)</span>
    <span class="valor">${esc(fmtCOP(totalPago))}</span>
  </div>

  <p class="ibc">IBC seguridad social: <span class="ibc-valor">${esc(fmtCOP(ibc))}</span> <span class="ibc-nota">(informativo, 40% del valor neto a transferir)</span></p>`;
}

/** Texto combinado de nota (50/50 y/o instalado en período anterior) para una fila de laboratorio. */
function notaDetalleLab(d: DetalleLab): string | null {
  const partes = [d.nota, d.fechaInstalado && d.fechaInstalado !== d.fecha ? `instalado en ${d.fechaInstalado}` : null].filter(
    (p): p is string => !!p,
  );
  return partes.length > 0 ? partes.join(" · ") : null;
}

/** Página 2: detalle de laboratorios (aparatos) y otros aparatología de ESTE período. */
function paginaDetalleMes(periodo: { inicio: string; fin: string }, f: FilaDoctora): string {
  const labsDelPeriodo = f.detalleLabs.filter((d) => !esAtrasado(d));
  const totalLabs = labsDelPeriodo.reduce((a, d) => a + d.valor, 0);
  const totalOtros = f.detalleInsumos.reduce((a, d) => a + d.valor, 0);
  const filasLabs = labsDelPeriodo
    .map((d) => {
      const nota = notaDetalleLab(d);
      return `<tr><td>${esc(d.fecha ?? "—")}</td><td>${esc(d.sedeNombre)}</td><td>${esc(d.paciente)}</td><td>${esc(d.laboratorio)}${
        nota ? ` <span class="nota">(${esc(nota)})</span>` : ""
      }</td><td>${esc(d.facturaNumero ?? "—")}</td><td class="num">${esc(fmtCOP(d.valor))}</td></tr>`;
    })
    .join("");
  const filasOtros = f.detalleInsumos
    .map(
      (d) =>
        `<tr><td>${esc(d.fecha)}</td><td>${esc(d.sedeNombre)}</td><td>${esc(d.paciente)}</td><td>${esc(d.tipo)}</td><td class="num">${esc(fmtCOP(d.valor))}</td></tr>`,
    )
    .join("");
  const resumen = resumenDiario(f);
  const filasResumen = resumen
    .map(
      (r) =>
        `<tr><td>${esc(r.fecha)}</td><td>${esc(r.sedeNombre)}</td><td class="num">${r.pacientes}</td><td class="num">${esc(fmtCOP(r.ventas))}</td><td class="num">${r.labsCantidad}</td><td class="num">${esc(fmtCOP(r.labsValor))}</td></tr>`,
    )
    .join("");
  const totPacientes = resumen.reduce((a, r) => a + r.pacientes, 0);
  const totVentas = resumen.reduce((a, r) => a + r.ventas, 0);
  const totLabsCant = resumen.reduce((a, r) => a + r.labsCantidad, 0);
  return `
  <h1>Detalle de laboratorios y aparatología — ${esc(f.doctora.nombre)}</h1>
  <p class="periodo">Período ${periodo.inicio} a ${periodo.fin}</p>

  <h2>Resumen por día</h2>
  <table>
    <thead><tr><th>Fecha</th><th>Sede</th><th class="num">Pacientes</th><th class="num">Facturado</th><th class="num">Labs instalados</th><th class="num">Valor labs</th></tr></thead>
    <tbody>${filasResumen || `<tr><td colspan="6">Sin días atendidos en este período.</td></tr>`}</tbody>
    <tfoot><tr><td colspan="2">Total (${resumen.length} día${resumen.length === 1 ? "" : "s"})</td><td class="num">${totPacientes}</td><td class="num">${esc(fmtCOP(totVentas))}</td><td class="num">${totLabsCant}</td><td class="num">${esc(fmtCOP(totalLabs))}</td></tr></tfoot>
  </table>

  <h2>Laboratorios (aparatos) instalados este período</h2>
  <table>
    <thead><tr><th>Fecha</th><th>Sede</th><th>Paciente</th><th>Laboratorio</th><th>Factura</th><th class="num">Valor</th></tr></thead>
    <tbody>${filasLabs || `<tr><td colspan="6">Sin laboratorios en este período.</td></tr>`}</tbody>
    <tfoot><tr><td colspan="5">Total laboratorios</td><td class="num">${esc(fmtCOP(totalLabs))}</td></tr></tfoot>
  </table>

  <h2>Otros aparatología</h2>
  <table>
    <thead><tr><th>Fecha</th><th>Sede</th><th>Paciente</th><th>Insumo</th><th class="num">Valor</th></tr></thead>
    <tbody>${filasOtros || `<tr><td colspan="5">Sin otros aparatología en este período.</td></tr>`}</tbody>
    <tfoot><tr><td colspan="4">Total otros aparatología</td><td class="num">${esc(fmtCOP(totalOtros))}</td></tr></tfoot>
  </table>`;
}

/** Página 3: aparatos que salen en el detalle de este período pero se instalaron en uno anterior (mes_liquidacion se editó a mano). */
function paginaAtrasados(periodo: { inicio: string; fin: string }, atrasados: DetalleLab[]): string {
  const totalAtrasados = atrasados.reduce((a, d) => a + d.valor, 0);
  const filas = atrasados
    .map(
      (d) =>
        `<tr><td>${esc(d.fechaInstalado ?? "—")}</td><td>${esc(d.sedeNombre)}</td><td>${esc(d.paciente)}</td><td>${esc(d.laboratorio)}</td><td>${esc(d.facturaNumero ?? "—")}</td><td class="num">${esc(fmtCOP(d.valor))}</td></tr>`,
    )
    .join("");
  return `
  <h1>Aparatos de períodos anteriores por liquidar</h1>
  <p class="periodo">Instalados antes del ${periodo.inicio}, cobrados en este período.</p>

  <table>
    <thead><tr><th>Fecha instalación</th><th>Sede</th><th>Paciente</th><th>Laboratorio</th><th>Factura</th><th class="num">Valor</th></tr></thead>
    <tbody>${filas}</tbody>
    <tfoot><tr><td colspan="5">Total aparatos de períodos anteriores</td><td class="num">${esc(fmtCOP(totalAtrasados))}</td></tr></tfoot>
  </table>`;
}

/** Une las páginas en un solo documento imprimible — la doctora/admin le da "Guardar como PDF" desde el diálogo de impresión. */
function generarLiquidacionCompletaPDF(periodo: { inicio: string; fin: string }, pctHonorario: number, f: FilaDoctora) {
  const paginas = [paginaLiquidacion(periodo, pctHonorario, f), paginaDetalleMes(periodo, f)];
  const atrasados = f.detalleLabs.filter(esAtrasado);
  if (atrasados.length > 0) paginas.push(paginaAtrasados(periodo, atrasados));
  const html = `<!doctype html>
<html><head><meta charset="utf-8" />
<title>Liquidación - ${esc(f.doctora.nombre)}</title>
<style>
  body { font-family: Arial, Helvetica, sans-serif; color: #2E253A; padding: 24px; }
  h1 { font-size: 18px; margin: 0 0 2px; }
  h2 { font-size: 14px; margin: 22px 0 6px; }
  p.periodo { color: #666; font-size: 12px; margin: 0 0 20px; }
  table { width: 100%; border-collapse: collapse; font-size: 13px; margin-bottom: 16px; }
  th, td { border: 1px solid #ddd; padding: 7px 10px; text-align: left; }
  th { background: #f5f5f5; font-size: 12px; color: #666; }
  .num { text-align: right; }
  .nota { color: #888; }
  tr.total td, tfoot td { font-weight: 700; background: #faf8fc; }
  .caja { border: 1px solid #ddd; border-radius: 8px; padding: 12px 14px; background: #faf8fc; margin-bottom: 16px; }
  .fila { display: flex; justify-content: space-between; padding: 3px 0; }
  .fila.subtotal { border-top: 1px solid #ddd; margin-top: 6px; padding-top: 8px; font-weight: 700; }
  .mas { color: #0a7a4a; font-weight: 600; }
  .menos { color: #b3261e; font-weight: 600; }
  .retenciones .fila { padding: 5px 0; }
  .total-pagar { display: flex; justify-content: space-between; align-items: baseline; padding: 12px 14px;
    background: #efe9f6; border-radius: 8px; margin: 10px 0; }
  .total-pagar .valor { font-size: 20px; font-weight: 700; }
  .ibc { font-size: 17px; font-weight: 700; color: #2E253A; margin-top: 18px; }
  .ibc-valor { font-size: 17px; }
  .ibc-nota { font-size: 11px; font-weight: 400; color: #888; }
  .pagina:not(:last-child) { page-break-after: always; }
  .btn-imprimir {
    position: fixed; top: 14px; right: 14px; background: #2E253A; color: #fff; border: none;
    border-radius: 8px; padding: 8px 14px; font-size: 13px; font-family: inherit; cursor: pointer;
  }
  @media print { body { padding: 0; } .btn-imprimir { display: none; } }
</style>
</head>
<body>
  <button class="btn-imprimir" onclick="window.print()">Imprimir / Guardar como PDF</button>
  ${paginas.map((p) => `<div class="pagina">${p}</div>`).join("\n")}
</body></html>`;
  const ventana = window.open("", "_blank");
  if (!ventana) {
    window.alert("El navegador bloqueó la ventana de impresión — permite ventanas emergentes para este sitio e inténtalo de nuevo.");
    return;
  }
  ventana.document.write(html);
  ventana.document.close();
  ventana.focus();
}

function LiquidacionDoctoras({ mes, sedeId, sedes }: { mes: string; sedeId: string; sedes: Sede[] }) {
  const periodo = useMemo(() => periodoCiclo2625(mes), [mes]);
  const [pctHonorario, setPctHonorario] = useState(30);
  const [filas, setFilas] = useState<FilaDoctora[]>([]);
  const [cargando, setCargando] = useState(true);
  const [laboratorios, setLaboratorios] = useState<Laboratorio[]>([]);
  // Se sube en 1 cada vez que se agrega a mano un aparato de período
  // anterior, para forzar a recargar el efecto de abajo y que aparezca de
  // una vez en el detalle y en los totales.
  const [recargar, setRecargar] = useState(0);
  const [formsAtrasado, setFormsAtrasado] = useState<Record<string, FormAtrasado>>({});
  const [formsConcepto, setFormsConcepto] = useState<Record<string, FormConcepto>>({});
  // Doctoras activas, para poder agregar a la liquidación a una que no tuvo
  // movimientos en el período (ej. no fue a trabajar) y así ponerle un
  // concepto administrativo. Una vez tiene un concepto, aparece sola.
  const [todasDoctoras, setTodasDoctoras] = useState<Doctora[]>([]);
  const [doctorasExtra, setDoctorasExtra] = useState<string[]>([]);

  useEffect(() => {
    supabase.from("laboratorios").select("*").order("nombre").then(({ data }) => setLaboratorios((data as Laboratorio[]) ?? []));
  }, []);

  useEffect(() => {
    (async () => {
      setCargando(true);
      const { data: precio } = await supabase.from("precios_config").select("valor").eq("clave", "porcentaje_honorario").maybeSingle();
      const pct = precio ? Number(precio.valor) : 30;
      setPctHonorario(pct);

      const { data: doctoras } = await supabase.from("doctoras").select("*").order("nombre");
      setTodasDoctoras((doctoras as Doctora[]) ?? []);
      const sedeNombre: Record<string, string> = Object.fromEntries(sedes.map((s) => [s.id, s.nombre]));
      const doctoraNombrePorId: Record<string, string> = Object.fromEntries(
        ((doctoras as Doctora[]) ?? []).map((d) => [d.id, d.nombre]),
      );

      type PagoRowLiq = { valor: number; cargos: { doctora_id: string; sede_id: string; fecha: string; visita_id: string | null } };
      const pagosData = await fetchTodasLasFilas<PagoRowLiq>((desde, hasta) => {
        let q = supabase
          .from("cargo_pagos")
          .select("valor, cargos!inner(categoria, doctora_id, sede_id, fecha, visita_id)")
          .eq("cargos.categoria", "procedimiento")
          .gte("cargos.fecha", periodo.inicio)
          .lte("cargos.fecha", periodo.fin)
          .range(desde, hasta);
        if (sedeId) q = q.eq("cargos.sede_id", sedeId);
        return q as unknown as PromiseLike<{ data: PagoRowLiq[] | null }>;
      });
      const ventasPorDoctora: Record<string, number> = {};
      const ventasPorDoctoraSede: Record<string, Record<string, number>> = {};
      // Resumen por día (fecha + sede): lo facturado y cuántos pacientes
      // (visitas distintas) se atendieron ese día.
      const ventasDiaPorDoctora: Record<string, Record<string, { fecha: string; sedeId: string; ventas: number; visitas: Set<string> }>> = {};
      for (const p of pagosData) {
        const { doctora_id, sede_id, fecha, visita_id } = p.cargos;
        const dia = ((ventasDiaPorDoctora[doctora_id] ??= {})[`${fecha}|${sede_id}`] ??= {
          fecha, sedeId: sede_id, ventas: 0, visitas: new Set<string>(),
        });
        dia.ventas += Number(p.valor);
        if (visita_id) dia.visitas.add(visita_id);
        ventasPorDoctora[doctora_id] = (ventasPorDoctora[doctora_id] ?? 0) + Number(p.valor);
        ventasPorDoctoraSede[doctora_id] = ventasPorDoctoraSede[doctora_id] ?? {};
        ventasPorDoctoraSede[doctora_id][sede_id] = (ventasPorDoctoraSede[doctora_id][sede_id] ?? 0) + Number(p.valor);
      }

      // Si el período ya se había liquidado antes (ej. la doctora entregó la
      // depuración de renta después de guardar), recuperamos lo guardado en vez
      // de recalcular desde cero, para no perder ediciones manuales previas.
      // updated_at también sirve para detectar, más abajo, qué laboratorios se
      // editaron DESPUÉS de esa foto guardada (ver actualizadoDespuesDeGuardar).
      const { data: guardadasData } = await supabase
        .from("liquidaciones_doctora")
        .select("doctora_id, retencion_valor, retencion_depuracion_valor, updated_at")
        .eq("periodo_inicio", periodo.inicio)
        .eq("periodo_fin", periodo.fin);
      const guardadaPorDoctora: Record<
        string,
        { retencionValor: number | null; retencionDepuracion: number; updatedAt: string }
      > = {};
      for (const g of (guardadasData as {
        doctora_id: string; retencion_valor: number | null; retencion_depuracion_valor: number; updated_at: string;
      }[]) ?? []) {
        guardadaPorDoctora[g.doctora_id] = {
          retencionValor: g.retencion_valor,
          retencionDepuracion: Number(g.retencion_depuracion_valor ?? 0),
          updatedAt: g.updated_at,
        };
      }

      type LabRowLiq = {
        doctora_id: string; doctora_instala_id: string | null; tipo_servicio: string; sede_id: string; valor_factura: number;
        mes_liquidacion: string | null; fecha_emision_factura: string | null; fecha_recibido: string | null; fecha_instalado: string | null;
        factura_numero: string | null; updated_at: string;
        pacientes: { nombre: string } | null; laboratorios: { nombre: string } | null;
      };
      const labsData = await fetchTodasLasFilas<LabRowLiq>((desde, hasta) => {
        let q = supabase
          .from("lab_ordenes")
          .select(
            "doctora_id, doctora_instala_id, tipo_servicio, sede_id, valor_factura, mes_liquidacion, fecha_emision_factura, fecha_recibido, fecha_instalado, factura_numero, updated_at, pacientes(nombre), laboratorios(nombre)",
          )
          .not("valor_factura", "is", null)
          // Sin esto no había ningún orden garantizado — el detalle de
          // aparatos instalados de cada doctora salía revuelto, sin que
          // coincidiera con la fecha de instalación (que es justo lo que
          // determina en qué liquidación entra cada uno).
          .order("fecha_instalado", { ascending: false })
          .range(desde, hasta);
        if (sedeId) q = q.eq("sede_id", sedeId);
        return q as unknown as PromiseLike<{ data: LabRowLiq[] | null }>;
      });
      const labsPorDoctora: Record<string, number> = {};
      const labsPorDoctoraSede: Record<string, Record<string, number>> = {};
      const detalleLabsPorDoctora: Record<string, DetalleLab[]> = {};
      const sumarLab = (doctoraId: string, sedeIdItem: string, valor: number) => {
        labsPorDoctora[doctoraId] = (labsPorDoctora[doctoraId] ?? 0) + valor;
        labsPorDoctoraSede[doctoraId] = labsPorDoctoraSede[doctoraId] ?? {};
        labsPorDoctoraSede[doctoraId][sedeIdItem] = (labsPorDoctoraSede[doctoraId][sedeIdItem] ?? 0) + valor;
      };
      const agregarDetalleLab = (doctoraId: string, det: DetalleLab) => {
        detalleLabsPorDoctora[doctoraId] = detalleLabsPorDoctora[doctoraId] ?? [];
        detalleLabsPorDoctora[doctoraId].push(det);
      };
      const editadoDespuesDeGuardar = (doctoraId: string, updatedAt: string) => {
        const g = guardadaPorDoctora[doctoraId];
        return !!g && updatedAt > g.updatedAt;
      };
      for (const l of labsData) {
        // Se paga por aparato instalado, no por factura recibida — el período
        // de liquidación se define por cuándo se instaló (independiente de
        // cuándo se emitió o recibió la factura). mes_liquidacion es el
        // override manual para aparatos que se descubren sin liquidar después.
        const fechaComparar = l.mes_liquidacion ?? l.fecha_instalado;
        if (!fechaComparar || fechaComparar < periodo.inicio || fechaComparar > periodo.fin) continue;
        // Órdenes duplicadas que se dejaron en $0 con "DUPLICADO" en la
        // factura para anularlas (ver esDuplicadoEnCero) — no se le muestran
        // a la doctora, igual que ya no se le muestran al laboratorio.
        if (esDuplicadoEnCero({ valor_factura: Number(l.valor_factura), factura_numero: l.factura_numero })) continue;
        const valor = Number(l.valor_factura);
        const sedeNom = sedeNombre[l.sede_id] ?? "—";
        const paciente = l.pacientes?.nombre ?? "—";
        const laboratorio = l.laboratorios?.nombre ?? "—";
        // Fabricación con doctora de instalación distinta a quien tomó la impresión
        // se reparte 50/50; en reparación (o sin doctora_instala_id) va completo a doctora_id.
        if (l.tipo_servicio === "fabricacion" && l.doctora_instala_id && l.doctora_instala_id !== l.doctora_id) {
          sumarLab(l.doctora_id, l.sede_id, valor / 2);
          sumarLab(l.doctora_instala_id, l.sede_id, valor / 2);
          const nombreImpresion = doctoraNombrePorId[l.doctora_id] ?? "—";
          const nombreInstala = doctoraNombrePorId[l.doctora_instala_id] ?? "—";
          agregarDetalleLab(l.doctora_id, {
            fecha: fechaComparar, fechaInstalado: l.fecha_instalado, sedeNombre: sedeNom, paciente, laboratorio, facturaNumero: l.factura_numero,
            valor: valor / 2, nota: `50/50 con ${nombreInstala}, que instaló`,
            actualizadoDespuesDeGuardar: editadoDespuesDeGuardar(l.doctora_id, l.updated_at),
          });
          agregarDetalleLab(l.doctora_instala_id, {
            fecha: fechaComparar, fechaInstalado: l.fecha_instalado, sedeNombre: sedeNom, paciente, laboratorio, facturaNumero: l.factura_numero,
            valor: valor / 2, nota: `50/50 con ${nombreImpresion}, que tomó la impresión`,
            actualizadoDespuesDeGuardar: editadoDespuesDeGuardar(l.doctora_instala_id, l.updated_at),
          });
        } else {
          sumarLab(l.doctora_id, l.sede_id, valor);
          agregarDetalleLab(l.doctora_id, {
            fecha: fechaComparar, fechaInstalado: l.fecha_instalado, sedeNombre: sedeNom, paciente, laboratorio, facturaNumero: l.factura_numero,
            valor, nota: null,
            actualizadoDespuesDeGuardar: editadoDespuesDeGuardar(l.doctora_id, l.updated_at),
          });
        }
      }

      // Insumos de aparatología (elásticos intraoral, tracción extra oral, máscara
      // facial) también los paga la doctora al mismo % que su honorario, igual que
      // los laboratorios — se suman a la misma base antes de aplicar el %.
      type InsumoRowLiq = {
        valor_costo: number; tipo: string;
        visitas: { doctora_id: string; sede_id: string; fecha: string; pacientes: { nombre: string } | null };
      };
      const insumosData = await fetchTodasLasFilas<InsumoRowLiq>((desde, hasta) => {
        let q = supabase
          .from("insumos_consulta")
          .select("valor_costo, tipo, visitas!inner(doctora_id, sede_id, fecha, pacientes(nombre))")
          .gte("visitas.fecha", periodo.inicio)
          .lte("visitas.fecha", periodo.fin)
          .range(desde, hasta);
        if (sedeId) q = q.eq("visitas.sede_id", sedeId);
        return q as unknown as PromiseLike<{ data: InsumoRowLiq[] | null }>;
      });
      const insumosPorDoctora: Record<string, number> = {};
      const insumosPorDoctoraSede: Record<string, Record<string, number>> = {};
      const detalleInsumosPorDoctora: Record<string, DetalleInsumo[]> = {};
      for (const i of insumosData) {
        const { doctora_id, sede_id, fecha, pacientes } = i.visitas;
        const valor = Number(i.valor_costo);
        insumosPorDoctora[doctora_id] = (insumosPorDoctora[doctora_id] ?? 0) + valor;
        insumosPorDoctoraSede[doctora_id] = insumosPorDoctoraSede[doctora_id] ?? {};
        insumosPorDoctoraSede[doctora_id][sede_id] = (insumosPorDoctoraSede[doctora_id][sede_id] ?? 0) + valor;
        detalleInsumosPorDoctora[doctora_id] = detalleInsumosPorDoctora[doctora_id] ?? [];
        detalleInsumosPorDoctora[doctora_id].push({
          fecha,
          sedeNombre: sedeNombre[sede_id] ?? "—",
          paciente: pacientes?.nombre ?? "—",
          tipo: TIPOS_INSUMO_LABEL[i.tipo] ?? i.tipo,
          valor,
        });
      }

      // Ajustes administrativos libres (ver agregarConceptoAdministrativo) —
      // no están atados a una sede, se suman completos a la doctora sea cual
      // sea la sede activa en este reporte.
      const { data: conceptosData } = await supabase
        .from("liquidaciones_doctora_conceptos")
        .select("id, doctora_id, concepto, valor")
        .eq("periodo_inicio", periodo.inicio)
        .eq("periodo_fin", periodo.fin);
      const detalleConceptosPorDoctora: Record<string, DetalleConcepto[]> = {};
      for (const c of (conceptosData as { id: string; doctora_id: string; concepto: string; valor: number }[]) ?? []) {
        (detalleConceptosPorDoctora[c.doctora_id] ??= []).push({ id: c.id, concepto: c.concepto, valor: Number(c.valor) });
      }

      const nuevasFilas: FilaDoctora[] = ((doctoras as Doctora[]) ?? [])
        .filter(
          (d) =>
            (ventasPorDoctora[d.id] ?? 0) > 0 ||
            (labsPorDoctora[d.id] ?? 0) > 0 ||
            (insumosPorDoctora[d.id] ?? 0) > 0 ||
            (detalleConceptosPorDoctora[d.id]?.length ?? 0) > 0 ||
            doctorasExtra.includes(d.id),
        )
        .map((d) => {
          const totalVentas = ventasPorDoctora[d.id] ?? 0;
          const totalLaboratorios = labsPorDoctora[d.id] ?? 0;
          const totalInsumos = insumosPorDoctora[d.id] ?? 0;
          // Algún doctor puede tener un trato especial distinto al % global
          // (ej. León Agudelo: 50% en vez del 30% estándar) — ver
          // doctoras.porcentaje_honorario_pct.
          const pctDoctora = d.porcentaje_honorario_pct != null ? Number(d.porcentaje_honorario_pct) : pct;
          const bruto = totalVentas * (pctDoctora / 100);
          // La retención voluntaria se calcula sobre el subtotal YA
          // descontados laboratorios/insumos (lo que realmente se le va a
          // pagar), no sobre el bruto de honorarios antes de esa deducción.
          const subtotalAntesDeRetenciones = bruto - (totalLaboratorios + totalInsumos) * (pctDoctora / 100);
          const retencionAuto = d.retencion_voluntaria_activa
            ? subtotalAntesDeRetenciones * (Number(d.retencion_voluntaria_pct) / 100)
            : 0;
          const guardada = guardadaPorDoctora[d.id];
          const retencionVoluntariaValor = guardada?.retencionValor != null ? Number(guardada.retencionValor) : retencionAuto;
          const sedeIds = new Set([
            ...Object.keys(ventasPorDoctoraSede[d.id] ?? {}),
            ...Object.keys(labsPorDoctoraSede[d.id] ?? {}),
            ...Object.keys(insumosPorDoctoraSede[d.id] ?? {}),
          ]);
          const porSede: FilaDoctoraSede[] = Array.from(sedeIds).map((sid) => ({
            sedeId: sid,
            sedeNombre: sedeNombre[sid] ?? "—",
            ventas: ventasPorDoctoraSede[d.id]?.[sid] ?? 0,
            labs: labsPorDoctoraSede[d.id]?.[sid] ?? 0,
            insumos: insumosPorDoctoraSede[d.id]?.[sid] ?? 0,
          }));
          return {
            doctora: d,
            totalVentas,
            totalLaboratorios,
            totalInsumos,
            porSede,
            detalleLabs: detalleLabsPorDoctora[d.id] ?? [],
            detalleInsumos: detalleInsumosPorDoctora[d.id] ?? [],
            detalleConceptos: detalleConceptosPorDoctora[d.id] ?? [],
            ventasDia: Object.values(ventasDiaPorDoctora[d.id] ?? {}).map((v) => ({
              fecha: v.fecha,
              sedeNombre: sedeNombre[v.sedeId] ?? "—",
              ventas: v.ventas,
              pacientes: v.visitas.size,
            })),
            retencionValor: retencionVoluntariaValor ? String(Math.round(retencionVoluntariaValor)) : "",
            retencionDepuracionValor: guardada?.retencionDepuracion ? String(Math.round(guardada.retencionDepuracion)) : "",
            guardando: false,
            guardado: false,
            detalleAbierto: false,
            historialAbierto: false,
            historial: [],
          };
        });
      setFilas(nuevasFilas);
      setCargando(false);
    })();
  }, [periodo.inicio, periodo.fin, sedeId, sedes, recargar, doctorasExtra]);

  function actualizarFila(idx: number, cambios: Partial<FilaDoctora>) {
    setFilas((prev) => prev.map((f, i) => (i === idx ? { ...f, ...cambios } : f)));
  }

  const formAtrasadoVacio: FormAtrasado = {
    abierto: false, paciente: null, laboratorioId: "", sedeId: sedeId || "", facturaNumero: "", valor: "", fechaInstalado: "", fechaFactura: "", guardando: false,
  };
  function formAtrasadoDe(doctoraId: string): FormAtrasado {
    return formsAtrasado[doctoraId] ?? formAtrasadoVacio;
  }
  function actualizarFormAtrasado(doctoraId: string, cambios: Partial<FormAtrasado>) {
    setFormsAtrasado((prev) => ({ ...prev, [doctoraId]: { ...formAtrasadoDe(doctoraId), ...cambios } }));
  }

  // Aparato instalado en un período anterior que nunca se le cobró a la
  // doctora — se ingresa a mano acá (Tomás sabe cuáles son, no hay forma
  // confiable de detectarlos solo). Se inserta como una orden de laboratorio
  // normal con mes_liquidacion = este período, así entra automáticamente al
  // total de la doctora y al reporte de pago a laboratorios de este mismo
  // período, exactamente igual que cualquier aparato instalado a tiempo —
  // fecha_instalado queda con la fecha real para que se note en el detalle.
  async function agregarAparatoAtrasado(doctoraId: string) {
    const form = formAtrasadoDe(doctoraId);
    if (
      !form.paciente ||
      !form.laboratorioId ||
      !form.sedeId ||
      !form.facturaNumero.trim() ||
      !Number(form.valor) ||
      !form.fechaInstalado ||
      !form.fechaFactura
    ) {
      return;
    }
    actualizarFormAtrasado(doctoraId, { guardando: true });
    const { error } = await supabase.from("lab_ordenes").insert({
      sede_id: form.sedeId,
      doctora_id: doctoraId,
      paciente_id: form.paciente.id,
      laboratorio_id: form.laboratorioId,
      tipo_servicio: "fabricacion",
      estado: "instalado",
      fecha_envio: form.fechaInstalado,
      fecha_instalado: form.fechaInstalado,
      fecha_emision_factura: form.fechaFactura,
      factura_numero: form.facturaNumero.trim(),
      valor_factura: Number(form.valor),
      mes_liquidacion: periodo.inicio,
    });
    if (error) {
      window.alert(
        error.code === "23505"
          ? `Ya existe un registro con el número "${form.facturaNumero.trim()}" para ese laboratorio — usa un consecutivo distinto.`
          : `No se pudo agregar: ${error.message}`,
      );
      actualizarFormAtrasado(doctoraId, { guardando: false });
      return;
    }
    setFormsAtrasado((prev) => {
      const next = { ...prev };
      delete next[doctoraId];
      return next;
    });
    setRecargar((n) => n + 1);
  }

  const formConceptoVacio: FormConcepto = { abierto: false, concepto: "", valor: "", guardando: false };
  function formConceptoDe(doctoraId: string): FormConcepto {
    return formsConcepto[doctoraId] ?? formConceptoVacio;
  }
  function actualizarFormConcepto(doctoraId: string, cambios: Partial<FormConcepto>) {
    setFormsConcepto((prev) => ({ ...prev, [doctoraId]: { ...formConceptoDe(doctoraId), ...cambios } }));
  }

  // Ajuste administrativo libre: un monto que Tomás escribe a mano (ej.
  // corregir que a esta doctora le faltaron días de otra, mal atribuidos
  // en un período ya cerrado) — se suma al subtotal de esta liquidación,
  // sin tocar ventas/laboratorios/insumos reales.
  async function agregarConceptoAdministrativo(doctoraId: string) {
    const form = formConceptoDe(doctoraId);
    if (!form.concepto.trim() || !Number(form.valor)) return;
    actualizarFormConcepto(doctoraId, { guardando: true });
    const { error } = await supabase.from("liquidaciones_doctora_conceptos").insert({
      doctora_id: doctoraId,
      periodo_inicio: periodo.inicio,
      periodo_fin: periodo.fin,
      concepto: form.concepto.trim(),
      valor: Number(form.valor),
    });
    if (error) {
      window.alert(`No se pudo agregar: ${error.message}`);
      actualizarFormConcepto(doctoraId, { guardando: false });
      return;
    }
    setFormsConcepto((prev) => {
      const next = { ...prev };
      delete next[doctoraId];
      return next;
    });
    setRecargar((n) => n + 1);
  }

  async function eliminarConcepto(id: string) {
    if (!window.confirm("¿Quitar este concepto administrativo de la liquidación?")) return;
    await supabase.from("liquidaciones_doctora_conceptos").delete().eq("id", id);
    setRecargar((n) => n + 1);
  }

  async function alternarHistorial(idx: number) {
    const f = filas[idx];
    if (f.historialAbierto) {
      actualizarFila(idx, { historialAbierto: false });
      return;
    }
    const { data } = await supabase
      .from("liquidaciones_doctora")
      .select("periodo_inicio, periodo_fin, total_ventas, total_pago, retencion_valor, retencion_depuracion_valor, estado")
      .eq("doctora_id", f.doctora.id)
      .order("periodo_inicio", { ascending: false });
    const historial: HistorialLiquidacion[] = (
      (data as {
        periodo_inicio: string; periodo_fin: string; total_ventas: number; total_pago: number;
        retencion_valor: number | null; retencion_depuracion_valor: number | null; estado: string;
      }[]) ?? []
    ).map((r) => ({
      periodoInicio: r.periodo_inicio,
      periodoFin: r.periodo_fin,
      totalVentas: Number(r.total_ventas),
      totalPago: Number(r.total_pago),
      retencionValor: r.retencion_valor != null ? Number(r.retencion_valor) : null,
      retencionDepuracionValor: Number(r.retencion_depuracion_valor ?? 0),
      estado: r.estado,
    }));
    actualizarFila(idx, { historialAbierto: true, historial });
  }

  async function guardarFila(idx: number) {
    const f = filas[idx];
    const pctFila = pctDe(f.doctora, pctHonorario);
    const bruto = f.totalVentas * (pctFila / 100);
    const deduccion = (f.totalLaboratorios + f.totalInsumos) * (pctFila / 100);
    const retencionVoluntaria = Number(f.retencionValor) || 0;
    const retencionDepuracion = Number(f.retencionDepuracionValor) || 0;
    const totalConceptos = f.detalleConceptos.reduce((a, c) => a + c.valor, 0);
    const totalPago = bruto - deduccion + totalConceptos - retencionVoluntaria - retencionDepuracion;
    // IBC (Ingreso Base de Cotización) para seguridad social de independientes:
    // 40% del valor total a pagar, por ley.
    const ibc = totalPago * 0.4;
    actualizarFila(idx, { guardando: true });
    const { data, error } = await supabase
      .from("liquidaciones_doctora")
      .upsert(
        {
          doctora_id: f.doctora.id,
          periodo_inicio: periodo.inicio,
          periodo_fin: periodo.fin,
          total_ventas: f.totalVentas,
          porcentaje: pctFila,
          valor_bruto: bruto,
          total_laboratorios: f.totalLaboratorios,
          total_insumos: f.totalInsumos,
          deduccion_labs_insumos: deduccion,
          total_conceptos_administrativos: totalConceptos,
          total_pago: totalPago,
          retencion_valor: retencionVoluntaria || null,
          retencion_tipo: retencionVoluntaria > 0 ? "voluntaria" : null,
          retencion_depuracion_valor: retencionDepuracion,
          ibc,
          estado: retencionVoluntaria > 0 || retencionDepuracion > 0 ? "retencion_asignada" : "calculada",
        },
        { onConflict: "doctora_id,periodo_inicio,periodo_fin" },
      )
      .select("id")
      .single();
    if (!error && data) {
      if (retencionVoluntaria > 0) {
        await supabase.from("retenciones_historial").insert({
          liquidacion_id: data.id,
          valor: retencionVoluntaria,
          tipo: "voluntaria",
        });
      }
      if (retencionDepuracion > 0) {
        await supabase.from("retenciones_historial").insert({
          liquidacion_id: data.id,
          valor: retencionDepuracion,
          tipo: "depuracion",
        });
      }
    }
    actualizarFila(idx, { guardando: false, guardado: true });
    setTimeout(() => actualizarFila(idx, { guardado: false }), 1500);
  }

  if (cargando) return <p className="text-sm text-gray-400">Cargando…</p>;

  return (
    <div className="space-y-3">
      <p className="text-xs text-gray-400">
        Período {periodo.inicio} a {periodo.fin}. Solo cuenta lo efectivamente cobrado (incluye pagos con saldo a
        favor, no la creación de estos). IBC = 40% del total a pagar (base de cotización a seguridad social).
      </p>
      {(() => {
        const sinMovimientos = todasDoctoras.filter((d) => d.activa && !filas.some((f) => f.doctora.id === d.id));
        if (sinMovimientos.length === 0) return null;
        return (
          <div className="flex items-center gap-2 flex-wrap text-xs text-gray-500">
            <span>¿Falta una doctora que no tuvo movimientos en este período?</span>
            <select
              value=""
              onChange={(e) => e.target.value && setDoctorasExtra((prev) => [...prev, e.target.value])}
              className="rounded-lg border border-gray-300 px-2 py-1 text-xs bg-white"
            >
              <option value="">Agregar doctora a la liquidación…</option>
              {sinMovimientos.map((d) => (
                <option key={d.id} value={d.id}>
                  {d.nombre}
                </option>
              ))}
            </select>
          </div>
        );
      })()}
      {filas.map((f, idx) => {
        const pctFila = pctDe(f.doctora, pctHonorario);
        const bruto = f.totalVentas * (pctFila / 100);
        const atrasados = f.detalleLabs.filter(esAtrasado);
        const totalLabsAtrasados = atrasados.reduce((a, d) => a + d.valor, 0);
        const totalLabsNormal = f.totalLaboratorios - totalLabsAtrasados;
        const editadosDespuesDeGuardar = f.detalleLabs.filter((d) => d.actualizadoDespuesDeGuardar);
        const totalLaboratoriosInsumos = totalLabsNormal + f.totalInsumos;
        const deduccion = totalLaboratoriosInsumos * (pctFila / 100);
        const deduccionAtrasados = totalLabsAtrasados * (pctFila / 100);
        const retencionVoluntaria = Number(f.retencionValor) || 0;
        const retencionDepuracion = Number(f.retencionDepuracionValor) || 0;
        const totalConceptos = f.detalleConceptos.reduce((a, c) => a + c.valor, 0);
        // "Total a pagar" = el valor de la cuenta de cobro, antes de
        // retenciones (esas son un descuento tributario de la doctora, no
        // algo que se le pueda asignar a una sede en particular) — es la
        // base correcta para repartir el gasto entre sedes más abajo.
        const totalCuentaCobro = bruto - deduccion - deduccionAtrasados + totalConceptos;
        const totalPago = totalCuentaCobro - retencionVoluntaria - retencionDepuracion;
        const ibc = totalPago * 0.4;
        return (
          <div key={f.doctora.id} className="bg-white rounded-xl border border-gray-200 p-4">
            <div className="flex items-center gap-2 mb-3">
              <span className="w-3 h-3 rounded-full shrink-0" style={{ background: f.doctora.color_pastel }} />
              <span className="font-semibold text-tinta">{f.doctora.nombre}</span>
            </div>

            {!sedeId && f.porSede.length >= 1 && (
              <div className="rounded-lg border border-gray-200 divide-y divide-gray-100 mb-3">
                <div className="grid grid-cols-4 gap-2 px-3 py-1.5 text-xs font-semibold text-gray-500 bg-gray-50">
                  <span>Sede</span>
                  <span className="text-right">Ventas</span>
                  <span className="text-right">Laboratorios</span>
                  <span className="text-right">Otros aparatología</span>
                </div>
                {f.porSede.map((s) => (
                  <div key={s.sedeId} className="grid grid-cols-4 gap-2 px-3 py-1.5 text-sm">
                    <span>{s.sedeNombre}</span>
                    <span className="text-right">
                      {fmtCOP(s.ventas)}
                      {f.totalVentas > 0 && (
                        <span className="text-gray-400"> ({((s.ventas / f.totalVentas) * 100).toFixed(1)}%)</span>
                      )}
                    </span>
                    <span className="text-right">{fmtCOP(s.labs)}</span>
                    <span className="text-right">{fmtCOP(s.insumos)}</span>
                  </div>
                ))}
                <div className="grid grid-cols-4 gap-2 px-3 py-1.5 text-sm font-semibold bg-gray-50">
                  <span>Total</span>
                  <span className="text-right">{fmtCOP(f.totalVentas)}</span>
                  <span className="text-right">{fmtCOP(f.totalLaboratorios)}</span>
                  <span className="text-right">{fmtCOP(f.totalInsumos)}</span>
                </div>
              </div>
            )}

            <div className="rounded-lg bg-gray-50 border border-gray-200 p-3 space-y-1.5 text-sm mb-3">
              <div className="flex items-center justify-between">
                <span className="text-gray-500">
                  Honorarios — {pctFila}% de {fmtCOP(f.totalVentas)} en ventas
                </span>
                <span className="font-medium text-emerald-700">+{fmtCOP(bruto)}</span>
              </div>
              <div className="flex items-center justify-between">
                <span className="text-gray-500">
                  Laboratorios + otros aparatología — {pctFila}% de {fmtCOP(totalLaboratoriosInsumos)}{" "}
                  (labs {fmtCOP(totalLabsNormal)} + otros {fmtCOP(f.totalInsumos)})
                </span>
                <span className="font-medium text-red-600">-{fmtCOP(deduccion)}</span>
              </div>
              {totalLabsAtrasados > 0 && (
                <div className="flex items-center justify-between">
                  <span className="text-gray-500">
                    Laboratorios período anterior — {pctFila}% de {fmtCOP(totalLabsAtrasados)}
                  </span>
                  <span className="font-medium text-red-600">-{fmtCOP(deduccionAtrasados)}</span>
                </div>
              )}
              {f.detalleConceptos.map((c) => (
                <div key={c.id} className="flex items-center justify-between">
                  <span className="text-gray-500">{c.concepto}</span>
                  <span className={`font-medium ${c.valor >= 0 ? "text-emerald-700" : "text-red-600"}`}>
                    {c.valor >= 0 ? "+" : ""}
                    {fmtCOP(c.valor)}
                  </span>
                </div>
              ))}
              <div className="flex items-center justify-between pt-1.5 border-t border-gray-200 font-bold text-base text-tinta">
                <span>Total a pagar (valor de la cuenta de cobro)</span>
                <span>{fmtCOP(totalCuentaCobro)}</span>
              </div>
            </div>
            <div className="flex items-end gap-4 flex-wrap mb-3">
              <div>
                <label className="block text-xs text-gray-400 mb-1">
                  Retención voluntaria{f.doctora.retencion_voluntaria_activa ? ` (${f.doctora.retencion_voluntaria_pct}%)` : ""}
                </label>
                <input
                  type="number"
                  value={f.retencionValor}
                  onChange={(e) => actualizarFila(idx, { retencionValor: e.target.value })}
                  placeholder="0"
                  className="w-32 rounded-md border border-gray-300 px-2 py-1.5 text-sm"
                />
              </div>
              <div>
                <label className="block text-xs text-gray-400 mb-1">
                  Retención depuración de renta
                </label>
                <input
                  type="number"
                  value={f.retencionDepuracionValor}
                  onChange={(e) => actualizarFila(idx, { retencionDepuracionValor: e.target.value })}
                  placeholder="0"
                  title="Solo se conoce después de recibir la cuenta de cobro y el formato de depuración diligenciado — puedes agregarla más tarde, aunque ya hayas guardado la liquidación."
                  className="w-32 rounded-md border border-gray-300 px-2 py-1.5 text-sm"
                />
              </div>
              <div className="ml-auto text-right">
                <p className="text-xs text-gray-400">Valor neto a transferir (después de retenciones)</p>
                <p className="font-semibold text-lg">{fmtCOP(totalPago)}</p>
              </div>
            </div>

            {editadosDespuesDeGuardar.length > 0 && (
              <p className="text-xs text-amber-700 bg-amber-50 border border-amber-200 rounded-md px-3 py-1.5 mb-3">
                ⚠ {editadosDespuesDeGuardar.length} laboratorio{editadosDespuesDeGuardar.length > 1 ? "s" : ""} se{" "}
                {editadosDespuesDeGuardar.length > 1 ? "editaron" : "editó"} después de que se guardó esta liquidación
                — la liquidación guardada puede no incluirlo{editadosDespuesDeGuardar.length > 1 ? "s" : ""} todavía.
                Ver detalle abajo.
              </p>
            )}

            {!sedeId && f.porSede.length >= 1 && f.totalVentas > 0 && (
              <div className="rounded-lg border border-dashed border-gray-300 p-3 mb-3">
                <p className="text-xs font-medium text-gray-400 mb-1.5">
                  Reparto del total a pagar por sede (solo para asignar el gasto — no sale en la liquidación de la doctora)
                </p>
                <div className="space-y-1">
                  {f.porSede.map((s) => {
                    const pctSede = s.ventas / f.totalVentas;
                    return (
                      <div key={s.sedeId} className="flex items-center justify-between text-sm">
                        <span className="text-gray-500">
                          {s.sedeNombre} <span className="text-gray-400">({(pctSede * 100).toFixed(1)}%)</span>
                        </span>
                        <span className="font-medium">{fmtCOP(totalCuentaCobro * pctSede)}</span>
                      </div>
                    );
                  })}
                </div>
              </div>
            )}

            <div className="flex items-center gap-3 mb-3 flex-wrap">
              <button
                onClick={() => generarLiquidacionCompletaPDF(periodo, pctFila, f)}
                className="flex items-center gap-1 text-xs font-medium text-white bg-[var(--acento)] px-3 py-1.5 rounded-md"
              >
                <Download size={13} /> Generar liquidación completa (PDF)
              </button>
              <button
                onClick={() => actualizarFila(idx, { detalleAbierto: !f.detalleAbierto })}
                className="text-xs font-medium text-[var(--acento)]"
              >
                {f.detalleAbierto ? "Ocultar detalle" : "Ver detalle (resumen por día, laboratorios e insumos)"}
              </button>
              <button onClick={() => alternarHistorial(idx)} className="text-xs font-medium text-gray-500">
                {f.historialAbierto ? "Ocultar historial" : "Ver historial de liquidaciones guardadas"}
              </button>
              <button
                onClick={() => actualizarFormAtrasado(f.doctora.id, { abierto: !formAtrasadoDe(f.doctora.id).abierto })}
                className="text-xs font-medium text-amber-700"
              >
                {formAtrasadoDe(f.doctora.id).abierto ? "Cancelar" : "+ Agregar aparato de período anterior"}
              </button>
              <button
                onClick={() => actualizarFormConcepto(f.doctora.id, { abierto: !formConceptoDe(f.doctora.id).abierto })}
                className="text-xs font-medium text-amber-700"
              >
                {formConceptoDe(f.doctora.id).abierto ? "Cancelar" : "+ Agregar concepto administrativo"}
              </button>
            </div>

            {formConceptoDe(f.doctora.id).abierto && (
              <div className="rounded-lg border border-amber-200 bg-amber-50 p-3 mb-3 space-y-2">
                <p className="text-xs font-semibold text-amber-800">
                  Ajuste a mano que se suma al subtotal de esta liquidación (ej. corregir un valor que le faltó a esta
                  doctora por un error en un período ya cerrado) — escribe un número negativo si en vez de sumar
                  necesitas restar.
                </p>
                <div className="flex gap-2 flex-wrap">
                  <input
                    value={formConceptoDe(f.doctora.id).concepto}
                    onChange={(e) => actualizarFormConcepto(f.doctora.id, { concepto: e.target.value })}
                    placeholder="Concepto — ej. Ajuste días reasignados de Carolina Gómez"
                    className="flex-1 min-w-[220px] rounded-lg border border-gray-300 px-3 py-2 text-sm bg-white"
                  />
                  <input
                    type="number"
                    value={formConceptoDe(f.doctora.id).valor}
                    onChange={(e) => actualizarFormConcepto(f.doctora.id, { valor: e.target.value })}
                    placeholder="Valor"
                    className="w-36 rounded-lg border border-gray-300 px-3 py-2 text-sm bg-white"
                  />
                  <button
                    onClick={() => agregarConceptoAdministrativo(f.doctora.id)}
                    disabled={formConceptoDe(f.doctora.id).guardando}
                    className="rounded-lg bg-amber-700 text-white px-4 py-1.5 text-sm font-medium disabled:opacity-40"
                  >
                    {formConceptoDe(f.doctora.id).guardando ? "Agregando…" : "Agregar"}
                  </button>
                </div>
              </div>
            )}

            {formAtrasadoDe(f.doctora.id).abierto && (
              <div className="rounded-lg border border-amber-200 bg-amber-50 p-3 mb-3 space-y-2">
                <p className="text-xs font-semibold text-amber-800">
                  Agregar aparato instalado en un período anterior, o un ajuste administrativo (ej. una factura que
                  quedó pagada doble en un mes anterior — corrígela acá con un valor negativo y su propio
                  consecutivo). Queda incluido en esta liquidación y en el pago al laboratorio de este mismo período.
                </p>
                <div className="grid grid-cols-2 gap-2">
                  <div>
                    <label className="block text-xs text-gray-500 mb-1">Paciente</label>
                    {formAtrasadoDe(f.doctora.id).paciente ? (
                      <div className="flex items-center justify-between rounded-lg border border-gray-300 px-3 py-2 text-sm bg-white">
                        <span>{formAtrasadoDe(f.doctora.id).paciente!.nombre}</span>
                        <button
                          type="button"
                          onClick={() => actualizarFormAtrasado(f.doctora.id, { paciente: null })}
                          className="text-xs text-gray-400"
                        >
                          Cambiar
                        </button>
                      </div>
                    ) : (
                      <PacienteAutocomplete onSelect={(p) => actualizarFormAtrasado(f.doctora.id, { paciente: p })} />
                    )}
                  </div>
                  <div>
                    <label className="block text-xs text-gray-500 mb-1">Laboratorio</label>
                    <select
                      value={formAtrasadoDe(f.doctora.id).laboratorioId}
                      onChange={(e) => actualizarFormAtrasado(f.doctora.id, { laboratorioId: e.target.value })}
                      className="w-full rounded-lg border border-gray-300 px-3 py-2 text-sm bg-white"
                    >
                      <option value="">Seleccionar…</option>
                      {laboratorios.map((l) => (
                        <option key={l.id} value={l.id}>
                          {l.nombre}
                        </option>
                      ))}
                    </select>
                  </div>
                  <div>
                    <label className="block text-xs text-gray-500 mb-1">Sede</label>
                    <select
                      value={formAtrasadoDe(f.doctora.id).sedeId}
                      onChange={(e) => actualizarFormAtrasado(f.doctora.id, { sedeId: e.target.value })}
                      className="w-full rounded-lg border border-gray-300 px-3 py-2 text-sm bg-white"
                    >
                      <option value="">Seleccionar…</option>
                      {sedes.map((s) => (
                        <option key={s.id} value={s.id}>
                          {s.nombre}
                        </option>
                      ))}
                    </select>
                  </div>
                  <div>
                    <label className="block text-xs text-gray-500 mb-1">Fecha de instalación</label>
                    <input
                      type="date"
                      value={formAtrasadoDe(f.doctora.id).fechaInstalado}
                      onChange={(e) => actualizarFormAtrasado(f.doctora.id, { fechaInstalado: e.target.value })}
                      className="w-full rounded-lg border border-gray-300 px-3 py-2 text-sm bg-white"
                    />
                  </div>
                  <div>
                    <label className="block text-xs text-gray-500 mb-1">Fecha de la factura</label>
                    <input
                      type="date"
                      value={formAtrasadoDe(f.doctora.id).fechaFactura}
                      onChange={(e) => actualizarFormAtrasado(f.doctora.id, { fechaFactura: e.target.value })}
                      className="w-full rounded-lg border border-gray-300 px-3 py-2 text-sm bg-white"
                    />
                  </div>
                  <div>
                    <label className="block text-xs text-gray-500 mb-1">Número de factura (consecutivo administrativo)</label>
                    <input
                      value={formAtrasadoDe(f.doctora.id).facturaNumero}
                      onChange={(e) => actualizarFormAtrasado(f.doctora.id, { facturaNumero: e.target.value })}
                      title="No puede repetirse con el mismo laboratorio — si ya existe un registro con este número para este laboratorio, el sistema lo rechaza."
                      className="w-full rounded-lg border border-gray-300 px-3 py-2 text-sm bg-white"
                    />
                  </div>
                  <div>
                    <label className="block text-xs text-gray-500 mb-1">
                      Valor de la factura (negativo para corregir una ya pagada de más)
                    </label>
                    <input
                      type="number"
                      value={formAtrasadoDe(f.doctora.id).valor}
                      onChange={(e) => actualizarFormAtrasado(f.doctora.id, { valor: e.target.value })}
                      title="Usa un valor negativo para ajustar, ej. una factura que quedó pagada doble en un período anterior — descuéntasela acá a la doctora con su propio consecutivo, distinto al de la factura original."
                      className="w-full rounded-lg border border-gray-300 px-3 py-2 text-sm bg-white"
                    />
                  </div>
                </div>
                <button
                  onClick={() => agregarAparatoAtrasado(f.doctora.id)}
                  disabled={formAtrasadoDe(f.doctora.id).guardando}
                  className="rounded-lg bg-amber-700 text-white px-4 py-1.5 text-sm font-medium disabled:opacity-40"
                >
                  {formAtrasadoDe(f.doctora.id).guardando ? "Agregando…" : "Agregar"}
                </button>
              </div>
            )}

            {f.historialAbierto && (
              <div className="rounded-lg border border-gray-200 overflow-x-auto mb-3">
                <table className="w-full text-xs">
                  <thead>
                    <tr className="bg-gray-50 text-left text-gray-500">
                      <th className="px-2 py-1.5">Período</th>
                      <th className="px-2 py-1.5 text-right">Ventas</th>
                      <th className="px-2 py-1.5 text-right">Ret. voluntaria</th>
                      <th className="px-2 py-1.5 text-right">Ret. depuración</th>
                      <th className="px-2 py-1.5 text-right">Total pagado</th>
                      <th className="px-2 py-1.5">Estado</th>
                    </tr>
                  </thead>
                  <tbody>
                    {f.historial.map((h, i) => (
                      <tr key={i} className="border-t border-gray-100">
                        <td className="px-2 py-1.5">{h.periodoInicio} a {h.periodoFin}</td>
                        <td className="px-2 py-1.5 text-right">{fmtCOP(h.totalVentas)}</td>
                        <td className="px-2 py-1.5 text-right">{fmtCOP(h.retencionValor ?? 0)}</td>
                        <td className="px-2 py-1.5 text-right">{fmtCOP(h.retencionDepuracionValor)}</td>
                        <td className="px-2 py-1.5 text-right font-medium">{fmtCOP(h.totalPago)}</td>
                        <td className="px-2 py-1.5">{h.estado}</td>
                      </tr>
                    ))}
                    {f.historial.length === 0 && (
                      <tr>
                        <td colSpan={6} className="px-2 py-3 text-center text-gray-400">
                          Sin liquidaciones guardadas todavía para esta doctora.
                        </td>
                      </tr>
                    )}
                  </tbody>
                </table>
              </div>
            )}

            {f.detalleAbierto && (
              <div className="space-y-3 mb-3">
                {f.detalleConceptos.length > 0 && (
                  <div>
                    <p className="text-xs font-semibold text-gray-500 mb-1">
                      Conceptos administrativos agregados a mano ({f.detalleConceptos.length})
                    </p>
                    <div className="rounded-lg border border-gray-200 divide-y divide-gray-100">
                      {f.detalleConceptos.map((c) => (
                        <div key={c.id} className="flex items-center justify-between px-2 py-1.5 text-xs">
                          <span>{c.concepto}</span>
                          <div className="flex items-center gap-2 shrink-0">
                            <span className={`font-medium ${c.valor >= 0 ? "text-emerald-700" : "text-red-600"}`}>
                              {c.valor >= 0 ? "+" : ""}
                              {fmtCOP(c.valor)}
                            </span>
                            <button onClick={() => eliminarConcepto(c.id)} className="text-gray-300 hover:text-red-500">
                              <X size={13} />
                            </button>
                          </div>
                        </div>
                      ))}
                    </div>
                  </div>
                )}
                {(() => {
                  const resumen = resumenDiario(f);
                  return (
                    <div>
                      <p className="text-xs font-semibold text-gray-500 mb-1">
                        Resumen por día ({resumen.length} día{resumen.length === 1 ? "" : "s"})
                      </p>
                      <div className="rounded-lg border border-gray-200 overflow-x-auto">
                        <table className="w-full text-xs">
                          <thead>
                            <tr className="bg-gray-50 text-left text-gray-500">
                              <th className="px-2 py-1.5">Fecha</th>
                              <th className="px-2 py-1.5">Sede</th>
                              <th className="px-2 py-1.5 text-right">Pacientes</th>
                              <th className="px-2 py-1.5 text-right">Facturado</th>
                              <th className="px-2 py-1.5 text-right">Labs instalados</th>
                              <th className="px-2 py-1.5 text-right">Valor labs</th>
                            </tr>
                          </thead>
                          <tbody>
                            {resumen.map((r) => (
                              <tr key={`${r.fecha}|${r.sedeNombre}`} className="border-t border-gray-100">
                                <td className="px-2 py-1.5">{r.fecha}</td>
                                <td className="px-2 py-1.5">{r.sedeNombre}</td>
                                <td className="px-2 py-1.5 text-right">{r.pacientes}</td>
                                <td className="px-2 py-1.5 text-right">{fmtCOP(r.ventas)}</td>
                                <td className="px-2 py-1.5 text-right">{r.labsCantidad}</td>
                                <td className="px-2 py-1.5 text-right">{fmtCOP(r.labsValor)}</td>
                              </tr>
                            ))}
                            {resumen.length === 0 && (
                              <tr>
                                <td colSpan={6} className="px-2 py-2 text-center text-gray-400">
                                  Sin días atendidos en este período.
                                </td>
                              </tr>
                            )}
                          </tbody>
                          {resumen.length > 0 && (
                            <tfoot>
                              <tr className="border-t border-gray-200 bg-gray-50 font-semibold">
                                <td className="px-2 py-1.5" colSpan={2}>Total</td>
                                <td className="px-2 py-1.5 text-right">{resumen.reduce((a, r) => a + r.pacientes, 0)}</td>
                                <td className="px-2 py-1.5 text-right">{fmtCOP(resumen.reduce((a, r) => a + r.ventas, 0))}</td>
                                <td className="px-2 py-1.5 text-right">{resumen.reduce((a, r) => a + r.labsCantidad, 0)}</td>
                                <td className="px-2 py-1.5 text-right">{fmtCOP(resumen.reduce((a, r) => a + r.labsValor, 0))}</td>
                              </tr>
                            </tfoot>
                          )}
                        </table>
                      </div>
                    </div>
                  );
                })()}
                <div>
                  <p className="text-xs font-semibold text-gray-500 mb-1">
                    Aparatos instalados / enviados a laboratorio ({f.detalleLabs.length})
                  </p>
                  <div className="rounded-lg border border-gray-200 overflow-x-auto">
                    <table className="w-full text-xs">
                      <thead>
                        <tr className="bg-gray-50 text-left text-gray-500">
                          <th className="px-2 py-1.5">Fecha</th>
                          <th className="px-2 py-1.5">Sede</th>
                          <th className="px-2 py-1.5">Paciente</th>
                          <th className="px-2 py-1.5">Laboratorio</th>
                          <th className="px-2 py-1.5">Factura</th>
                          <th className="px-2 py-1.5 text-right">Valor</th>
                        </tr>
                      </thead>
                      <tbody>
                        {f.detalleLabs.map((d, i) => (
                          <tr
                            key={i}
                            className={
                              d.actualizadoDespuesDeGuardar
                                ? "border-t border-amber-200 bg-amber-50"
                                : "border-t border-gray-100"
                            }
                          >
                            <td className="px-2 py-1.5">{d.fecha}</td>
                            <td className="px-2 py-1.5">{d.sedeNombre}</td>
                            <td className="px-2 py-1.5">{d.paciente}</td>
                            <td className="px-2 py-1.5">
                              {d.laboratorio}
                              {notaDetalleLab(d) && <span className="text-gray-400"> ({notaDetalleLab(d)})</span>}
                              {d.actualizadoDespuesDeGuardar && (
                                <span
                                  className="ml-1 text-amber-700 font-medium"
                                  title="Se editó después de guardar la liquidación de este período — la liquidación guardada puede no incluirlo todavía."
                                >
                                  ⚠ nuevo desde que se guardó
                                </span>
                              )}
                            </td>
                            <td className="px-2 py-1.5">{d.facturaNumero ?? "—"}</td>
                            <td className="px-2 py-1.5 text-right">{fmtCOP(d.valor)}</td>
                          </tr>
                        ))}
                        {f.detalleLabs.length === 0 && (
                          <tr>
                            <td colSpan={6} className="px-2 py-2 text-center text-gray-400">
                              Sin laboratorios en este período.
                            </td>
                          </tr>
                        )}
                      </tbody>
                    </table>
                  </div>
                </div>
                <div>
                  <p className="text-xs font-semibold text-gray-500 mb-1">
                    Otros aparatología entregados ({f.detalleInsumos.length})
                  </p>
                  <div className="rounded-lg border border-gray-200 overflow-x-auto">
                    <table className="w-full text-xs">
                      <thead>
                        <tr className="bg-gray-50 text-left text-gray-500">
                          <th className="px-2 py-1.5">Fecha</th>
                          <th className="px-2 py-1.5">Sede</th>
                          <th className="px-2 py-1.5">Paciente</th>
                          <th className="px-2 py-1.5">Insumo</th>
                          <th className="px-2 py-1.5 text-right">Valor</th>
                        </tr>
                      </thead>
                      <tbody>
                        {f.detalleInsumos.map((d, i) => (
                          <tr key={i} className="border-t border-gray-100">
                            <td className="px-2 py-1.5">{d.fecha}</td>
                            <td className="px-2 py-1.5">{d.sedeNombre}</td>
                            <td className="px-2 py-1.5">{d.paciente}</td>
                            <td className="px-2 py-1.5">{d.tipo}</td>
                            <td className="px-2 py-1.5 text-right">{fmtCOP(d.valor)}</td>
                          </tr>
                        ))}
                        {f.detalleInsumos.length === 0 && (
                          <tr>
                            <td colSpan={5} className="px-2 py-2 text-center text-gray-400">
                              Sin otros aparatología en este período.
                            </td>
                          </tr>
                        )}
                      </tbody>
                    </table>
                  </div>
                </div>
              </div>
            )}

            <button
              onClick={() => guardarFila(idx)}
              disabled={f.guardando}
              className="flex items-center gap-2 rounded-lg bg-[var(--acento)] text-white px-4 py-2 text-sm font-medium disabled:opacity-40"
            >
              {f.guardado ? <Check size={16} /> : null}
              {f.guardando ? "Guardando…" : f.guardado ? "Guardado" : "Guardar liquidación"}
            </button>
            <p className="text-base font-bold text-tinta mt-2">
              IBC seg. social: {fmtCOP(ibc)}{" "}
              <span className="text-xs font-normal text-gray-400">(informativo, 40% del valor neto a transferir)</span>
            </p>
          </div>
        );
      })}
      {filas.length === 0 && <p className="text-sm text-gray-400">Sin ventas de procedimientos en este período.</p>}
    </div>
  );
}

// ============================================================
// Laboratorios
// ============================================================

// Cuantía mínima no sometida a retención en la fuente (compras/servicios,
// 4%) — la DIAN la ajustó varias veces durante 2026. Actualizar aquí cuando
// vuelva a cambiar.
function umbralRetencionLab(fecha: string): number {
  if (fecha <= "2026-05-07") return 105000;
  if (fecha <= "2026-06-30") return 209000;
  return 105000;
}
const PCT_RETENCION_LAB = 0.04;

/** Órdenes duplicadas que se dejaron en $0 con "DUPLICADO" en la factura
 *  para anularlas — no se le muestran al laboratorio en la liquidación. */
function esDuplicadoEnCero(f: { valor_factura: number; factura_numero: string | null }): boolean {
  return f.valor_factura === 0 && /duplicad/i.test(f.factura_numero ?? "");
}

interface FilaLab {
  id: string;
  fecha: string | null;
  fechaFactura: string | null;
  fechaInstalado: string | null;
  paciente: string;
  doctoraId: string;
  doctora: string;
  doctoraInstala: string | null;
  laboratorioId: string;
  laboratorio: string;
  tipo_servicio: string;
  factura_numero: string | null;
  valor_factura: number;
}

function LiquidacionLaboratorios({ mes, sedeId }: { mes: string; sedeId: string }) {
  const periodo = useMemo(() => periodoCiclo2625(mes), [mes]);
  const [doctoras, setDoctoras] = useState<Doctora[]>([]);
  const [doctoraId, setDoctoraId] = useState("");
  const [laboratorios, setLaboratorios] = useState<Laboratorio[]>([]);
  const [laboratorioId, setLaboratorioId] = useState("");
  const [filas, setFilas] = useState<FilaLab[]>([]);
  const [cargando, setCargando] = useState(true);
  const [conceptosPorLab, setConceptosPorLab] = useState<Record<string, DetalleConcepto[]>>({});
  const [formsConceptoLab, setFormsConceptoLab] = useState<Record<string, FormConcepto>>({});
  const [recargarConceptos, setRecargarConceptos] = useState(0);

  useEffect(() => {
    supabase.from("doctoras").select("*").order("nombre").then(({ data }) => setDoctoras((data as Doctora[]) ?? []));
    supabase.from("laboratorios").select("*").order("nombre").then(({ data }) => setLaboratorios((data as Laboratorio[]) ?? []));
  }, []);

  useEffect(() => {
    (async () => {
      const { data } = await supabase
        .from("liquidaciones_laboratorio_conceptos")
        .select("id, laboratorio_id, concepto, valor")
        .eq("periodo_inicio", periodo.inicio)
        .eq("periodo_fin", periodo.fin);
      const porLab: Record<string, DetalleConcepto[]> = {};
      for (const c of (data as { id: string; laboratorio_id: string; concepto: string; valor: number }[]) ?? []) {
        // Con un laboratorio filtrado, solo sus ajustes — los de los demás
        // laboratorios no deben salir en su liquidación.
        if (laboratorioId && c.laboratorio_id !== laboratorioId) continue;
        (porLab[c.laboratorio_id] ??= []).push({ id: c.id, concepto: c.concepto, valor: Number(c.valor) });
      }
      setConceptosPorLab(porLab);
    })();
  }, [periodo.inicio, periodo.fin, recargarConceptos, laboratorioId]);

  const formConceptoLabVacio: FormConcepto = { abierto: false, concepto: "", valor: "", guardando: false };
  function formConceptoLabDe(laboratorioId: string): FormConcepto {
    return formsConceptoLab[laboratorioId] ?? formConceptoLabVacio;
  }
  function actualizarFormConceptoLab(laboratorioId: string, cambios: Partial<FormConcepto>) {
    setFormsConceptoLab((prev) => ({ ...prev, [laboratorioId]: { ...formConceptoLabDe(laboratorioId), ...cambios } }));
  }

  // Ajuste administrativo libre por laboratorio (ej. una factura ya pagada
  // en un mes anterior, un pago de más, o una retención mal aplicada) — se
  // suma (o resta, con valor negativo) al neto a pagar de ese laboratorio.
  async function agregarConceptoAdministrativoLab(laboratorioId: string) {
    const form = formConceptoLabDe(laboratorioId);
    if (!form.concepto.trim() || !Number(form.valor)) return;
    actualizarFormConceptoLab(laboratorioId, { guardando: true });
    const { error } = await supabase.from("liquidaciones_laboratorio_conceptos").insert({
      laboratorio_id: laboratorioId,
      periodo_inicio: periodo.inicio,
      periodo_fin: periodo.fin,
      concepto: form.concepto.trim(),
      valor: Number(form.valor),
    });
    if (error) {
      window.alert(`No se pudo agregar: ${error.message}`);
      actualizarFormConceptoLab(laboratorioId, { guardando: false });
      return;
    }
    setFormsConceptoLab((prev) => {
      const next = { ...prev };
      delete next[laboratorioId];
      return next;
    });
    setRecargarConceptos((n) => n + 1);
  }

  async function eliminarConceptoLab(id: string) {
    if (!window.confirm("¿Quitar este concepto administrativo del pago a laboratorio?")) return;
    await supabase.from("liquidaciones_laboratorio_conceptos").delete().eq("id", id);
    setRecargarConceptos((n) => n + 1);
  }

  useEffect(() => {
    (async () => {
      setCargando(true);
      type LabRowLab = {
        id: string; mes_liquidacion: string | null; fecha_emision_factura: string | null; fecha_recibido: string | null; fecha_instalado: string | null;
        valor_factura: number; factura_numero: string | null; tipo_servicio: string; doctora_id: string; laboratorio_id: string;
        pacientes: { nombre: string } | null; doctoras: { nombre: string } | null; doctora_instala: { nombre: string } | null; laboratorios: { nombre: string } | null;
      };
      const data = await fetchTodasLasFilas<LabRowLab>((desde, hasta) => {
        let q = supabase
          .from("lab_ordenes")
          .select(
            "id, sede_id, mes_liquidacion, fecha_emision_factura, fecha_recibido, fecha_instalado, valor_factura, factura_numero, tipo_servicio, doctora_id, laboratorio_id, pacientes(nombre), doctoras!lab_ordenes_doctora_id_fkey(nombre), doctora_instala:doctoras!lab_ordenes_doctora_instala_id_fkey(nombre), laboratorios(nombre)",
          )
          .not("valor_factura", "is", null)
          // Sin esto no había orden garantizado — la lista salía revuelta en
          // vez de coincidir con la fecha de instalación.
          .order("fecha_instalado", { ascending: false })
          .range(desde, hasta);
        if (sedeId) q = q.eq("sede_id", sedeId);
        if (doctoraId) q = q.or(`doctora_id.eq.${doctoraId},doctora_instala_id.eq.${doctoraId}`);
        if (laboratorioId) q = q.eq("laboratorio_id", laboratorioId);
        return q as unknown as PromiseLike<{ data: LabRowLab[] | null }>;
      });
      const filtradas = data.filter((r) => {
        const f = r.mes_liquidacion ?? r.fecha_instalado;
        return f && f >= periodo.inicio && f <= periodo.fin;
      });
      setFilas(
        filtradas.map((r) => ({
          id: r.id,
          fecha: r.mes_liquidacion ?? r.fecha_instalado,
          fechaFactura: r.fecha_emision_factura,
          fechaInstalado: r.fecha_instalado,
          paciente: r.pacientes?.nombre ?? "—",
          doctoraId: r.doctora_id,
          doctora: r.doctoras?.nombre ?? "—",
          doctoraInstala: r.doctora_instala?.nombre ?? null,
          laboratorioId: r.laboratorio_id,
          laboratorio: r.laboratorios?.nombre ?? "—",
          tipo_servicio: r.tipo_servicio,
          factura_numero: r.factura_numero,
          valor_factura: Number(r.valor_factura),
        })),
      );

      setCargando(false);
    })();
  }, [periodo.inicio, periodo.fin, sedeId, doctoraId, laboratorioId]);

  function retencionDe(f: FilaLab): number {
    // La cuantía mínima es una regla DIAN vigente en la fecha de EMISIÓN de
    // la factura, no en la fecha en que se procesó/instaló — usar f.fecha
    // (mes_liquidacion) acá hacía que facturas de mayo-junio, procesadas
    // después, tomaran por error el umbral más bajo vigente hoy.
    const fechaUmbral = f.fechaFactura ?? f.fecha;
    if (!fechaUmbral) return 0;
    return f.valor_factura >= umbralRetencionLab(fechaUmbral) ? f.valor_factura * PCT_RETENCION_LAB : 0;
  }

  // Orden fijo de la liquidación: por laboratorio (proveedor) y, dentro de
  // cada uno, por consecutivo de factura de menor a mayor — automático, no
  // depende del orden en que llegaron de la base de datos.
  function numeroConsecutivo(f: string | null): number {
    if (!f) return Number.POSITIVE_INFINITY;
    const m = f.match(/\d+/);
    return m ? Number(m[0]) : Number.POSITIVE_INFINITY;
  }

  const filasOrdenadas = useMemo(() => {
    return [...filas].sort((a, b) => {
      const labCmp = a.laboratorio.localeCompare(b.laboratorio, "es");
      if (labCmp !== 0) return labCmp;
      return numeroConsecutivo(a.factura_numero) - numeroConsecutivo(b.factura_numero);
    });
  }, [filas]);

  const totalesPorLab = useMemo(() => {
    const t: Record<string, { nombre: string; facturado: number; retencion: number }> = {};
    for (const f of filasOrdenadas) {
      t[f.laboratorioId] = t[f.laboratorioId] ?? { nombre: f.laboratorio, facturado: 0, retencion: 0 };
      t[f.laboratorioId].facturado += f.valor_factura;
      t[f.laboratorioId].retencion += retencionDe(f);
    }
    // Un laboratorio con solo ajustes administrativos (sin facturas en el
    // período) también debe aparecer, para poder verlos y quitarlos.
    for (const labId of Object.keys(conceptosPorLab)) {
      if (!t[labId] && conceptosPorLab[labId].length > 0) {
        t[labId] = { nombre: laboratorios.find((l) => l.id === labId)?.nombre ?? "—", facturado: 0, retencion: 0 };
      }
    }
    return t;
  }, [filasOrdenadas, conceptosPorLab, laboratorios]);

  function totalConceptosDe(laboratorioId: string): number {
    return (conceptosPorLab[laboratorioId] ?? []).reduce((a, c) => a + c.valor, 0);
  }

  const total = filas.reduce((a, f) => a + f.valor_factura, 0);
  const totalRetencion = filas.reduce((a, f) => a + retencionDe(f), 0);
  const totalNeto = total - totalRetencion;
  const totalConceptos = Object.values(conceptosPorLab).reduce((a, cs) => a + cs.reduce((b, c) => b + c.valor, 0), 0);
  const totalAPagar = totalNeto + totalConceptos;

  function generarPDF() {
    const nombreLab = laboratorioId ? laboratorios.find((l) => l.id === laboratorioId)?.nombre : null;
    // Una liquidación por laboratorio (cada una en su página, con SUS
    // facturas, SUS ajustes administrativos y SU total) — así se le puede
    // enviar a cada laboratorio solo lo suyo, aunque no se haya filtrado.
    const labIds = laboratorioId ? [laboratorioId] : Object.keys(totalesPorLab);
    const seccionLab = (labId: string): string => {
      const t = totalesPorLab[labId] ?? { nombre: laboratorios.find((l) => l.id === labId)?.nombre ?? "—", facturado: 0, retencion: 0 };
      const filasLab = filasOrdenadas.filter((f) => f.laboratorioId === labId && !esDuplicadoEnCero(f));
      const filasHtml = filasLab
        .map((f) => {
          const ret = retencionDe(f);
          return `<tr><td>${esc(f.fechaFactura ?? "—")}</td><td>${esc(f.fechaInstalado ?? "—")}</td><td>${esc(f.paciente)}</td><td>${esc(f.doctora)}${
            f.doctoraInstala ? ` <span class="nota">+ ${esc(f.doctoraInstala)} (50/50)</span>` : ""
          }</td><td>${esc(f.factura_numero ?? "—")}</td><td class="num">${esc(
            fmtCOP(f.valor_factura),
          )}</td><td class="num">${esc(fmtCOP(ret))}</td><td class="num">${esc(fmtCOP(f.valor_factura - ret))}</td></tr>`;
        })
        .join("");
      const conceptos = conceptosPorLab[labId] ?? [];
      const totalAjustes = conceptos.reduce((a, c) => a + c.valor, 0);
      const neto = t.facturado - t.retencion;
      const conceptosHtml = conceptos
        .map((c) => `<tr><td>${esc(c.concepto)}</td><td class="num">${esc(fmtCOP(c.valor))}</td></tr>`)
        .join("");
      return `
  <h1>Liquidación de laboratorios — ${esc(t.nombre)}</h1>
  <p class="periodo">Período ${periodo.inicio} a ${periodo.fin} — retención del ${PCT_RETENCION_LAB * 100}% aplicada a facturas
  que superan la cuantía mínima vigente en su fecha.</p>

  <h2>Facturas</h2>
  <table>
    <thead><tr><th>Fecha factura</th><th>Fecha instalación</th><th>Paciente</th><th>Doctora</th><th>Factura</th><th class="num">Valor</th><th class="num">Retención</th><th class="num">Neto</th></tr></thead>
    <tbody>${filasHtml || `<tr><td colspan="8">Sin facturas en este período.</td></tr>`}</tbody>
    <tfoot><tr><td colspan="5">Total</td><td class="num">${esc(fmtCOP(t.facturado))}</td><td class="num">${esc(
      fmtCOP(t.retencion),
    )}</td><td class="num">${esc(fmtCOP(neto))}</td></tr></tfoot>
  </table>

  ${conceptosHtml ? `<h2>Ajustes administrativos</h2>
  <table>
    <thead><tr><th>Concepto</th><th class="num">Valor</th></tr></thead>
    <tbody>${conceptosHtml}</tbody>
    <tfoot><tr><td>Total ajustes</td><td class="num">${esc(fmtCOP(totalAjustes))}</td></tr></tfoot>
  </table>` : ""}

  <h2>Total a pagar</h2>
  <table>
    <thead><tr><th class="num">Facturado</th><th class="num">Retención</th><th class="num">Neto</th><th class="num">Ajustes</th><th class="num">Total a pagar</th></tr></thead>
    <tbody><tr class="total"><td class="num">${esc(fmtCOP(t.facturado))}</td><td class="num">${esc(fmtCOP(t.retencion))}</td><td class="num">${esc(
      fmtCOP(neto),
    )}</td><td class="num">${esc(fmtCOP(totalAjustes))}</td><td class="num">${esc(fmtCOP(neto + totalAjustes))}</td></tr></tbody>
  </table>`;
    };
    const paginas = labIds.map(seccionLab);
    const html = `<!doctype html>
<html><head><meta charset="utf-8" />
<title>Liquidación laboratorios${nombreLab ? ` - ${esc(nombreLab)}` : ""} - ${mes}</title>
<style>
  body { font-family: Arial, Helvetica, sans-serif; color: #2E253A; padding: 24px; }
  h1 { font-size: 18px; margin: 0 0 2px; }
  h2 { font-size: 14px; margin: 22px 0 6px; }
  p.periodo { color: #666; font-size: 12px; margin: 0 0 20px; }
  table { width: 100%; border-collapse: collapse; font-size: 12px; }
  th, td { border: 1px solid #ddd; padding: 6px 8px; text-align: left; }
  th { background: #f5f5f5; }
  .num { text-align: right; }
  .nota { color: #888; }
  tfoot td, tr.total td { font-weight: 700; background: #fafafa; }
  .btn-imprimir {
    position: fixed; top: 14px; right: 14px; background: #2E253A; color: #fff; border: none;
    border-radius: 8px; padding: 8px 14px; font-size: 13px; font-family: inherit; cursor: pointer;
  }
  .pagina:not(:last-child) { page-break-after: always; }
  @media print { body { padding: 0; } .btn-imprimir { display: none; } }
</style>
</head>
<body>
  <button class="btn-imprimir" onclick="window.print()">Imprimir / Guardar como PDF</button>
  ${paginas.map((p) => `<div class="pagina">${p}</div>`).join("\n") || `<p>Sin facturas ni ajustes en este período.</p>`}
</body></html>`;
    const ventana = window.open("", "_blank");
    if (!ventana) {
      window.alert("El navegador bloqueó la ventana de impresión — permite ventanas emergentes para este sitio e inténtalo de nuevo.");
      return;
    }
    ventana.document.write(html);
    ventana.document.close();
    ventana.focus();
  }

  if (cargando) return <p className="text-sm text-gray-400">Cargando…</p>;

  return (
    <div className="space-y-3">
      <div className="flex items-center justify-between flex-wrap gap-2">
        <p className="text-xs text-gray-400">
          Período {periodo.inicio} a {periodo.fin}. Retención del {PCT_RETENCION_LAB * 100}% sobre facturas que superan la
          cuantía mínima vigente en su fecha.
        </p>
        <div className="flex items-center gap-2">
          <select value={doctoraId} onChange={(e) => setDoctoraId(e.target.value)} className="rounded-lg border border-gray-300 px-3 py-1.5 text-sm">
            <option value="">Todas las doctoras</option>
            {doctoras.map((d) => (
              <option key={d.id} value={d.id}>
                {d.nombre}
              </option>
            ))}
          </select>
          <select value={laboratorioId} onChange={(e) => setLaboratorioId(e.target.value)} className="rounded-lg border border-gray-300 px-3 py-1.5 text-sm">
            <option value="">Todos los laboratorios</option>
            {laboratorios.map((l) => (
              <option key={l.id} value={l.id}>
                {l.nombre}
              </option>
            ))}
          </select>
        </div>
      </div>
      <div className="flex items-center justify-between">
        <h3 className="text-sm font-semibold text-gray-500">Facturas de laboratorio</h3>
        <button onClick={generarPDF} className="flex items-center gap-2 text-sm font-medium text-[var(--acento)]">
          <Download size={16} /> Generar PDF
        </button>
      </div>
      <div className="bg-white rounded-xl border border-gray-200 overflow-x-auto">
        <table className="w-full text-sm">
          <thead>
            <tr className="bg-gray-50 text-left text-gray-500">
              <th className="px-3 py-2">Fecha factura</th>
              <th className="px-3 py-2">Fecha instalación</th>
              <th className="px-3 py-2">Paciente</th>
              <th className="px-3 py-2">Doctora</th>
              <th className="px-3 py-2">Laboratorio</th>
              <th className="px-3 py-2">Factura</th>
              <th className="px-3 py-2 text-right">Valor</th>
              <th className="px-3 py-2 text-right">Retención</th>
              <th className="px-3 py-2 text-right">Neto</th>
            </tr>
          </thead>
          <tbody>
            {filasOrdenadas.map((f) => {
              const ret = retencionDe(f);
              return (
                <tr key={f.id} className="border-t border-gray-100">
                  <td className="px-3 py-2">{f.fechaFactura ?? "—"}</td>
                  <td className="px-3 py-2">{f.fechaInstalado ?? "—"}</td>
                  <td className="px-3 py-2">{f.paciente}</td>
                  <td className="px-3 py-2">
                    {f.doctora}
                    {f.doctoraInstala && <span className="text-gray-400"> + {f.doctoraInstala} (50/50)</span>}
                  </td>
                  <td className="px-3 py-2">{f.laboratorio}</td>
                  <td className="px-3 py-2">{f.factura_numero ?? "—"}</td>
                  <td className="px-3 py-2 text-right">{fmtCOP(f.valor_factura)}</td>
                  <td className="px-3 py-2 text-right">{fmtCOP(ret)}</td>
                  <td className="px-3 py-2 text-right font-medium">{fmtCOP(f.valor_factura - ret)}</td>
                </tr>
              );
            })}
            {filasOrdenadas.length === 0 && (
              <tr>
                <td colSpan={9} className="px-3 py-4 text-center text-gray-400">
                  Sin facturas de laboratorio en este período.
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
      {Object.keys(totalesPorLab).length > 0 && (
        <div className="bg-white rounded-xl border border-gray-200 p-4 space-y-3 text-sm">
          <div className="grid grid-cols-5 gap-2 text-xs font-semibold text-gray-400">
            <span>Laboratorio</span>
            <span className="text-right">Facturado</span>
            <span className="text-right">Retención</span>
            <span className="text-right">Neto</span>
            <span className="text-right">Total a pagar</span>
          </div>
          {Object.entries(totalesPorLab).map(([labId, t]) => {
            const neto = t.facturado - t.retencion;
            const conceptos = conceptosPorLab[labId] ?? [];
            const form = formConceptoLabDe(labId);
            return (
              <div key={labId} className="border-t border-gray-100 pt-2 first:border-t-0 first:pt-0">
                <div className="grid grid-cols-5 gap-2 items-center">
                  <span className="text-gray-500">{t.nombre}</span>
                  <span className="text-right">{fmtCOP(t.facturado)}</span>
                  <span className="text-right">{fmtCOP(t.retencion)}</span>
                  <span className="text-right">{fmtCOP(neto)}</span>
                  <span className="text-right font-medium">{fmtCOP(neto + totalConceptosDe(labId))}</span>
                </div>
                {conceptos.map((c) => (
                  <div key={c.id} className="flex items-center justify-between pl-3 mt-1 text-xs text-gray-500">
                    <span>{c.concepto}</span>
                    <div className="flex items-center gap-2">
                      <span className={c.valor >= 0 ? "text-emerald-700" : "text-red-600"}>
                        {c.valor >= 0 ? "+" : ""}
                        {fmtCOP(c.valor)}
                      </span>
                      <button onClick={() => eliminarConceptoLab(c.id)} className="text-gray-300 hover:text-red-500">
                        <X size={12} />
                      </button>
                    </div>
                  </div>
                ))}
                <button
                  onClick={() => actualizarFormConceptoLab(labId, { abierto: !form.abierto })}
                  className="text-xs font-medium text-amber-700 mt-1"
                >
                  {form.abierto ? "Cancelar" : "+ Agregar concepto administrativo"}
                </button>
                {form.abierto && (
                  <div className="rounded-lg border border-amber-200 bg-amber-50 p-3 mt-2 space-y-2">
                    <p className="text-xs font-semibold text-amber-800">
                      Ajuste a mano que se suma (o resta, con un valor negativo) al pago a este laboratorio — ej. una
                      factura que ya se pagó doble en un mes anterior, un pago de más, o una retención que no era.
                    </p>
                    <div className="flex gap-2 flex-wrap">
                      <input
                        value={form.concepto}
                        onChange={(e) => actualizarFormConceptoLab(labId, { concepto: e.target.value })}
                        placeholder="Concepto — ej. Factura 8057 pagada doble en septiembre"
                        className="flex-1 min-w-[220px] rounded-lg border border-gray-300 px-3 py-2 text-sm bg-white"
                      />
                      <input
                        type="number"
                        value={form.valor}
                        onChange={(e) => actualizarFormConceptoLab(labId, { valor: e.target.value })}
                        placeholder="Valor"
                        className="w-36 rounded-lg border border-gray-300 px-3 py-2 text-sm bg-white"
                      />
                      <button
                        onClick={() => agregarConceptoAdministrativoLab(labId)}
                        disabled={form.guardando}
                        className="rounded-lg bg-amber-700 text-white px-4 py-1.5 text-sm font-medium disabled:opacity-40"
                      >
                        {form.guardando ? "Agregando…" : "Agregar"}
                      </button>
                    </div>
                  </div>
                )}
              </div>
            );
          })}
          <div className="grid grid-cols-5 gap-2 pt-2 mt-2 border-t border-gray-100 font-semibold">
            <span>Total</span>
            <span className="text-right">{fmtCOP(total)}</span>
            <span className="text-right">{fmtCOP(totalRetencion)}</span>
            <span className="text-right">{fmtCOP(totalNeto)}</span>
            <span className="text-right">{fmtCOP(totalAPagar)}</span>
          </div>
        </div>
      )}
    </div>
  );
}

// ============================================================
// Sedación
// ============================================================

interface FilaSedacion {
  id: string;
  fecha: string;
  paciente: string;
  doctora: string;
  concepto: string;
  medio: string;
  valor: number;
}

function LiquidacionSedacion({ mes, sedeId }: { mes: string; sedeId: string }) {
  const periodo = useMemo(() => periodoMesCompleto(mes), [mes]);
  const [filas, setFilas] = useState<FilaSedacion[]>([]);
  const [cargando, setCargando] = useState(true);

  useEffect(() => {
    (async () => {
      setCargando(true);
      type PagoSedacion = {
        id: string; medio_pago: string; valor: number;
        cargos: { concepto: string; fecha: string; doctoras: { nombre: string } | null; visitas: { pacientes: { nombre: string } | null } | null };
      };
      const [pagos, saldos] = await Promise.all([
        fetchTodasLasFilas<PagoSedacion>((desde, hasta) => {
          let q = supabase
            .from("cargo_pagos")
            .select(
              "id, medio_pago, valor, cargos!inner(concepto, fecha, sede_id, doctoras(nombre), visitas(pacientes(nombre)))",
            )
            .in("cargos.concepto", CONCEPTOS_SEDACION)
            .gte("cargos.fecha", periodo.inicio)
            .lte("cargos.fecha", periodo.fin)
            .range(desde, hasta);
          if (sedeId) q = q.eq("cargos.sede_id", sedeId);
          return q as unknown as PromiseLike<{ data: PagoSedacion[] | null }>;
        }),
        fetchTodasLasFilas<{ id: string; fecha: string; valor: number; medio_origen: string; motivo: string; pacientes: { nombre: string } | null }>(
          (desde, hasta) => {
            let q = supabase
              .from("saldos_favor")
              .select("id, fecha, valor, medio_origen, motivo, pacientes(nombre)")
              .in("motivo", MOTIVOS_SEDACION_SALDO)
              .gte("fecha", periodo.inicio)
              .lte("fecha", periodo.fin)
              .range(desde, hasta);
            if (sedeId) q = q.eq("sede_origen_id", sedeId);
            return q as unknown as PromiseLike<{
              data: { id: string; fecha: string; valor: number; medio_origen: string; motivo: string; pacientes: { nombre: string } | null }[] | null;
            }>;
          },
        ),
      ]);
      setFilas(
        [
          ...pagos.map((r) => ({
            id: `pago-${r.id}`,
            fecha: r.cargos.fecha,
            paciente: r.cargos.visitas?.pacientes?.nombre ?? "—",
            doctora: r.cargos.doctoras?.nombre ?? "—",
            concepto: r.cargos.concepto,
            medio: r.medio_pago,
            valor: Number(r.valor),
          })),
          ...saldos.map((s) => ({
            id: `saldo-${s.id}`,
            fecha: s.fecha,
            paciente: s.pacientes?.nombre ?? "—",
            doctora: "—",
            concepto: s.motivo,
            medio: s.medio_origen,
            valor: Number(s.valor),
          })),
        ].sort((a, b) => (a.fecha < b.fecha ? 1 : -1)),
      );
      setCargando(false);
    })();
  }, [periodo.inicio, periodo.fin, sedeId]);

  const total = filas.reduce((a, f) => a + f.valor, 0);

  function exportar() {
    descargarCSV(
      `liquidacion-sedacion-${mes}.csv`,
      ["Fecha", "Paciente", "Doctora", "Concepto", "Medio de pago", "Valor"],
      filas.map((f) => [f.fecha, f.paciente, f.doctora, f.concepto, f.medio, f.valor]),
    );
  }

  if (cargando) return <p className="text-sm text-gray-400">Cargando…</p>;

  return (
    <div className="space-y-3">
      <div className="flex items-center justify-between">
        <p className="text-xs text-gray-400">Mes completo: {periodo.inicio} a {periodo.fin}.</p>
        <button onClick={exportar} className="flex items-center gap-2 text-sm font-medium text-[var(--acento)]">
          <Download size={16} /> Exportar
        </button>
      </div>
      <div className="bg-white rounded-xl border border-gray-200 divide-y divide-gray-100">
        {filas.map((f) => (
          <div key={f.id} className="flex items-center justify-between px-4 py-2.5 text-sm">
            <span>
              {f.paciente} <span className="text-gray-400">· {f.fecha} · {f.concepto} · {f.doctora}</span>
            </span>
            <span className="flex items-center gap-3">
              <span className="text-xs text-gray-400">{f.medio}</span>
              <span className="font-semibold">{fmtCOP(f.valor)}</span>
            </span>
          </div>
        ))}
        {filas.length === 0 && <p className="px-4 py-4 text-sm text-gray-400">Sin sedaciones/anticipos en este período.</p>}
      </div>
      <div className="bg-white rounded-xl border border-gray-200 p-4 flex items-center justify-between text-sm font-semibold">
        <span>Total</span>
        <span>{fmtCOP(total)}</span>
      </div>
      <p className="text-xs text-gray-400">
        Columnas provisionales (paciente, fecha, concepto, doctora, medio de pago, valor) — dime las columnas
        exactas de la planilla que ya usan y la ajusto.
      </p>
    </div>
  );
}
