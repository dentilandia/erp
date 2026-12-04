import { useEffect, useState } from "react";
import { useOutletContext } from "react-router-dom";
import { CheckCircle2, X, Search, Plus, Paperclip } from "lucide-react";
import { supabase } from "../../lib/supabase";
import { fmtCOP, today } from "../../lib/format";
import { TIPOS_INSUMO_CONSULTA, TIPOS_SERVICIO_LAB, type Sede, type Laboratorio, type Doctora } from "../../lib/types";
import { MOTIVOS_CITA, MOTIVO_PRIMERA_VEZ, MOTIVOS_CON_SEGUIMIENTO, componerTratamiento } from "../../lib/fidelizacion";

// Comprobante de datáfono: por ahora solo se pide en Las Américas.
const SEDE_LAS_AMERICAS_ID = "37af479b-777c-4d32-bce1-bc0becb7c3df";

interface VisitaRow {
  id: string;
  doctora_id: string;
  pacientes: { nombre: string };
  doctoras: { nombre: string; color_pastel: string };
}

interface VisitaPorCobrar extends VisitaRow {
  tratamiento: string | null;
}

interface LabPendienteInstalar {
  id: string;
  paciente_id: string;
  doctora_id: string;
  pacientes: { nombre: string };
  laboratorios: { nombre: string };
  doctoras: { nombre: string; color_pastel: string };
  tipo_servicio: string;
  factura_numero: string | null;
  valor_factura: number | null;
}

interface EnvioLab {
  laboratorioId: string;
  laboratorioNombre: string;
  tipoServicio: string;
  doctoraId: string;
  doctoraNombre: string;
  incluyeAparato: boolean;
  incluyeModeloSuperior: boolean;
  incluyeModeloInferior: boolean;
  incluyeRegistroMordida: boolean;
}

/** Resumen corto de qué se incluyó en el envío (ej. "Sup · Inf"), para las
 *  listas compactas donde no cabe un checklist completo. */
function resumenEnvio(e: {
  incluyeAparato: boolean;
  incluyeModeloSuperior: boolean;
  incluyeModeloInferior: boolean;
  incluyeRegistroMordida: boolean;
}): string {
  const partes = [
    e.incluyeAparato && "Aparato",
    e.incluyeModeloSuperior && "Sup",
    e.incluyeModeloInferior && "Inf",
    e.incluyeRegistroMordida && "Mordida",
  ].filter(Boolean);
  return partes.length > 0 ? partes.join(" · ") : "";
}

export function Consultorio() {
  const { sedeActiva } = useOutletContext<{ sedeActiva: Sede }>();
  const [fecha, setFecha] = useState(today());
  const [enEsperaTodas, setEnEsperaTodas] = useState<VisitaRow[]>([]);
  const [atendiendoId, setAtendiendoId] = useState<string | null>(null);
  const [porCobrarTodas, setPorCobrarTodas] = useState<VisitaPorCobrar[]>([]);
  const [editandoValorId, setEditandoValorId] = useState<string | null>(null);
  const [buscarInstalar, setBuscarInstalar] = useState("");
  const [pendientesInstalar, setPendientesInstalar] = useState<LabPendienteInstalar[]>([]);
  const [doctoras, setDoctoras] = useState<Doctora[]>([]);
  const [filtroDoctora, setFiltroDoctora] = useState("");
  const [doctoraInstalaPorOrden, setDoctoraInstalaPorOrden] = useState<Record<string, string>>({});
  const [fechaInstaladoPorOrden, setFechaInstaladoPorOrden] = useState<Record<string, string>>({});
  const [facturaNumeroPorOrden, setFacturaNumeroPorOrden] = useState<Record<string, string>>({});
  const [valorFacturaPorOrden, setValorFacturaPorOrden] = useState<Record<string, string>>({});

  const [mostrarReporteDoctora, setMostrarReporteDoctora] = useState(false);
  const [doctoraReporteId, setDoctoraReporteId] = useState("");
  const [reporteDesde, setReporteDesde] = useState(() => today().slice(0, 8) + "01");
  const [reporteHasta, setReporteHasta] = useState(today());
  const [filasReporte, setFilasReporte] = useState<{ fecha: string; total: number }[]>([]);
  const [cargandoReporte, setCargandoReporte] = useState(false);

  useEffect(() => {
    supabase.from("doctoras").select("*").order("nombre").then(({ data }) => setDoctoras((data as Doctora[]) ?? []));
  }, []);

  useEffect(() => {
    if (!mostrarReporteDoctora || !doctoraReporteId) {
      setFilasReporte([]);
      return;
    }
    (async () => {
      setCargandoReporte(true);
      const { data } = await supabase
        .from("cargo_pagos")
        .select("valor, cargos!inner(categoria, doctora_id, sede_id, fecha)")
        .eq("cargos.sede_id", sedeActiva.id)
        .eq("cargos.doctora_id", doctoraReporteId)
        .eq("cargos.categoria", "procedimiento")
        .gte("cargos.fecha", reporteDesde)
        .lte("cargos.fecha", reporteHasta);
      const filas = (data as unknown as { valor: number; cargos: { fecha: string } }[]) ?? [];
      const porFecha: Record<string, number> = {};
      for (const f of filas) porFecha[f.cargos.fecha] = (porFecha[f.cargos.fecha] ?? 0) + Number(f.valor);
      setFilasReporte(
        Object.entries(porFecha)
          .sort((a, b) => (a[0] < b[0] ? 1 : -1))
          .map(([fecha, total]) => ({ fecha, total })),
      );
      setCargandoReporte(false);
    })();
  }, [mostrarReporteDoctora, doctoraReporteId, reporteDesde, reporteHasta, sedeActiva.id]);

  async function cargarEnEspera() {
    const { data } = await supabase
      .from("visitas")
      .select("id, doctora_id, pacientes(nombre), doctoras(nombre, color_pastel)")
      .eq("sede_id", sedeActiva.id)
      .eq("fecha", fecha)
      .eq("estado", "espera")
      .order("created_at");
    setEnEsperaTodas((data as unknown as VisitaRow[]) ?? []);
  }

  const enEspera = filtroDoctora ? enEsperaTodas.filter((v) => v.doctora_id === filtroDoctora) : enEsperaTodas;

  async function cargarPorCobrar() {
    const { data } = await supabase
      .from("visitas")
      .select("id, doctora_id, tratamiento, pacientes(nombre), doctoras(nombre, color_pastel)")
      .eq("sede_id", sedeActiva.id)
      .eq("fecha", fecha)
      .eq("estado", "consulta")
      .order("updated_at", { ascending: false });
    setPorCobrarTodas((data as unknown as VisitaPorCobrar[]) ?? []);
  }

  const porCobrar = filtroDoctora ? porCobrarTodas.filter((v) => v.doctora_id === filtroDoctora) : porCobrarTodas;

  useEffect(() => {
    cargarEnEspera();
    cargarPorCobrar();
    const channel = supabase
      .channel(`consultorio-${sedeActiva.id}`)
      .on("postgres_changes", { event: "*", schema: "public", table: "visitas", filter: `sede_id=eq.${sedeActiva.id}` }, () => {
        cargarEnEspera();
        cargarPorCobrar();
      })
      .subscribe();
    return () => {
      supabase.removeChannel(channel);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sedeActiva.id, fecha]);

  useEffect(() => {
    if (buscarInstalar.trim().length < 2) {
      setPendientesInstalar([]);
      return;
    }
    const t = setTimeout(async () => {
      const { data } = await supabase
        .from("lab_ordenes")
        .select(
          "id, paciente_id, doctora_id, tipo_servicio, factura_numero, valor_factura, pacientes!inner(nombre), laboratorios(nombre), doctoras!lab_ordenes_doctora_id_fkey(nombre, color_pastel)",
        )
        .eq("sede_id", sedeActiva.id)
        .eq("estado", "recibido")
        .ilike("pacientes.nombre", `%${buscarInstalar.trim()}%`);
      setPendientesInstalar((data as unknown as LabPendienteInstalar[]) ?? []);
    }, 250);
    return () => clearTimeout(t);
  }, [buscarInstalar, sedeActiva.id]);

  async function marcarInstalado(p: LabPendienteInstalar) {
    const facturaNumero = (facturaNumeroPorOrden[p.id] ?? p.factura_numero ?? "").trim();
    const valorFacturaTexto = valorFacturaPorOrden[p.id] ?? (p.valor_factura != null ? String(p.valor_factura) : "");
    // No se puede marcar instalado sin el consecutivo y el valor de la factura
    // del laboratorio: si falta, se pierde el rastro para pagarle y para la
    // liquidación de la doctora (ver caso Jerónimo Arrieta — quedó "instalado"
    // sin esos datos y no se detectó hasta la auditoría de noviembre). Ojo:
    // un valor de $0 es válido (caso GARANTIA, sin cobro) — lo que falta
    // validar es que el campo no esté vacío ni sea un número inválido, no
    // que sea "falsy" (antes `!Number(valorFactura)` rechazaba el 0 por error).
    const valorFactura = Number(valorFacturaTexto);
    if (!facturaNumero || valorFacturaTexto.trim() === "" || Number.isNaN(valorFactura)) {
      window.alert("Para marcar instalado hace falta el consecutivo y el valor de la factura del laboratorio.");
      return;
    }
    const doctoraInstala = doctoraInstalaPorOrden[p.id] ?? p.doctora_id;
    const fechaInstalado = fechaInstaladoPorOrden[p.id] ?? today();
    // mes_liquidacion queda explícito desde ya (igual a la fecha de instalación,
    // que es cuando se le paga al laboratorio) — sigue editable después si hay
    // que corregirlo a un mes distinto.
    const cambios: Record<string, unknown> = {
      estado: "instalado",
      fecha_instalado: fechaInstalado,
      mes_liquidacion: fechaInstalado,
      factura_numero: facturaNumero,
      consecutivo: facturaNumero,
      valor_factura: valorFactura,
    };
    if (doctoraInstala !== p.doctora_id) {
      if (p.tipo_servicio === "reparacion") {
        // En reparación no se divide: el pago es completo para quien instala.
        cambios.doctora_id = doctoraInstala;
      } else {
        // En fabricación, si quien instala es distinta de quien tomó la impresión
        // (doctora_id), el laboratorio se divide 50/50 entre las dos.
        cambios.doctora_instala_id = doctoraInstala;
      }
    }
    const { error } = await supabase.from("lab_ordenes").update(cambios).eq("id", p.id);
    if (error) {
      window.alert(
        error.code === "23505"
          ? `Ya existe un registro con el número "${facturaNumero}" para ese laboratorio — usa un consecutivo distinto.`
          : `No se pudo marcar instalado: ${error.message}`,
      );
      return;
    }
    setPendientesInstalar((prev) => prev.filter((x) => x.id !== p.id));
  }

  return (
    <div className="max-w-4xl mx-auto space-y-6">
      <section>
        <div className="flex items-center justify-between mb-2">
          <h3 className="text-sm font-semibold text-gray-500">En espera de atención ({enEspera.length})</h3>
          <div className="flex items-center gap-2">
            <select
              value={filtroDoctora}
              onChange={(e) => setFiltroDoctora(e.target.value)}
              className="rounded-lg border border-gray-300 px-2 py-1 text-sm"
            >
              <option value="">Todas las doctoras</option>
              {doctoras.map((d) => (
                <option key={d.id} value={d.id}>
                  {d.nombre}
                </option>
              ))}
            </select>
            <label className="text-xs text-gray-500">Fecha</label>
            <input
              type="date"
              value={fecha}
              onChange={(e) => setFecha(e.target.value)}
              className="rounded-lg border border-gray-300 px-2 py-1 text-sm"
            />
          </div>
        </div>
        <div className="space-y-2">
          {enEspera.map((v) => (
            <button
              key={v.id}
              onClick={() => setAtendiendoId(v.id)}
              className="w-full flex items-center justify-between rounded-lg border border-gray-200 bg-white px-4 py-2.5 text-left hover:shadow-sm"
            >
              <span className="font-medium text-tinta">{v.pacientes?.nombre}</span>
              <span className="text-xs font-medium px-2 py-0.5 rounded-full" style={{ background: v.doctoras?.color_pastel + "40" }}>
                {v.doctoras?.nombre}
              </span>
            </button>
          ))}
          {enEspera.length === 0 && <p className="text-sm text-gray-400">Nadie en espera.</p>}
        </div>
      </section>

      <section>
        <h3 className="text-sm font-semibold text-gray-500 mb-2">Por cobrar — corregir valor ({porCobrar.length})</h3>
        <p className="text-xs text-gray-400 mb-2">
          Si te das cuenta de que el valor quedó mal antes de que recepción cobre, corrígelo aquí.
        </p>
        <div className="space-y-2">
          {porCobrar.map((v) => (
            <button
              key={v.id}
              onClick={() => setEditandoValorId(v.id)}
              className="w-full flex items-center justify-between rounded-lg border border-gray-200 bg-white px-4 py-2.5 text-left hover:shadow-sm"
            >
              <span>
                <span className="font-medium text-tinta">{v.pacientes?.nombre}</span>
                {v.tratamiento && <span className="text-gray-400 text-sm"> · {v.tratamiento}</span>}
              </span>
              <span className="text-xs font-medium px-2 py-0.5 rounded-full" style={{ background: v.doctoras?.color_pastel + "40" }}>
                {v.doctoras?.nombre}
              </span>
            </button>
          ))}
          {porCobrar.length === 0 && <p className="text-sm text-gray-400">Nadie pendiente de cobro todavía.</p>}
        </div>
      </section>

      <section className="bg-white rounded-xl border border-gray-200 p-4">
        <h3 className="font-semibold text-tinta mb-3">Marcar aparato instalado</h3>
        <div className="relative mb-2">
          <Search size={14} className="absolute left-3 top-1/2 -translate-y-1/2 text-gray-400" />
          <input
            value={buscarInstalar}
            onChange={(e) => setBuscarInstalar(e.target.value)}
            placeholder="Buscar paciente…"
            className="w-full rounded-lg border border-gray-300 pl-8 pr-3 py-2 text-sm"
          />
        </div>
        <div className="space-y-1.5">
          {pendientesInstalar.map((p) => (
            <div key={p.id} className="flex items-center justify-between rounded-lg border border-gray-200 px-3 py-2 text-sm flex-wrap gap-2">
              <span className="flex items-center gap-2">
                <span>
                  {p.pacientes?.nombre} <span className="text-gray-400">· {p.laboratorios?.nombre} · {p.tipo_servicio}</span>
                </span>
                {p.doctoras && (
                  <span
                    className="text-xs font-semibold px-2 py-0.5 rounded-full text-white shrink-0"
                    style={{ background: p.doctoras.color_pastel }}
                  >
                    {p.doctoras.nombre}
                  </span>
                )}
              </span>
              <div className="flex items-center gap-2 flex-wrap">
                <input
                  type="date"
                  value={fechaInstaladoPorOrden[p.id] ?? today()}
                  onChange={(e) => setFechaInstaladoPorOrden((prev) => ({ ...prev, [p.id]: e.target.value }))}
                  title="Fecha de instalación (define en qué mes se liquida)"
                  className="rounded-md border border-gray-300 px-2 py-1 text-xs"
                />
                <select
                  value={doctoraInstalaPorOrden[p.id] ?? p.doctora_id}
                  onChange={(e) => setDoctoraInstalaPorOrden((prev) => ({ ...prev, [p.id]: e.target.value }))}
                  title="Doctora que instala (si es distinta a quien lo envió)"
                  className="rounded-md border border-gray-300 px-2 py-1 text-xs"
                >
                  {doctoras.map((d) => (
                    <option key={d.id} value={d.id}>
                      {d.nombre}
                    </option>
                  ))}
                </select>
                <input
                  value={facturaNumeroPorOrden[p.id] ?? p.factura_numero ?? ""}
                  onChange={(e) => setFacturaNumeroPorOrden((prev) => ({ ...prev, [p.id]: e.target.value }))}
                  placeholder="N° factura lab"
                  title="Consecutivo de la factura del laboratorio (obligatorio) — ya viene de cuando se recibió, cámbialo solo si está mal"
                  className="w-24 rounded-md border border-gray-300 px-2 py-1 text-xs"
                />
                <input
                  type="number"
                  value={valorFacturaPorOrden[p.id] ?? (p.valor_factura != null ? String(p.valor_factura) : "")}
                  onChange={(e) => setValorFacturaPorOrden((prev) => ({ ...prev, [p.id]: e.target.value }))}
                  placeholder="Valor factura"
                  title="Valor de la factura del laboratorio (obligatorio) — ya viene de cuando se recibió, cámbialo solo si está mal"
                  className="w-28 rounded-md border border-gray-300 px-2 py-1 text-xs"
                />
                <button
                  onClick={() => marcarInstalado(p)}
                  className="flex items-center gap-1 text-[var(--acento)] font-medium text-xs"
                >
                  <CheckCircle2 size={14} /> Instalar
                </button>
              </div>
            </div>
          ))}
          {buscarInstalar.trim().length >= 2 && pendientesInstalar.length === 0 && (
            <p className="text-xs text-gray-400">Sin aparatos recibidos pendientes con ese nombre.</p>
          )}
        </div>
        <p className="text-xs text-gray-400 mt-2">
          El selector junto a "Instalar" ya trae la doctora que envió el aparato — cámbialo solo si quien instala es
          otra. En fabricación, si cambias la doctora, el laboratorio se reparte 50/50 entre las dos; en reparación no
          se reparte, el pago completo pasa a quien instala. El consecutivo y el valor de la factura del laboratorio
          son obligatorios para instalar — sin eso no se puede pagar al laboratorio ni liquidar a la doctora.
        </p>
        <p className="text-xs text-gray-400 mt-1">
          Diseño provisional — Tomás la va a revisar y ajustar antes del piloto.
        </p>
      </section>

      <section className="bg-white rounded-xl border border-gray-200 p-4">
        {!mostrarReporteDoctora ? (
          <button
            onClick={() => setMostrarReporteDoctora(true)}
            className="flex items-center gap-2 text-sm font-medium text-[var(--acento)]"
          >
            <Plus size={16} /> Reporte de facturación por doctora
          </button>
        ) : (
          <>
            <div className="flex items-center justify-between mb-3 flex-wrap gap-2">
              <h3 className="font-semibold text-tinta">Reporte de facturación por doctora</h3>
              <button onClick={() => setMostrarReporteDoctora(false)}>
                <X size={16} className="text-gray-400" />
              </button>
            </div>
            <div className="flex items-center gap-2 flex-wrap mb-3">
              <select
                value={doctoraReporteId}
                onChange={(e) => setDoctoraReporteId(e.target.value)}
                className="rounded-lg border border-gray-300 px-3 py-2 text-sm"
              >
                <option value="">Selecciona una doctora</option>
                {doctoras.map((d) => (
                  <option key={d.id} value={d.id}>
                    {d.nombre}
                  </option>
                ))}
              </select>
              <input
                type="date"
                value={reporteDesde}
                onChange={(e) => setReporteDesde(e.target.value)}
                className="rounded-lg border border-gray-300 px-2 py-2 text-sm"
              />
              <span className="text-xs text-gray-400">a</span>
              <input
                type="date"
                value={reporteHasta}
                onChange={(e) => setReporteHasta(e.target.value)}
                className="rounded-lg border border-gray-300 px-2 py-2 text-sm"
              />
            </div>
            <p className="text-xs text-gray-400 mb-2">
              Solo cuenta el procedimiento/tratamiento (no RX ni conceptos administrativos), incluyendo lo pagado con
              saldo a favor, Addi, Sistecrédito y cualquier otro medio.
            </p>
            {cargandoReporte ? (
              <p className="text-sm text-gray-400">Cargando…</p>
            ) : !doctoraReporteId ? (
              <p className="text-sm text-gray-400">Selecciona una doctora para ver su facturación día por día.</p>
            ) : (
              <div className="rounded-lg border border-gray-200 divide-y divide-gray-100">
                {filasReporte.map((f) => (
                  <div key={f.fecha} className="flex items-center justify-between px-3 py-2 text-sm">
                    <span>{f.fecha}</span>
                    <span className="font-medium">{fmtCOP(f.total)}</span>
                  </div>
                ))}
                {filasReporte.length === 0 && <p className="px-3 py-3 text-sm text-gray-400">Sin facturación en este rango.</p>}
                {filasReporte.length > 0 && (
                  <div className="flex items-center justify-between px-3 py-2 text-sm font-semibold bg-gray-50">
                    <span>Total del rango</span>
                    <span>{fmtCOP(filasReporte.reduce((a, f) => a + f.total, 0))}</span>
                  </div>
                )}
              </div>
            )}
          </>
        )}
      </section>

      {atendiendoId && (
        <ModalAtencion
          visitaId={atendiendoId}
          sedeId={sedeActiva.id}
          doctoras={doctoras}
          onClose={() => setAtendiendoId(null)}
          onGuardado={() => {
            setAtendiendoId(null);
            cargarEnEspera();
          }}
        />
      )}

      {editandoValorId && (
        <ModalEditarValor
          visitaId={editandoValorId}
          onClose={() => setEditandoValorId(null)}
          onGuardado={() => {
            setEditandoValorId(null);
            cargarPorCobrar();
          }}
        />
      )}
    </div>
  );
}

function ModalAtencion({
  visitaId,
  sedeId,
  doctoras,
  onClose,
  onGuardado,
}: {
  visitaId: string;
  sedeId: string;
  doctoras: Doctora[];
  onClose: () => void;
  onGuardado: () => void;
}) {
  const [pacienteNombre, setPacienteNombre] = useState("");
  const [observacionAnterior, setObservacionAnterior] = useState<string | null>(null);
  const [fechaObservacionAnterior, setFechaObservacionAnterior] = useState<string | null>(null);
  const [saldoFavor, setSaldoFavor] = useState(0);
  const [tratamiento, setTratamiento] = useState("");
  // Tratamiento en dos fases: motivo(s) de la lista + aclaración libre. El
  // texto de `tratamiento` se arma solo a partir de los dos.
  const [motivos, setMotivos] = useState<string[]>([]);
  const [detalleTratamiento, setDetalleTratamiento] = useState("");
  useEffect(() => {
    setTratamiento(componerTratamiento(motivos, detalleTratamiento));
  }, [motivos, detalleTratamiento]);
  const [valorTratamiento, setValorTratamiento] = useState("");
  // "El paciente no paga" — en vez de valor de venta se pone el motivo, que
  // queda en visitas.motivo_valor_cero y Recepción lo ve al cobrar.
  const [noPaga, setNoPaga] = useState(false);
  const [motivoNoPaga, setMotivoNoPaga] = useState("");
  const [observacion, setObservacion] = useState("");
  const [alertaSaldoFavor, setAlertaSaldoFavor] = useState(false);
  const [proximaCita, setProximaCita] = useState("");
  const [rxTomada, setRxTomada] = useState(false);
  const [botonTraccion, setBotonTraccion] = useState(false);
  const [botonConCadeneta, setBotonConCadeneta] = useState(false);
  const [insumos, setInsumos] = useState<Record<string, boolean>>({});
  const [precios, setPrecios] = useState<Record<string, number>>({});
  const [enviarLab, setEnviarLab] = useState(false);
  const [laboratorios, setLaboratorios] = useState<Laboratorio[]>([]);
  const [laboratorioId, setLaboratorioId] = useState("");
  const [tipoServicio, setTipoServicio] = useState(TIPOS_SERVICIO_LAB[0].value);
  const [envioDoctoraId, setEnvioDoctoraId] = useState("");
  const [envioAparato, setEnvioAparato] = useState(false);
  const [envioModeloSuperior, setEnvioModeloSuperior] = useState(false);
  const [envioModeloInferior, setEnvioModeloInferior] = useState(false);
  const [envioRegistroMordida, setEnvioRegistroMordida] = useState(false);
  const [enviosLab, setEnviosLab] = useState<EnvioLab[]>([]);
  const [remitido, setRemitido] = useState(false);
  const [remisionEspecialidad, setRemisionEspecialidad] = useState("");
  const [interconsulta, setInterconsulta] = useState(false);
  const [interconsultaEspecialidad, setInterconsultaEspecialidad] = useState("");
  const [comprobanteDatafono, setComprobanteDatafono] = useState(false);
  const [archivoDatafono, setArchivoDatafono] = useState<File | null>(null);
  const [seEntregoPresupuesto, setSeEntregoPresupuesto] = useState(false);
  const [seRecomendoSedacion, setSeRecomendoSedacion] = useState(false);
  const [esPrimeraVez, setEsPrimeraVez] = useState(false);
  const [seMandoRadiografia, setSeMandoRadiografia] = useState(false);
  const [guardando, setGuardando] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    (async () => {
      const { data: v } = await supabase
        .from("visitas")
        .select("pacientes(nombre), doctora_id, paciente_id")
        .eq("id", visitaId)
        .single();
      const visita = v as unknown as { pacientes: { nombre: string }; doctora_id: string; paciente_id: string } | null;
      setPacienteNombre(visita?.pacientes?.nombre ?? "");
      setEnvioDoctoraId(visita?.doctora_id ?? "");
      if (visita?.paciente_id) {
        const { data: anterior } = await supabase
          .from("visitas")
          .select("fecha, observacion")
          .eq("paciente_id", visita.paciente_id)
          .neq("id", visitaId)
          .order("fecha", { ascending: false })
          .order("created_at", { ascending: false })
          .limit(1)
          .maybeSingle();
        setObservacionAnterior(anterior?.observacion ?? null);
        setFechaObservacionAnterior(anterior?.fecha ?? null);
        const { data: saldos } = await supabase
          .from("saldos_favor")
          .select("valor_disponible")
          .eq("paciente_id", visita.paciente_id)
          .gt("valor_disponible", 0);
        setSaldoFavor((saldos ?? []).reduce((a, s) => a + Number(s.valor_disponible), 0));
      }
      const { data: preciosData } = await supabase.from("precios_config").select("clave, valor");
      const map: Record<string, number> = {};
      (preciosData ?? []).forEach((p) => (map[p.clave] = Number(p.valor)));
      setPrecios(map);
      const { data: labs } = await supabase.from("laboratorios").select("*").eq("activo", true);
      setLaboratorios((labs as Laboratorio[]) ?? []);
      if (labs && labs.length > 0) setLaboratorioId(labs[0].id);
    })();
  }, [visitaId]);

  function agregarEnvioLab() {
    const lab = laboratorios.find((l) => l.id === laboratorioId);
    const doctora = doctoras.find((d) => d.id === envioDoctoraId);
    if (!lab || !doctora) return;
    const nuevo = {
      laboratorioId,
      laboratorioNombre: lab.nombre,
      tipoServicio,
      doctoraId: doctora.id,
      doctoraNombre: doctora.nombre,
      incluyeAparato: envioAparato,
      incluyeModeloSuperior: envioModeloSuperior,
      incluyeModeloInferior: envioModeloInferior,
      incluyeRegistroMordida: envioRegistroMordida,
    };
    setEnviosLab((prev) => {
      // Un doble clic en "Agregar" (o un doble toque en celular) metía el
      // mismo envío dos veces en la lista, y "Guardar" creaba dos órdenes de
      // laboratorio idénticas — el laboratorio quedaba duplicado en la
      // liquidación de la doctora sin que nadie lo notara hasta el PDF
      // final. Si ya está exactamente lo mismo en la lista, no se repite.
      const yaExiste = prev.some(
        (e) =>
          e.laboratorioId === nuevo.laboratorioId &&
          e.tipoServicio === nuevo.tipoServicio &&
          e.doctoraId === nuevo.doctoraId &&
          e.incluyeAparato === nuevo.incluyeAparato &&
          e.incluyeModeloSuperior === nuevo.incluyeModeloSuperior &&
          e.incluyeModeloInferior === nuevo.incluyeModeloInferior &&
          e.incluyeRegistroMordida === nuevo.incluyeRegistroMordida,
      );
      return yaExiste ? prev : [...prev, nuevo];
    });
    setEnvioAparato(false);
    setEnvioModeloSuperior(false);
    setEnvioModeloInferior(false);
    setEnvioRegistroMordida(false);
  }

  function quitarEnvioLab(idx: number) {
    setEnviosLab((prev) => prev.filter((_, i) => i !== idx));
  }

  async function guardar() {
    if (motivos.length === 0) {
      setError("Elige el motivo de la cita en Tratamiento.");
      return;
    }
    if (comprobanteDatafono && !archivoDatafono) {
      setError("Marcaste \"Comprobante de datáfono\" pero falta adjuntar el archivo.");
      return;
    }
    if (noPaga && !motivoNoPaga.trim()) {
      setError('Marcaste "El paciente no paga" — escribe el motivo.');
      return;
    }
    // Marcar el check y llenar laboratorio/tipo de servicio no agrega nada
    // por sí solo — hay que tocar el botón "Agregar" de esa sección para que
    // quede en la lista que sí se guarda. Sin este aviso, quedaba pasando
    // que alguien llenaba el formulario, nunca tocaba "Agregar" y el envío
    // a laboratorio no quedaba registrado en ningún lado, sin ningún error.
    if (enviarLab && enviosLab.length === 0) {
      setError(
        'Marcaste "Enviar aparato a laboratorio" pero no agregaste ningún envío a la lista — toca "Agregar" en esa sección antes de guardar (o desmarca el check si no vas a enviar nada).',
      );
      return;
    }
    setGuardando(true);
    setError(null);
    const { data: visita } = await supabase.from("visitas").select("doctora_id, paciente_id, fecha").eq("id", visitaId).single();
    if (!visita) {
      setGuardando(false);
      return;
    }

    let comprobanteDatafonoUrl: string | null = null;
    if (comprobanteDatafono && archivoDatafono) {
      const path = `${sedeId}/datafono-${visitaId}-${archivoDatafono.name}`;
      const { error: errorSubida } = await supabase.storage.from("comprobantes").upload(path, archivoDatafono, { upsert: true });
      if (errorSubida) {
        setGuardando(false);
        setError(`No se pudo subir el comprobante de datáfono: ${errorSubida.message}`);
        return;
      }
      comprobanteDatafonoUrl = path;
    }

    if (!noPaga && Number(valorTratamiento) > 0) {
      await supabase.from("cargos").insert({
        visita_id: visitaId,
        categoria: "procedimiento",
        concepto: tratamiento || "Procedimiento",
        valor: Number(valorTratamiento),
        registrado_en: "consultorio",
      });
    }
    if (rxTomada) {
      await supabase.from("cargos").insert({
        visita_id: visitaId,
        categoria: "rx",
        concepto: "RX",
        valor: precios["rx"] ?? 0,
        registrado_en: "consultorio",
      });
    }
    if (botonTraccion) {
      // Se cobra al paciente (concepto_administrativo, como GUM/RX) pero no
      // resta de la liquidación de honorarios de la doctora. También queda
      // en entregas_boton para llevar el inventario, igual que si se
      // registrara desde la pantalla de Inventario.
      const { error: errorCargoBoton } = await supabase.from("cargos").insert({
        visita_id: visitaId,
        categoria: "concepto_administrativo",
        concepto: "Botón de tracción",
        valor: precios["boton_traccion"] ?? 0,
        registrado_en: "consultorio",
      });
      if (errorCargoBoton) setError(errorCargoBoton.message);
      const { error: errorEntregaBoton } = await supabase.from("entregas_boton").insert({
        sede_id: sedeId,
        paciente_id: visita.paciente_id,
        doctora_id: visita.doctora_id,
        fecha: visita.fecha,
        con_cadeneta: botonConCadeneta,
      });
      if (errorEntregaBoton) setError(errorEntregaBoton.message);
    }
    for (const tipo of Object.keys(insumos).filter((k) => insumos[k])) {
      await supabase.from("insumos_consulta").insert({
        visita_id: visitaId,
        tipo,
        valor_costo: precios[tipo] ?? 0,
      });
    }
    for (const envio of enviosLab) {
      const { error: errorLab } = await supabase.from("lab_ordenes").insert({
        visita_id: visitaId,
        sede_id: sedeId,
        doctora_id: envio.doctoraId,
        paciente_id: visita.paciente_id,
        laboratorio_id: envio.laboratorioId,
        tipo_servicio: envio.tipoServicio,
        estado: "enviado",
        // La fecha del envío es la de la visita, no la de hoy — si se está
        // registrando con retraso una atención de un día anterior, el envío
        // al laboratorio debe quedar en el día real de la atención.
        fecha_envio: visita.fecha,
        incluye_aparato: envio.incluyeAparato,
        incluye_modelo_superior: envio.incluyeModeloSuperior,
        incluye_modelo_inferior: envio.incluyeModeloInferior,
        incluye_registro_mordida: envio.incluyeRegistroMordida,
      });
      if (errorLab) setError(`No se pudo registrar el envío a ${envio.laboratorioNombre}: ${errorLab.message}`);
    }
    if (interconsulta && interconsultaEspecialidad.trim()) {
      await supabase.from("interconsultas").insert({
        visita_id: visitaId,
        sede_id: sedeId,
        paciente_id: visita.paciente_id,
        doctora_id: visita.doctora_id,
        especialidad: interconsultaEspecialidad.trim(),
        fecha: visita.fecha,
      });
    }
    if (remitido && remisionEspecialidad.trim()) {
      await supabase.from("remisiones").insert({
        visita_id: visitaId,
        sede_id: sedeId,
        paciente_id: visita.paciente_id,
        doctora_id: visita.doctora_id,
        especialidad: remisionEspecialidad.trim(),
        fecha: visita.fecha,
      });
    }

    const { data: actualizada, error: errorEstado } = await supabase
      .from("visitas")
      .update({
        estado: "consulta",
        tratamiento,
        motivos_cita: motivos,
        tratamiento_detalle: detalleTratamiento.trim() || null,
        proxima_cita: proximaCita || null,
        observacion: observacion.trim() || null,
        alerta_saldo_favor: alertaSaldoFavor,
        motivo_valor_cero: noPaga ? motivoNoPaga.trim() : null,
        remision_especialidad: remitido ? remisionEspecialidad.trim() || null : null,
        se_entrego_presupuesto: seEntregoPresupuesto,
        se_recomendo_sedacion: seRecomendoSedacion,
        es_primera_vez: esPrimeraVez,
        se_mando_radiografia: seMandoRadiografia,
        ...(comprobanteDatafonoUrl ? { comprobante_datafono_url: comprobanteDatafonoUrl } : {}),
        updated_at: new Date().toISOString(),
      })
      .eq("id", visitaId)
      .select("id")
      .maybeSingle();

    setGuardando(false);
    if (errorEstado) {
      setError(errorEstado.message);
      return;
    }
    if (!actualizada) {
      // La política de seguridad por sede puede bloquear el update sin
      // lanzar error (0 filas afectadas) — sin este chequeo, el modal se
      // cerraba como si hubiera guardado y la visita se quedaba varada sin
      // pasar a "consulta", así que no aparecía en Recepción para cobrar.
      setError(
        "No se guardó: la visita no se pudo actualizar (puede ser que la sede de tu sesión no coincida con la del paciente). No se perdió lo que ya registraste — vuelve a intentar o avisa a soporte antes de borrar al paciente.",
      );
      return;
    }
    onGuardado();
  }

  return (
    <div className="fixed inset-0 bg-black/40 flex items-center justify-center p-4 z-20">
      <div className="bg-white rounded-xl max-w-lg w-full max-h-[90vh] overflow-y-auto p-5 space-y-4">
        <div className="flex items-center justify-between">
          <h3 className="font-semibold text-tinta">Atención — {pacienteNombre}</h3>
          <button onClick={onClose}>
            <X size={18} />
          </button>
        </div>

        {saldoFavor > 0 && (
          <p className="rounded-lg bg-emerald-500 px-3 py-2.5 text-sm font-bold text-white shadow-sm">
            💰 Saldo a favor disponible: {fmtCOP(saldoFavor)}
          </p>
        )}

        {observacionAnterior && (
          <p className="rounded-lg bg-emerald-50 border border-emerald-200 px-3 py-2 text-sm text-emerald-800">
            <span className="font-semibold">Observación de la cita anterior ({fechaObservacionAnterior}):</span>{" "}
            {observacionAnterior}
          </p>
        )}

        <SelectorTratamiento
          motivos={motivos}
          setMotivos={(m) => {
            setMotivos(m);
            if (m.includes(MOTIVO_PRIMERA_VEZ) && !motivos.includes(MOTIVO_PRIMERA_VEZ)) setEsPrimeraVez(true);
          }}
          detalle={detalleTratamiento}
          setDetalle={setDetalleTratamiento}
        />
        <CamposNoPaga noPaga={noPaga} setNoPaga={setNoPaga} motivo={motivoNoPaga} setMotivo={setMotivoNoPaga} />
        {!noPaga && (
          <div>
            <label className="block text-sm font-medium mb-1">Valor de venta</label>
            <input
              type="number"
              value={valorTratamiento}
              onChange={(e) => setValorTratamiento(e.target.value)}
              className="w-full rounded-lg border border-gray-300 px-3 py-2 text-sm"
            />
          </div>
        )}

        <div>
          <label className="block text-sm font-medium mb-1">Próxima cita</label>
          <input
            type="text"
            value={proximaCita}
            onChange={(e) => setProximaCita(e.target.value)}
            placeholder="Ej: en 3 semanas para ajuste, o 15 de agosto"
            className="w-full rounded-lg border border-gray-300 px-3 py-2 text-sm"
          />
        </div>
        <div className="rounded-lg bg-sky-50 border border-sky-200 p-3 space-y-2">
          <label className="block text-sm font-medium mb-1 text-sky-800">Observación (opcional)</label>
          <input
            value={observacion}
            onChange={(e) => setObservacion(e.target.value)}
            placeholder="Ej: el paciente debe dejar saldo a favor de $50.000"
            className="w-full rounded-lg border border-sky-200 px-3 py-2 text-sm"
          />
          <label className="flex items-center gap-2 text-sm text-sky-800">
            <input type="checkbox" checked={alertaSaldoFavor} onChange={(e) => setAlertaSaldoFavor(e.target.checked)} />
            El paciente debe dejar saldo a favor
          </label>
          <p className="text-xs text-sky-600">
            Si la marcas, en Recepción va a aparecer un aviso grande en rojo al cobrar, para que no se les pase.
          </p>
        </div>

        <div className="rounded-lg border border-gray-200 p-3 space-y-2.5">
          <p className="text-sm font-semibold text-tinta">Otros cobros</p>
          <label className="flex items-center gap-2 text-sm">
            <input type="checkbox" checked={rxTomada} onChange={(e) => setRxTomada(e.target.checked)} />
            RX periapical {precios["rx"] ? `(${fmtCOP(precios["rx"])})` : ""}
          </label>
          <div>
            <label className="flex items-center gap-2 text-sm">
              <input type="checkbox" checked={botonTraccion} onChange={(e) => setBotonTraccion(e.target.checked)} />
              Botón de tracción {precios["boton_traccion"] ? `(${fmtCOP(precios["boton_traccion"])})` : ""}
            </label>
            {botonTraccion && (
              <label className="flex items-center gap-2 text-sm mt-1.5 ml-6 text-gray-500">
                <input type="checkbox" checked={botonConCadeneta} onChange={(e) => setBotonConCadeneta(e.target.checked)} />
                Con cadeneta
              </label>
            )}
          </div>
        </div>

        {sedeId === SEDE_LAS_AMERICAS_ID && (
          <div>
            <label className="flex items-center gap-2 text-sm mb-2">
              <input
                type="checkbox"
                checked={comprobanteDatafono}
                onChange={(e) => {
                  setComprobanteDatafono(e.target.checked);
                  if (!e.target.checked) setArchivoDatafono(null);
                }}
              />
              Comprobante de datáfono
            </label>
            {comprobanteDatafono && (
              <label className="flex items-center gap-1.5 text-xs font-medium px-3 py-1.5 rounded-lg bg-[var(--acento)] text-white cursor-pointer w-fit">
                <Paperclip size={14} />
                {archivoDatafono ? archivoDatafono.name : "Adjuntar comprobante"}
                <input
                  type="file"
                  accept="image/*,.pdf"
                  className="hidden"
                  onChange={(e) => setArchivoDatafono(e.target.files?.[0] ?? null)}
                />
              </label>
            )}
          </div>
        )}

        <div className="rounded-lg border border-gray-200 p-3 space-y-2.5">
          <p className="text-sm font-semibold text-tinta">Remisiones e interconsultas</p>
          <div>
            <label className="flex items-center gap-2 text-sm mb-2">
              <input type="checkbox" checked={remitido} onChange={(e) => setRemitido(e.target.checked)} />
              Remisión a otra especialidad
            </label>
            {remitido && (
              <input
                value={remisionEspecialidad}
                onChange={(e) => setRemisionEspecialidad(e.target.value)}
                placeholder="Ej: Endodoncia, Ortodoncia interceptiva…"
                className="w-full rounded-lg border border-gray-300 px-3 py-2 text-sm"
              />
            )}
          </div>

          <div>
            <label className="flex items-center gap-2 text-sm mb-2">
              <input type="checkbox" checked={interconsulta} onChange={(e) => setInterconsulta(e.target.checked)} />
              Interconsulta con otra especialidad
            </label>
            {interconsulta && (
              <input
                value={interconsultaEspecialidad}
                onChange={(e) => setInterconsultaEspecialidad(e.target.value)}
                placeholder="Especialidad a la que se remite"
                className="w-full rounded-lg border border-gray-300 px-3 py-2 text-sm"
              />
            )}
            <p className="text-xs text-gray-400 mt-1">
              Queda registrada en Recepción para hacerle seguimiento hasta que llegue la respuesta.
            </p>
          </div>
        </div>

        <div>
          <p className="text-sm font-medium mb-1">Insumos de aparatología entregados</p>
          <div className="flex flex-col gap-1.5">
            {TIPOS_INSUMO_CONSULTA.map((t) => (
              <label key={t.value} className="flex items-center gap-2 text-sm">
                <input
                  type="checkbox"
                  checked={!!insumos[t.value]}
                  onChange={(e) => setInsumos((prev) => ({ ...prev, [t.value]: e.target.checked }))}
                />
                {t.label} {precios[t.value] ? `(${fmtCOP(precios[t.value])})` : ""}
              </label>
            ))}
          </div>
        </div>

        <div className="rounded-lg border-2 border-indigo-200 bg-indigo-50/50 p-3">
          <p className="text-sm font-semibold text-indigo-800 mb-2">Laboratorio</p>
          <label className="flex items-center gap-2 text-sm mb-2">
            <input type="checkbox" checked={enviarLab} onChange={(e) => setEnviarLab(e.target.checked)} />
            Enviar aparato a laboratorio
          </label>
          {enviarLab && (
            <div className="space-y-2">
              {enviosLab.length > 0 && (
                <div className="space-y-1">
                  {enviosLab.map((e, idx) => (
                    <div key={idx} className="flex items-center justify-between rounded-md bg-gray-50 px-2 py-1.5 text-sm">
                      <span>
                        {e.laboratorioNombre} · {TIPOS_SERVICIO_LAB.find((t) => t.value === e.tipoServicio)?.label}
                        {resumenEnvio(e) && <span className="text-gray-400"> · {resumenEnvio(e)}</span>}
                      </span>
                      <button onClick={() => quitarEnvioLab(idx)}>
                        <X size={14} className="text-gray-400" />
                      </button>
                    </div>
                  ))}
                </div>
              )}
              <div className="flex gap-2 flex-wrap">
                <select
                  value={laboratorioId}
                  onChange={(e) => setLaboratorioId(e.target.value)}
                  className="flex-1 min-w-[120px] rounded-md border border-gray-300 px-2 py-1 text-sm"
                >
                  {laboratorios.map((l) => (
                    <option key={l.id} value={l.id}>
                      {l.nombre}
                    </option>
                  ))}
                </select>
                <select
                  value={tipoServicio}
                  onChange={(e) => setTipoServicio(e.target.value)}
                  className="flex-1 min-w-[120px] rounded-md border border-gray-300 px-2 py-1 text-sm"
                >
                  {TIPOS_SERVICIO_LAB.map((t) => (
                    <option key={t.value} value={t.value}>
                      {t.label}
                    </option>
                  ))}
                </select>
                <button onClick={agregarEnvioLab} className="rounded-md bg-gray-100 px-3 text-sm font-medium">
                  <Plus size={14} />
                </button>
              </div>
              <div className="flex flex-wrap gap-x-3 gap-y-1">
                <label className="flex items-center gap-1.5 text-xs text-gray-600">
                  <input type="checkbox" checked={envioAparato} onChange={(e) => setEnvioAparato(e.target.checked)} />
                  Aparato
                </label>
                {!(envioModeloSuperior && envioModeloInferior) && (
                  <>
                    <label className="flex items-center gap-1.5 text-xs text-gray-600">
                      <input type="checkbox" checked={envioModeloSuperior} onChange={(e) => setEnvioModeloSuperior(e.target.checked)} />
                      Modelo superior
                    </label>
                    <label className="flex items-center gap-1.5 text-xs text-gray-600">
                      <input type="checkbox" checked={envioModeloInferior} onChange={(e) => setEnvioModeloInferior(e.target.checked)} />
                      Modelo inferior
                    </label>
                  </>
                )}
                <label className="flex items-center gap-1.5 text-xs text-gray-600">
                  <input type="checkbox" checked={envioRegistroMordida} onChange={(e) => setEnvioRegistroMordida(e.target.checked)} />
                  Registro de mordida
                </label>
                <label className="flex items-center gap-1.5 text-xs text-gray-600">
                  <input
                    type="checkbox"
                    checked={envioModeloSuperior && envioModeloInferior}
                    onChange={(e) => {
                      setEnvioModeloSuperior(e.target.checked);
                      setEnvioModeloInferior(e.target.checked);
                    }}
                  />
                  Ambos modelos
                </label>
              </div>
              <p className="text-xs text-gray-400">
                Marca qué va físicamente en este envío — Ruby lo necesita para su control. Agrega uno por cada
                aparato (ej. si va superior e inferior, agrega los dos, o marca "Ambos modelos"). Queda a nombre de
                la doctora de la visita.
              </p>
            </div>
          )}
        </div>

        <div className="rounded-lg border border-gray-200 p-3 space-y-1.5">
          <p className="text-sm font-semibold text-tinta mb-1">Servicio al cliente</p>
          <label className="flex items-center gap-2 text-sm">
            <input
              type="checkbox"
              checked={seEntregoPresupuesto}
              onChange={(e) => setSeEntregoPresupuesto(e.target.checked)}
            />
            Se le entregó presupuesto
          </label>
          <label className="flex items-center gap-2 text-sm">
            <input type="checkbox" checked={seRecomendoSedacion} onChange={(e) => setSeRecomendoSedacion(e.target.checked)} />
            Se le recomendó sedación
          </label>
          <label className="flex items-center gap-2 text-sm">
            <input type="checkbox" checked={esPrimeraVez} onChange={(e) => setEsPrimeraVez(e.target.checked)} />
            Es primera vez
          </label>
          <label className="flex items-center gap-2 text-sm">
            <input type="checkbox" checked={seMandoRadiografia} onChange={(e) => setSeMandoRadiografia(e.target.checked)} />
            Se le mandó radiografía
          </label>
        </div>

        {error && <p className="text-sm text-red-600">{error}</p>}
        <button
          onClick={guardar}
          disabled={guardando}
          className="w-full rounded-lg bg-[var(--acento)] text-white py-2.5 text-sm font-medium disabled:opacity-40"
        >
          {guardando ? "Guardando…" : "Guardar y pasar a cobro"}
        </button>
      </div>
    </div>
  );
}

/** Corrección de valor desde consultorio para una visita que ya pasó a "por
 *  cobrar" pero todavía no se le ha aplicado el pago — para cuando la
 *  doctora se da cuenta de que el valor quedó mal antes de que recepción
 *  cobre. Solo corrige el cargo de procedimiento existente, no crea uno
 *  nuevo (eso sigue siendo tarea de "Guardar y pasar a cobro"). */
function ModalEditarValor({
  visitaId,
  onClose,
  onGuardado,
}: {
  visitaId: string;
  onClose: () => void;
  onGuardado: () => void;
}) {
  const [pacienteNombre, setPacienteNombre] = useState("");
  const [tratamiento, setTratamiento] = useState("");
  // Tratamiento en dos fases: motivo(s) de la lista + aclaración libre. El
  // texto de `tratamiento` se arma solo a partir de los dos.
  const [motivos, setMotivos] = useState<string[]>([]);
  const [detalleTratamiento, setDetalleTratamiento] = useState("");
  useEffect(() => {
    setTratamiento(componerTratamiento(motivos, detalleTratamiento));
  }, [motivos, detalleTratamiento]);
  const [proximaCita, setProximaCita] = useState("");
  const [observacion, setObservacion] = useState("");
  const [alertaSaldoFavor, setAlertaSaldoFavor] = useState(false);
  const [cargoId, setCargoId] = useState<string | null>(null);
  const [valor, setValor] = useState("");
  const [noPaga, setNoPaga] = useState(false);
  const [motivoNoPaga, setMotivoNoPaga] = useState("");
  const [cargando, setCargando] = useState(true);
  const [guardando, setGuardando] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [precios, setPrecios] = useState<Record<string, number>>({});

  const [visitaDatos, setVisitaDatos] = useState<{ sede_id: string; doctora_id: string; paciente_id: string; fecha: string } | null>(
    null,
  );
  const [labOrdenes, setLabOrdenes] = useState<{ id: string; laboratorioNombre: string; tipoServicio: string }[]>([]);
  const [laboratorios, setLaboratorios] = useState<Laboratorio[]>([]);
  const [agregarLab, setAgregarLab] = useState(false);
  const [laboratorioId, setLaboratorioId] = useState("");
  const [tipoServicio, setTipoServicio] = useState(TIPOS_SERVICIO_LAB[0].value);
  const [envioAparato, setEnvioAparato] = useState(false);
  const [envioModeloSuperior, setEnvioModeloSuperior] = useState(false);
  const [envioModeloInferior, setEnvioModeloInferior] = useState(false);
  const [envioRegistroMordida, setEnvioRegistroMordida] = useState(false);
  const [guardandoLab, setGuardandoLab] = useState(false);

  // El resto de lo que se puede dar en una atención — mismos campos que
  // "Atención" (ModalAtencion), para poder corregir cualquier aspecto antes
  // de que recepción cobre, no solo el valor. Se cargan los que ya existan
  // para no duplicarlos al guardar (insertar solo lo nuevo, borrar lo que se
  // desmarque).
  const [rxTomada, setRxTomada] = useState(false);
  const [cargoRxId, setCargoRxId] = useState<string | null>(null);
  const [botonTraccion, setBotonTraccion] = useState(false);
  const [botonConCadeneta, setBotonConCadeneta] = useState(false);
  const [cargoBotonId, setCargoBotonId] = useState<string | null>(null);
  const [entregaBotonId, setEntregaBotonId] = useState<string | null>(null);
  const [insumos, setInsumos] = useState<Record<string, boolean>>({});
  const [insumoIds, setInsumoIds] = useState<Record<string, string>>({});
  const [remitido, setRemitido] = useState(false);
  const [remisionEspecialidad, setRemisionEspecialidad] = useState("");
  const [remisionId, setRemisionId] = useState<string | null>(null);
  const [interconsulta, setInterconsulta] = useState(false);
  const [interconsultaEspecialidad, setInterconsultaEspecialidad] = useState("");
  const [interconsultaId, setInterconsultaId] = useState<string | null>(null);
  const [comprobanteDatafono, setComprobanteDatafono] = useState(false);
  const [comprobanteDatafonoUrlExistente, setComprobanteDatafonoUrlExistente] = useState<string | null>(null);
  const [archivoDatafono, setArchivoDatafono] = useState<File | null>(null);
  const [seEntregoPresupuesto, setSeEntregoPresupuesto] = useState(false);
  const [seRecomendoSedacion, setSeRecomendoSedacion] = useState(false);
  const [esPrimeraVez, setEsPrimeraVez] = useState(false);
  const [seMandoRadiografia, setSeMandoRadiografia] = useState(false);

  async function cargarLabOrdenes() {
    const { data } = await supabase
      .from("lab_ordenes")
      .select("id, tipo_servicio, laboratorios(nombre)")
      .eq("visita_id", visitaId);
    setLabOrdenes(
      ((data as unknown as { id: string; tipo_servicio: string; laboratorios: { nombre: string } | null }[]) ?? []).map((o) => ({
        id: o.id,
        laboratorioNombre: o.laboratorios?.nombre ?? "—",
        tipoServicio: o.tipo_servicio,
      })),
    );
  }

  useEffect(() => {
    (async () => {
      const { data: v } = await supabase
        .from("visitas")
        .select(
          "tratamiento, motivos_cita, tratamiento_detalle, proxima_cita, observacion, alerta_saldo_favor, motivo_valor_cero, sede_id, doctora_id, paciente_id, fecha, remision_especialidad, comprobante_datafono_url, se_entrego_presupuesto, se_recomendo_sedacion, es_primera_vez, se_mando_radiografia, pacientes(nombre)",
        )
        .eq("id", visitaId)
        .single();
      const visita = v as unknown as {
        tratamiento: string | null;
        motivos_cita: string[] | null;
        tratamiento_detalle: string | null;
        proxima_cita: string | null;
        observacion: string | null;
        alerta_saldo_favor: boolean;
        motivo_valor_cero: string | null;
        sede_id: string;
        doctora_id: string;
        paciente_id: string;
        fecha: string;
        remision_especialidad: string | null;
        comprobante_datafono_url: string | null;
        se_entrego_presupuesto: boolean;
        se_recomendo_sedacion: boolean;
        es_primera_vez: boolean;
        se_mando_radiografia: boolean;
        pacientes: { nombre: string };
      } | null;
      setPacienteNombre(visita?.pacientes?.nombre ?? "");
      setTratamiento(visita?.tratamiento ?? "");
      // Atenciones anteriores a la lista de motivos: lo que escribieron queda
      // como aclaración, para no perderlo.
      if (visita?.motivos_cita && visita.motivos_cita.length > 0) {
        setMotivos(visita.motivos_cita);
        setDetalleTratamiento(visita.tratamiento_detalle ?? "");
      } else {
        setDetalleTratamiento(visita?.tratamiento ?? "");
      }
      setProximaCita(visita?.proxima_cita ?? "");
      setObservacion(visita?.observacion ?? "");
      setAlertaSaldoFavor(visita?.alerta_saldo_favor ?? false);
      setSeEntregoPresupuesto(visita?.se_entrego_presupuesto ?? false);
      setSeRecomendoSedacion(visita?.se_recomendo_sedacion ?? false);
      setEsPrimeraVez(visita?.es_primera_vez ?? false);
      setSeMandoRadiografia(visita?.se_mando_radiografia ?? false);
      if (visita?.motivo_valor_cero) {
        setNoPaga(true);
        setMotivoNoPaga(visita.motivo_valor_cero);
      }
      if (visita?.remision_especialidad) {
        setRemitido(true);
        setRemisionEspecialidad(visita.remision_especialidad);
      }
      if (visita?.comprobante_datafono_url) {
        setComprobanteDatafono(true);
        setComprobanteDatafonoUrlExistente(visita.comprobante_datafono_url);
      }
      if (visita) {
        setVisitaDatos({
          sede_id: visita.sede_id,
          doctora_id: visita.doctora_id,
          paciente_id: visita.paciente_id,
          fecha: visita.fecha,
        });
      }
      const { data: cargosExistentes } = await supabase.from("cargos").select("id, categoria, concepto, valor").eq("visita_id", visitaId);
      for (const c of (cargosExistentes as { id: string; categoria: string; concepto: string; valor: number }[]) ?? []) {
        if (c.categoria === "procedimiento") {
          setCargoId(c.id);
          setValor(String(c.valor));
        } else if (c.categoria === "rx") {
          setRxTomada(true);
          setCargoRxId(c.id);
        } else if (c.categoria === "concepto_administrativo" && c.concepto === "Botón de tracción") {
          setBotonTraccion(true);
          setCargoBotonId(c.id);
        }
      }
      if (visita?.paciente_id) {
        const { data: entrega } = await supabase
          .from("entregas_boton")
          .select("id, con_cadeneta")
          .eq("paciente_id", visita.paciente_id)
          .eq("fecha", visita.fecha)
          .maybeSingle();
        if (entrega) {
          setEntregaBotonId(entrega.id);
          setBotonConCadeneta(entrega.con_cadeneta);
        }
      }
      const { data: insumosExistentes } = await supabase.from("insumos_consulta").select("id, tipo").eq("visita_id", visitaId);
      const insumosMap: Record<string, boolean> = {};
      const insumoIdsMap: Record<string, string> = {};
      for (const i of (insumosExistentes as { id: string; tipo: string }[]) ?? []) {
        insumosMap[i.tipo] = true;
        insumoIdsMap[i.tipo] = i.id;
      }
      setInsumos(insumosMap);
      setInsumoIds(insumoIdsMap);
      const { data: inter } = await supabase
        .from("interconsultas")
        .select("id, especialidad")
        .eq("visita_id", visitaId)
        .maybeSingle();
      if (inter) {
        setInterconsulta(true);
        setInterconsultaId(inter.id);
        setInterconsultaEspecialidad(inter.especialidad);
      }
      const { data: remision } = await supabase
        .from("remisiones")
        .select("id, especialidad")
        .eq("visita_id", visitaId)
        .maybeSingle();
      if (remision) {
        setRemisionId(remision.id);
      }
      const { data: preciosData } = await supabase.from("precios_config").select("clave, valor");
      const preciosMap: Record<string, number> = {};
      (preciosData ?? []).forEach((p) => (preciosMap[p.clave] = Number(p.valor)));
      setPrecios(preciosMap);
      await cargarLabOrdenes();
      const { data: labs } = await supabase.from("laboratorios").select("*").eq("activo", true);
      setLaboratorios((labs as Laboratorio[]) ?? []);
      if (labs && labs.length > 0) setLaboratorioId(labs[0].id);
      setCargando(false);
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [visitaId]);

  async function quitarLabOrden(id: string) {
    if (!window.confirm("¿Quitar este envío a laboratorio? Esta acción no se puede deshacer.")) return;
    const { error: errorLab } = await supabase.from("lab_ordenes").delete().eq("id", id);
    if (errorLab) {
      setError(errorLab.message);
      return;
    }
    cargarLabOrdenes();
  }

  async function agregarLabOrden() {
    if (!visitaDatos || !laboratorioId) return;
    setGuardandoLab(true);
    setError(null);
    const { error: errorLab } = await supabase.from("lab_ordenes").insert({
      visita_id: visitaId,
      sede_id: visitaDatos.sede_id,
      doctora_id: visitaDatos.doctora_id,
      paciente_id: visitaDatos.paciente_id,
      laboratorio_id: laboratorioId,
      tipo_servicio: tipoServicio,
      estado: "enviado",
      fecha_envio: visitaDatos.fecha,
      incluye_aparato: envioAparato,
      incluye_modelo_superior: envioModeloSuperior,
      incluye_modelo_inferior: envioModeloInferior,
      incluye_registro_mordida: envioRegistroMordida,
    });
    setGuardandoLab(false);
    if (errorLab) {
      setError(errorLab.message);
      return;
    }
    setAgregarLab(false);
    setEnvioAparato(false);
    setEnvioModeloSuperior(false);
    setEnvioModeloInferior(false);
    setEnvioRegistroMordida(false);
    cargarLabOrdenes();
  }

  async function guardar() {
    if (comprobanteDatafono && !archivoDatafono && !comprobanteDatafonoUrlExistente) {
      setError('Marcaste "Comprobante de datáfono" pero falta adjuntar el archivo.');
      return;
    }
    if (noPaga && !motivoNoPaga.trim()) {
      setError('Marcaste "El paciente no paga" — escribe el motivo.');
      return;
    }
    setGuardando(true);
    setError(null);

    let comprobanteDatafonoUrl: string | null = comprobanteDatafono ? comprobanteDatafonoUrlExistente : null;
    if (comprobanteDatafono && archivoDatafono && visitaDatos) {
      const path = `${visitaDatos.sede_id}/datafono-${visitaId}-${archivoDatafono.name}`;
      const { error: errorSubida } = await supabase.storage.from("comprobantes").upload(path, archivoDatafono, { upsert: true });
      if (errorSubida) {
        setGuardando(false);
        setError(`No se pudo subir el comprobante de datáfono: ${errorSubida.message}`);
        return;
      }
      comprobanteDatafonoUrl = path;
    }

    const { error: errorVisita } = await supabase
      .from("visitas")
      .update({
        tratamiento,
        motivos_cita: motivos,
        tratamiento_detalle: detalleTratamiento.trim() || null,
        proxima_cita: proximaCita.trim() || null,
        observacion: observacion.trim() || null,
        alerta_saldo_favor: alertaSaldoFavor,
        motivo_valor_cero: noPaga ? motivoNoPaga.trim() : null,
        remision_especialidad: remitido ? remisionEspecialidad.trim() || null : null,
        comprobante_datafono_url: comprobanteDatafonoUrl,
        se_entrego_presupuesto: seEntregoPresupuesto,
        se_recomendo_sedacion: seRecomendoSedacion,
        es_primera_vez: esPrimeraVez,
        se_mando_radiografia: seMandoRadiografia,
        updated_at: new Date().toISOString(),
      })
      .eq("id", visitaId);
    if (errorVisita) {
      setGuardando(false);
      setError(errorVisita.message);
      return;
    }

    // Procedimiento (tratamiento/valor) — actualiza el cargo si ya existe,
    // lo crea si se le está poniendo valor por primera vez. Si ahora el
    // paciente "no paga", se borra el cargo del procedimiento (solo si
    // Recepción todavía no le registró pagos).
    if (noPaga && cargoId) {
      const { count } = await supabase.from("cargo_pagos").select("id", { count: "exact", head: true }).eq("cargo_id", cargoId);
      if ((count ?? 0) > 0) {
        setGuardando(false);
        setError("Este procedimiento ya tiene pagos registrados en Recepción — pídele a Recepción que los corrija antes de marcarlo como \"no paga\".");
        return;
      }
      const { error: errorCargo } = await supabase.from("cargos").delete().eq("id", cargoId);
      if (errorCargo) {
        setGuardando(false);
        setError(errorCargo.message);
        return;
      }
      setCargoId(null);
    } else if (noPaga) {
      // Nada que hacer: no hay cargo de procedimiento y no se crea.
    } else if (cargoId) {
      const { error: errorCargo } = await supabase
        .from("cargos")
        .update({ concepto: tratamiento || "Procedimiento", valor: Number(valor) || 0 })
        .eq("id", cargoId);
      if (errorCargo) {
        setGuardando(false);
        setError(errorCargo.message);
        return;
      }
    } else if (Number(valor) > 0) {
      const { error: errorCargo } = await supabase.from("cargos").insert({
        visita_id: visitaId,
        categoria: "procedimiento",
        concepto: tratamiento || "Procedimiento",
        valor: Number(valor),
        registrado_en: "consultorio",
      });
      if (errorCargo) {
        setGuardando(false);
        setError(errorCargo.message);
        return;
      }
    }

    // RX — inserta si se marcó y no existía, borra si se desmarcó.
    if (rxTomada && !cargoRxId) {
      const { error: errorRx } = await supabase.from("cargos").insert({
        visita_id: visitaId,
        categoria: "rx",
        concepto: "RX",
        valor: precios["rx"] ?? 0,
        registrado_en: "consultorio",
      });
      if (errorRx) {
        setGuardando(false);
        setError(errorRx.message);
        return;
      }
    } else if (!rxTomada && cargoRxId) {
      const { error: errorRx } = await supabase.from("cargos").delete().eq("id", cargoRxId);
      if (errorRx) {
        setGuardando(false);
        setError(errorRx.message);
        return;
      }
    }

    // Botón de tracción — cargo e inventario (entregas_boton) se reconcilian
    // por separado, porque uno puede faltar sin que falte el otro.
    if (botonTraccion && !cargoBotonId) {
      const { error: errorCargoBoton } = await supabase.from("cargos").insert({
        visita_id: visitaId,
        categoria: "concepto_administrativo",
        concepto: "Botón de tracción",
        valor: precios["boton_traccion"] ?? 0,
        registrado_en: "consultorio",
      });
      if (errorCargoBoton) {
        setGuardando(false);
        setError(errorCargoBoton.message);
        return;
      }
    } else if (!botonTraccion && cargoBotonId) {
      const { error: errorCargoBoton } = await supabase.from("cargos").delete().eq("id", cargoBotonId);
      if (errorCargoBoton) {
        setGuardando(false);
        setError(errorCargoBoton.message);
        return;
      }
    }
    if (botonTraccion && !entregaBotonId && visitaDatos) {
      const { error: errorEntregaBoton } = await supabase.from("entregas_boton").insert({
        sede_id: visitaDatos.sede_id,
        paciente_id: visitaDatos.paciente_id,
        doctora_id: visitaDatos.doctora_id,
        fecha: visitaDatos.fecha,
        con_cadeneta: botonConCadeneta,
      });
      if (errorEntregaBoton) {
        setGuardando(false);
        setError(errorEntregaBoton.message);
        return;
      }
    } else if (!botonTraccion && entregaBotonId) {
      await supabase.from("entregas_boton").delete().eq("id", entregaBotonId);
    } else if (botonTraccion && entregaBotonId) {
      await supabase.from("entregas_boton").update({ con_cadeneta: botonConCadeneta }).eq("id", entregaBotonId);
    }

    // Insumos de aparatología entregados — mismo patrón: inserta lo nuevo,
    // borra lo que se desmarcó.
    for (const t of TIPOS_INSUMO_CONSULTA) {
      const marcado = !!insumos[t.value];
      const existenteId = insumoIds[t.value];
      if (marcado && !existenteId) {
        const { error: errorInsumo } = await supabase
          .from("insumos_consulta")
          .insert({ visita_id: visitaId, tipo: t.value, valor_costo: precios[t.value] ?? 0 });
        if (errorInsumo) {
          setGuardando(false);
          setError(errorInsumo.message);
          return;
        }
      } else if (!marcado && existenteId) {
        const { error: errorInsumo } = await supabase.from("insumos_consulta").delete().eq("id", existenteId);
        if (errorInsumo) {
          setGuardando(false);
          setError(errorInsumo.message);
          return;
        }
      }
    }

    // Interconsulta — no se borra una vez creada desde acá (puede ya tener
    // seguimiento hecho en Recepción); solo se crea si no existía, o se le
    // corrige la especialidad si se equivocaron al escribirla.
    if (interconsulta && interconsultaEspecialidad.trim() && !interconsultaId && visitaDatos) {
      const { error: errorInter } = await supabase.from("interconsultas").insert({
        visita_id: visitaId,
        sede_id: visitaDatos.sede_id,
        paciente_id: visitaDatos.paciente_id,
        doctora_id: visitaDatos.doctora_id,
        especialidad: interconsultaEspecialidad.trim(),
        fecha: visitaDatos.fecha,
      });
      if (errorInter) {
        setGuardando(false);
        setError(errorInter.message);
        return;
      }
    } else if (interconsultaId && interconsultaEspecialidad.trim()) {
      await supabase.from("interconsultas").update({ especialidad: interconsultaEspecialidad.trim() }).eq("id", interconsultaId);
    }

    // Remisión — mismo criterio que interconsulta: no se borra una vez
    // creada (Recepción puede ya tener seguimiento hecho), solo se crea si
    // no existía o se corrige la especialidad.
    if (remitido && remisionEspecialidad.trim() && !remisionId && visitaDatos) {
      const { error: errorRemision } = await supabase.from("remisiones").insert({
        visita_id: visitaId,
        sede_id: visitaDatos.sede_id,
        paciente_id: visitaDatos.paciente_id,
        doctora_id: visitaDatos.doctora_id,
        especialidad: remisionEspecialidad.trim(),
        fecha: visitaDatos.fecha,
      });
      if (errorRemision) {
        setGuardando(false);
        setError(errorRemision.message);
        return;
      }
    } else if (remisionId && remisionEspecialidad.trim()) {
      await supabase.from("remisiones").update({ especialidad: remisionEspecialidad.trim() }).eq("id", remisionId);
    }

    setGuardando(false);
    onGuardado();
  }

  return (
    <div className="fixed inset-0 bg-black/40 flex items-center justify-center p-4 z-20">
      <div className="bg-white rounded-xl max-w-lg w-full max-h-[90vh] overflow-y-auto p-5 space-y-4">
        <div className="flex items-center justify-between">
          <h3 className="font-semibold text-tinta">Corregir — {pacienteNombre}</h3>
          <button onClick={onClose}>
            <X size={18} />
          </button>
        </div>
        {cargando ? (
          <p className="text-sm text-gray-400">Cargando…</p>
        ) : (
          <>
            <SelectorTratamiento
              motivos={motivos}
              setMotivos={(m) => {
                setMotivos(m);
                if (m.includes(MOTIVO_PRIMERA_VEZ) && !motivos.includes(MOTIVO_PRIMERA_VEZ)) setEsPrimeraVez(true);
              }}
              detalle={detalleTratamiento}
              setDetalle={setDetalleTratamiento}
            />
            <CamposNoPaga noPaga={noPaga} setNoPaga={setNoPaga} motivo={motivoNoPaga} setMotivo={setMotivoNoPaga} />
            {!noPaga && (
              <div>
                <label className="block text-sm font-medium mb-1">Valor de venta</label>
                <input
                  type="number"
                  value={valor}
                  onChange={(e) => setValor(e.target.value)}
                  className="w-full rounded-lg border border-gray-300 px-3 py-2 text-sm"
                />
              </div>
            )}
            <div>
              <label className="block text-sm font-medium mb-1">Próxima cita</label>
              <input
                value={proximaCita}
                onChange={(e) => setProximaCita(e.target.value)}
                placeholder="Ej: en 3 semanas para ajuste, o 15 de agosto"
                className="w-full rounded-lg border border-gray-300 px-3 py-2 text-sm"
              />
            </div>
            <div className="rounded-lg bg-sky-50 border border-sky-200 p-3 space-y-2">
              <label className="block text-sm font-medium mb-1 text-sky-800">Observación (opcional)</label>
              <input
                value={observacion}
                onChange={(e) => setObservacion(e.target.value)}
                placeholder="Ej: el paciente debe dejar saldo a favor de $50.000"
                className="w-full rounded-lg border border-sky-200 px-3 py-2 text-sm"
              />
              <label className="flex items-center gap-2 text-sm text-sky-800">
                <input type="checkbox" checked={alertaSaldoFavor} onChange={(e) => setAlertaSaldoFavor(e.target.checked)} />
                El paciente debe dejar saldo a favor
              </label>
              <p className="text-xs text-sky-600">
                Si la marcas, en Recepción va a aparecer un aviso grande en rojo al cobrar, para que no se les pase.
              </p>
            </div>

            <div className="rounded-lg border border-gray-200 p-3 space-y-2.5">
              <p className="text-sm font-semibold text-tinta">Otros cobros</p>
              <label className="flex items-center gap-2 text-sm">
                <input type="checkbox" checked={rxTomada} onChange={(e) => setRxTomada(e.target.checked)} />
                RX periapical {precios["rx"] ? `(${fmtCOP(precios["rx"])})` : ""}
              </label>
              <div>
                <label className="flex items-center gap-2 text-sm">
                  <input type="checkbox" checked={botonTraccion} onChange={(e) => setBotonTraccion(e.target.checked)} />
                  Botón de tracción {precios["boton_traccion"] ? `(${fmtCOP(precios["boton_traccion"])})` : ""}
                </label>
                {botonTraccion && (
                  <label className="flex items-center gap-2 text-sm mt-1.5 ml-6 text-gray-500">
                    <input type="checkbox" checked={botonConCadeneta} onChange={(e) => setBotonConCadeneta(e.target.checked)} />
                    Con cadeneta
                  </label>
                )}
              </div>
            </div>

            {visitaDatos?.sede_id === SEDE_LAS_AMERICAS_ID && (
              <div>
                <label className="flex items-center gap-2 text-sm mb-2">
                  <input
                    type="checkbox"
                    checked={comprobanteDatafono}
                    onChange={(e) => {
                      setComprobanteDatafono(e.target.checked);
                      if (!e.target.checked) {
                        setArchivoDatafono(null);
                        setComprobanteDatafonoUrlExistente(null);
                      }
                    }}
                  />
                  Comprobante de datáfono {comprobanteDatafonoUrlExistente && !archivoDatafono ? "(ya adjunto)" : ""}
                </label>
                {comprobanteDatafono && (
                  <label className="flex items-center gap-1.5 text-xs font-medium px-3 py-1.5 rounded-lg bg-[var(--acento)] text-white cursor-pointer w-fit">
                    <Paperclip size={14} />
                    {archivoDatafono ? archivoDatafono.name : "Adjuntar/reemplazar comprobante"}
                    <input
                      type="file"
                      accept="image/*,.pdf"
                      className="hidden"
                      onChange={(e) => setArchivoDatafono(e.target.files?.[0] ?? null)}
                    />
                  </label>
                )}
              </div>
            )}

            <div className="rounded-lg border border-gray-200 p-3 space-y-2.5">
              <p className="text-sm font-semibold text-tinta">Remisiones e interconsultas</p>
              <div>
                <label className="flex items-center gap-2 text-sm mb-2">
                  <input type="checkbox" checked={remitido} onChange={(e) => setRemitido(e.target.checked)} />
                  Remisión a otra especialidad
                </label>
                {remitido && (
                  <input
                    value={remisionEspecialidad}
                    onChange={(e) => setRemisionEspecialidad(e.target.value)}
                    placeholder="Ej: Endodoncia, Ortodoncia interceptiva…"
                    className="w-full rounded-lg border border-gray-300 px-3 py-2 text-sm"
                  />
                )}
              </div>

              {interconsultaId ? (
                <p className="text-sm">
                  <span className="font-medium">Interconsulta:</span>{" "}
                  <input
                    value={interconsultaEspecialidad}
                    onChange={(e) => setInterconsultaEspecialidad(e.target.value)}
                    className="rounded-lg border border-gray-300 px-2 py-1 text-sm mt-1 w-full"
                  />
                  <span className="block text-xs text-gray-400 mt-1">
                    Ya está creada y se gestiona desde Recepción — acá solo se puede corregir cómo quedó escrita la
                    especialidad.
                  </span>
                </p>
              ) : (
                <>
                  <label className="flex items-center gap-2 text-sm mb-2">
                    <input type="checkbox" checked={interconsulta} onChange={(e) => setInterconsulta(e.target.checked)} />
                    Interconsulta con otra especialidad
                  </label>
                  {interconsulta && (
                    <input
                      value={interconsultaEspecialidad}
                      onChange={(e) => setInterconsultaEspecialidad(e.target.value)}
                      placeholder="Especialidad a la que se remite"
                      className="w-full rounded-lg border border-gray-300 px-3 py-2 text-sm"
                    />
                  )}
                  <p className="text-xs text-gray-400 mt-1">
                    Queda registrada en Recepción para hacerle seguimiento hasta que llegue la respuesta.
                  </p>
                </>
              )}
            </div>

            <div>
              <p className="text-sm font-medium mb-1">Insumos de aparatología entregados</p>
              <div className="flex flex-col gap-1.5">
                {TIPOS_INSUMO_CONSULTA.map((t) => (
                  <label key={t.value} className="flex items-center gap-2 text-sm">
                    <input
                      type="checkbox"
                      checked={!!insumos[t.value]}
                      onChange={(e) => setInsumos((prev) => ({ ...prev, [t.value]: e.target.checked }))}
                    />
                    {t.label} {precios[t.value] ? `(${fmtCOP(precios[t.value])})` : ""}
                  </label>
                ))}
              </div>
            </div>

            <div className="rounded-lg border-2 border-indigo-200 bg-indigo-50/50 p-3">
              <p className="text-sm font-semibold text-indigo-800 mb-2">Laboratorio</p>
              {labOrdenes.length > 0 && (
                <div className="space-y-1 mb-2">
                  {labOrdenes.map((o) => (
                    <div key={o.id} className="flex items-center justify-between rounded-md bg-gray-50 px-2 py-1.5 text-sm">
                      <span>
                        {o.laboratorioNombre} · {TIPOS_SERVICIO_LAB.find((t) => t.value === o.tipoServicio)?.label ?? o.tipoServicio}
                      </span>
                      <button onClick={() => quitarLabOrden(o.id)} title="Quitar este envío">
                        <X size={14} className="text-gray-400" />
                      </button>
                    </div>
                  ))}
                </div>
              )}
              {agregarLab ? (
                <div className="space-y-1.5">
                  <div className="flex gap-2 flex-wrap items-center">
                    <select
                      value={laboratorioId}
                      onChange={(e) => setLaboratorioId(e.target.value)}
                      className="flex-1 min-w-[120px] rounded-md border border-gray-300 px-2 py-1 text-sm"
                    >
                      {laboratorios.map((l) => (
                        <option key={l.id} value={l.id}>
                          {l.nombre}
                        </option>
                      ))}
                    </select>
                    <select
                      value={tipoServicio}
                      onChange={(e) => setTipoServicio(e.target.value)}
                      className="flex-1 min-w-[120px] rounded-md border border-gray-300 px-2 py-1 text-sm"
                    >
                      {TIPOS_SERVICIO_LAB.map((t) => (
                        <option key={t.value} value={t.value}>
                          {t.label}
                        </option>
                      ))}
                    </select>
                    <button
                      onClick={agregarLabOrden}
                      disabled={guardandoLab}
                      className="rounded-md bg-gray-100 px-3 py-1 text-sm font-medium disabled:opacity-40"
                    >
                      {guardandoLab ? "…" : "Agregar"}
                    </button>
                  </div>
                  <div className="flex flex-wrap gap-x-3 gap-y-1">
                    <label className="flex items-center gap-1.5 text-xs text-gray-600">
                      <input type="checkbox" checked={envioAparato} onChange={(e) => setEnvioAparato(e.target.checked)} />
                      Aparato
                    </label>
                    {!(envioModeloSuperior && envioModeloInferior) && (
                      <>
                        <label className="flex items-center gap-1.5 text-xs text-gray-600">
                          <input type="checkbox" checked={envioModeloSuperior} onChange={(e) => setEnvioModeloSuperior(e.target.checked)} />
                          Modelo superior
                        </label>
                        <label className="flex items-center gap-1.5 text-xs text-gray-600">
                          <input type="checkbox" checked={envioModeloInferior} onChange={(e) => setEnvioModeloInferior(e.target.checked)} />
                          Modelo inferior
                        </label>
                      </>
                    )}
                    <label className="flex items-center gap-1.5 text-xs text-gray-600">
                      <input type="checkbox" checked={envioRegistroMordida} onChange={(e) => setEnvioRegistroMordida(e.target.checked)} />
                      Registro de mordida
                    </label>
                    <label className="flex items-center gap-1.5 text-xs text-gray-600">
                      <input
                        type="checkbox"
                        checked={envioModeloSuperior && envioModeloInferior}
                        onChange={(e) => {
                          setEnvioModeloSuperior(e.target.checked);
                          setEnvioModeloInferior(e.target.checked);
                        }}
                      />
                      Ambos modelos
                    </label>
                  </div>
                </div>
              ) : (
                <button onClick={() => setAgregarLab(true)} className="flex items-center gap-1 text-sm font-medium text-[var(--acento)]">
                  <Plus size={14} /> Se me olvidó enviarlo
                </button>
              )}
            </div>

            <div className="rounded-lg border border-gray-200 p-3 space-y-1.5">
              <p className="text-sm font-semibold text-tinta mb-1">Servicio al cliente</p>
              <label className="flex items-center gap-2 text-sm">
                <input
                  type="checkbox"
                  checked={seEntregoPresupuesto}
                  onChange={(e) => setSeEntregoPresupuesto(e.target.checked)}
                />
                Se le entregó presupuesto
              </label>
              <label className="flex items-center gap-2 text-sm">
                <input type="checkbox" checked={seRecomendoSedacion} onChange={(e) => setSeRecomendoSedacion(e.target.checked)} />
                Se le recomendó sedación
              </label>
              <label className="flex items-center gap-2 text-sm">
                <input type="checkbox" checked={esPrimeraVez} onChange={(e) => setEsPrimeraVez(e.target.checked)} />
                Es primera vez
              </label>
              <label className="flex items-center gap-2 text-sm">
                <input type="checkbox" checked={seMandoRadiografia} onChange={(e) => setSeMandoRadiografia(e.target.checked)} />
                Se le mandó radiografía
              </label>
            </div>

            {error && <p className="text-sm text-red-600">{error}</p>}
            <button
              onClick={guardar}
              disabled={guardando}
              className="w-full rounded-lg bg-[var(--acento)] text-white py-2.5 text-sm font-medium disabled:opacity-40"
            >
              {guardando ? "Guardando…" : "Guardar corrección"}
            </button>
          </>
        )}
      </div>
    </div>
  );
}

/** Check "El paciente no paga" + motivo — reemplaza el valor de venta. */
function CamposNoPaga({
  noPaga,
  setNoPaga,
  motivo,
  setMotivo,
}: {
  noPaga: boolean;
  setNoPaga: (v: boolean) => void;
  motivo: string;
  setMotivo: (v: string) => void;
}) {
  return (
    <div className={noPaga ? "rounded-lg bg-amber-50 border border-amber-300 p-3 space-y-2" : ""}>
      <label className="flex items-center gap-2 text-sm font-medium">
        <input type="checkbox" checked={noPaga} onChange={(e) => setNoPaga(e.target.checked)} />
        El paciente no paga
      </label>
      {noPaga && (
        <>
          <input
            value={motivo}
            onChange={(e) => setMotivo(e.target.value)}
            placeholder="Motivo — ej: control incluido en el tratamiento, garantía"
            className="w-full rounded-lg border border-amber-300 px-3 py-2 text-sm bg-white"
          />
          <p className="text-xs text-amber-700">En Recepción va a salir "NO PAGA" con este motivo al programar la próxima cita.</p>
        </>
      )}
    </div>
  );
}

/** Tratamiento en dos fases: motivo(s) de la cita de una lista cerrada +
 *  una aclaración libre. Los procedimientos con seguimiento alimentan la
 *  lista "Seguimiento de procedimientos" de Servicio al cliente. */
function SelectorTratamiento({
  motivos,
  setMotivos,
  detalle,
  setDetalle,
}: {
  motivos: string[];
  setMotivos: (m: string[]) => void;
  detalle: string;
  setDetalle: (v: string) => void;
}) {
  const disponibles = MOTIVOS_CITA.filter((m) => !motivos.includes(m));
  const conSeguimiento = motivos.filter((m) => MOTIVOS_CON_SEGUIMIENTO.includes(m));
  return (
    <div className="space-y-2">
      <label className="block text-sm font-medium">Tratamiento — motivo de la cita</label>
      {motivos.length > 0 && (
        <div className="flex flex-wrap gap-1.5">
          {motivos.map((m) => (
            <span
              key={m}
              className="inline-flex items-center gap-1 rounded-full bg-[var(--acento)]/10 text-[var(--acento)] px-2.5 py-1 text-xs font-medium"
            >
              {m}
              <button type="button" onClick={() => setMotivos(motivos.filter((x) => x !== m))} aria-label={`Quitar ${m}`}>
                <X size={12} />
              </button>
            </span>
          ))}
        </div>
      )}
      <select
        value=""
        onChange={(e) => e.target.value && setMotivos([...motivos, e.target.value])}
        className="w-full rounded-lg border border-gray-300 px-3 py-2 text-sm bg-white"
      >
        <option value="">{motivos.length === 0 ? "Elige el motivo…" : "+ Agregar otro motivo…"}</option>
        {disponibles.map((m) => (
          <option key={m} value={m}>
            {m}
          </option>
        ))}
      </select>
      <input
        value={detalle}
        onChange={(e) => setDetalle(e.target.value)}
        placeholder="Aclaración (opcional) — ej: resina diente 55"
        className="w-full rounded-lg border border-gray-300 px-3 py-2 text-sm"
      />
      {conSeguimiento.length > 0 && (
        <p className="text-xs text-gray-500">
          Servicio al cliente le hará seguimiento post-tratamiento ({conSeguimiento.join(", ")}).
        </p>
      )}
    </div>
  );
}
