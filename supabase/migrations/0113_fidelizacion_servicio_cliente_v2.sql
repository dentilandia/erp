-- Ajustes al módulo de Servicio al cliente (Fidelización) pedidos por Tomás:
--
-- 1) En "Seguimiento de procedimientos" se agregan dos calificaciones nuevas
--    al registrar el contacto: cómo le fue al paciente con el tratamiento y
--    cómo califica el servicio recibido (bien/mal/regular) — hoy no existe
--    ningún campo para esto, es nuevo.
-- 2) Presupuesto/Sedación/Radiografía: hoy el caso se crea apenas Consultorio
--    marca esa opción, sin importar si el paciente agendó su próxima cita en
--    el cobro de Recepción. Ahora solo debe crearse (y solo debe seguir
--    vivo) cuando Recepción marcó "el paciente no agendó su próxima cita" —
--    si sí agendó, no hace falta llamarlo. Primera vez y Seguimiento de
--    procedimientos NO cambian: siguen aplicando a todos los pacientes.
-- 3) Un caso "Agendó cita" cuyo paciente no asiste hoy se reabre solo y
--    vuelve a la fila activa de llamadas (estado 'en_proceso') — eso mezcla
--    inasistencias con casos nuevos. Ahora cae en un estado nuevo y aparte,
--    "No asistió", que no alimenta las demás listas (no se reabre solo; si
--    el paciente de verdad vuelve a aparecer por el consultorio, el sistema
--    lo detecta igual y lo cierra como "Agendó cita" con su fecha real).
--    También se agrega un estado "Descartado" con motivo (ej. paciente que
--    se fue del país), para sacar casos que ya no aplican sin borrarlos.
-- 4) El borrador de "lo que llevas marcado" en el formulario de contacto
--    vivía solo en localStorage del navegador (por sede, no por persona) —
--    se perdía si cambiaban de equipo o se les borraba el caché. Ahora cada
--    caso guarda su propio borrador en la base de datos.

alter table fidelizacion_seguimientos
  add column if not exists seguimiento_tratamiento text,
  add column if not exists calificacion_servicio text;

alter table fidelizacion_seguimientos
  add constraint fidelizacion_seguimientos_seguimiento_tratamiento_check
  check (seguimiento_tratamiento is null or seguimiento_tratamiento in ('bien', 'mal', 'regular'));

alter table fidelizacion_seguimientos
  add constraint fidelizacion_seguimientos_calificacion_servicio_check
  check (calificacion_servicio is null or calificacion_servicio in ('bien', 'mal', 'regular'));

alter table fidelizacion_casos
  add column if not exists motivo_descarte text,
  add column if not exists borrador jsonb;

alter table fidelizacion_casos drop constraint fidelizacion_casos_estado_check;
alter table fidelizacion_casos add constraint fidelizacion_casos_estado_check
  check (estado in (
    'pendiente', 'en_proceso', 'agendo_cita', 'no_interesa', 'seguimiento_realizado',
    'seguimiento_en_consulta', 'no_contesto', 'no_asistio', 'descartado'
  ));

-- Recrear el trigger para que también reaccione cuando Recepción marca/corrige
-- "no agendó su próxima cita" en el cobro (antes esa columna no estaba en la
-- lista de columnas que disparan el trigger, así que ese cambio pasaba
-- desapercibido para fidelización).
drop trigger if exists trg_fidelizacion_sincronizar_visita on visitas;

create or replace function fn_fidelizacion_sincronizar_visita()
returns trigger language plpgsql security definer set search_path = public as $$
declare
  v_tipos text[] := '{}';
  v_tipo text;
  v_motivos_seg text[];
  v_detalle text;
  v_detalle_seg text;
begin
  if coalesce(new.es_venta_producto, false) then
    return new;
  end if;

  -- Presupuesto/Sedación/Radiografía: solo si el paciente NO agendó su
  -- próxima cita en el cobro — si ya agendó, no hace falta llamarlo.
  if coalesce(new.no_agendo_proxima_cita, false) then
    if new.se_recomendo_sedacion then
      v_tipos := array_append(v_tipos, 'sedacion');
    elsif new.se_entrego_presupuesto then
      v_tipos := array_append(v_tipos, 'presupuesto');
    end if;
    if new.se_mando_radiografia then v_tipos := array_append(v_tipos, 'radiografia'); end if;
  end if;

  -- Primera vez y Seguimiento de procedimientos: siempre, sin importar si
  -- agendó o no su próxima cita.
  if new.es_primera_vez then v_tipos := array_append(v_tipos, 'primera_vez'); end if;

  select coalesce(array_agg(m), '{}') into v_motivos_seg
  from unnest(coalesce(new.motivos_cita, '{}')) m
  where m = any (fn_motivos_con_seguimiento());
  if cardinality(v_motivos_seg) > 0 then
    v_tipos := array_append(v_tipos, 'seguimiento_procedimiento');
  end if;

  v_detalle := nullif(trim(coalesce(new.tratamiento, '')), '');
  v_detalle_seg := array_to_string(v_motivos_seg, ', ')
    || coalesce(' — ' || nullif(trim(coalesce(new.tratamiento_detalle, '')), ''), '');

  foreach v_tipo in array v_tipos loop
    insert into fidelizacion_casos (tipo, visita_id, paciente_id, sede_id, doctora_id, fecha_atencion, fecha_limite, detalle)
    values (v_tipo, new.id, new.paciente_id, new.sede_id, new.doctora_id, new.fecha,
            new.fecha + fn_fidelizacion_plazo_dias(v_tipo),
            case when v_tipo = 'seguimiento_procedimiento' then v_detalle_seg else v_detalle end)
    on conflict (visita_id, tipo) do update
      set doctora_id = excluded.doctora_id,
          sede_id = excluded.sede_id,
          fecha_atencion = excluded.fecha_atencion,
          fecha_limite = case when fidelizacion_casos.reabierto_desde is null then excluded.fecha_limite else fidelizacion_casos.fecha_limite end,
          detalle = excluded.detalle;
  end loop;

  -- Si ya no aplica a ningún tipo (ej. corrigieron a "sí agendó" después de
  -- haber marcado que no), se quita el caso que se había creado de más —
  -- salvo que ya tenga algún contacto registrado, para no perder historial.
  delete from fidelizacion_casos c
  where c.visita_id = new.id
    and not (c.tipo = any (v_tipos))
    and not exists (select 1 from fidelizacion_seguimientos s where s.caso_id = c.id);

  return new;
end;
$$;

create trigger trg_fidelizacion_sincronizar_visita
  after insert or update of se_entrego_presupuesto, se_recomendo_sedacion, es_primera_vez, se_mando_radiografia,
    motivos_cita, tratamiento, tratamiento_detalle, doctora_id, fecha, sede_id, no_agendo_proxima_cita
  on visitas for each row execute function fn_fidelizacion_sincronizar_visita();

-- No-show: en vez de reabrir solo hacia la fila activa, cae en un estado
-- aparte que no vuelve a alimentar las demás listas.
create or replace function fn_reabrir_inasistencias()
returns void language plpgsql security definer set search_path = public as $$
declare
  v_hoy date := (now() at time zone 'America/Bogota')::date;
begin
  update recuperacion_pacientes r
  set asistio_fecha = (
    select min(v.fecha) from visitas v join pacientes p on p.id = v.paciente_id
    where fn_normalizar_nombre(p.nombre) = fn_normalizar_nombre(r.nombre)
      and v.fecha >= coalesce((r.cerrado_en at time zone 'America/Bogota')::date, r.fecha_cita)
      and not coalesce(v.es_venta_producto, false)
  )
  where r.estado_recuperacion = 'recuperado' and r.paciente_id is null
    and r.fecha_cita is not null and r.fecha_cita < v_hoy and r.asistio_fecha is null;
  update recuperacion_pacientes r
  set estado_recuperacion = 'en_proceso',
      reabierto_desde = r.fecha_cita,
      inasistencias = r.inasistencias + 1
  where r.estado_recuperacion = 'recuperado'
    and r.fecha_cita is not null and r.fecha_cita < v_hoy
    and r.asistio_fecha is null
    and (r.paciente_id is not null
         or exists (select 1 from pacientes p where fn_normalizar_nombre(p.nombre) = fn_normalizar_nombre(r.nombre)));
  update fidelizacion_casos c
  set estado = 'no_asistio',
      reabierto_desde = c.fecha_cita,
      inasistencias = c.inasistencias + 1,
      proximo_contacto = null,
      cerrado_en = now(),
      cerrado_por = null,
      cerrado_por_nombre = null
  where c.estado = 'agendo_cita'
    and c.fecha_cita is not null and c.fecha_cita < v_hoy
    and c.asistio_fecha is null;
end;
$$;

-- Si un paciente que quedó en "No asistió" (o los estados viejos de
-- reapertura) de verdad vuelve a aparecer por el consultorio, se sigue
-- detectando y se cierra como "Agendó cita" con su fecha real de asistencia.
create or replace function fn_marcar_asistencia_recuperacion()
returns trigger language plpgsql security definer set search_path = public as $$
declare
  v_nombre text;
begin
  if coalesce(new.es_venta_producto, false) or new.paciente_id is null then
    return new;
  end if;
  begin
    select fn_normalizar_nombre(nombre) into v_nombre from pacientes where id = new.paciente_id;
    update recuperacion_pacientes r
    set paciente_id = new.paciente_id
    where r.paciente_id is null
      and fn_normalizar_nombre(r.nombre) = v_nombre
      and (select count(*) from pacientes p where fn_normalizar_nombre(p.nombre) = v_nombre) = 1;
    update recuperacion_pacientes r
    set asistio_fecha = new.fecha
    where r.paciente_id = new.paciente_id
      and r.estado_recuperacion = 'recuperado'
      and r.asistio_fecha is null
      and (r.cerrado_en is null or new.fecha >= (r.cerrado_en at time zone 'America/Bogota')::date);
    update recuperacion_pacientes r
    set estado_recuperacion = 'recuperado', asistio_fecha = new.fecha
    where r.paciente_id = new.paciente_id
      and r.estado_recuperacion in ('pendiente', 'en_proceso')
      and r.reabierto_desde is not null
      and new.fecha >= r.reabierto_desde;
    update fidelizacion_casos c
    set asistio_fecha = new.fecha
    where c.paciente_id = new.paciente_id
      and c.estado = 'agendo_cita'
      and c.asistio_fecha is null
      and new.fecha > c.fecha_atencion;
    update fidelizacion_casos c
    set estado = 'agendo_cita', asistio_fecha = new.fecha, cerrado_en = now()
    where c.paciente_id = new.paciente_id
      and c.estado in ('pendiente', 'en_proceso', 'no_asistio')
      and c.reabierto_desde is not null
      and new.fecha >= c.reabierto_desde;
  exception when others then
    raise warning 'fn_marcar_asistencia_recuperacion: %', sqlerrm;
  end;
  return new;
end;
$$;
