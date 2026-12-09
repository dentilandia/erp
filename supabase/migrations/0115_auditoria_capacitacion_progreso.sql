-- Auditoría de capacitacion_progreso: para poder ver los "baches" de cada
-- persona (cuánto tiempo pasa sin avanzar) y tener de dónde recuperar el
-- progreso si algo vuelve a borrarse por error (caso Julys Pacheco, 4 de
-- diciembre 2026 — no había ningún historial de esta tabla, así que no se
-- pudo reconstruir qué había hecho ni cuándo).
--
-- No se reutiliza fn_registrar_cambio() (la de cargos/cargo_pagos/visitas)
-- porque esa usa new.id/old.id como llave del registro, y esta tabla no
-- tiene una columna id propia — su llave es (perfil_id, modulo_key). Se usa
-- perfil_id como registro_id, que es justo lo que importa para ver el
-- historial de una persona.
--
-- Importante: el guardado de capacitación reenvía TODOS los módulos cada
-- vez que se guarda cualquier cosa (no solo el que cambió) — si se auditara
-- cada UPDATE tal cual, cada sesión "tocaría" todos los módulos ya
-- completados y taparía los baches reales. Por eso el UPDATE solo se
-- audita cuando algún valor de verdad cambió (status/score/intentos/etc.),
-- no cuando es un reenvío idéntico con solo un updated_at distinto.
create or replace function public.fn_registrar_cambio_capacitacion_progreso()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_usuario_id uuid := auth.uid();
  v_usuario_nombre text;
begin
  if tg_op = 'UPDATE' and
     old.status is not distinct from new.status and
     old.score is not distinct from new.score and
     old.best_score is not distinct from new.best_score and
     old.correct is not distinct from new.correct and
     old.total is not distinct from new.total and
     old.attempts is not distinct from new.attempts and
     old.first_try_passed is not distinct from new.first_try_passed
  then
    return new;
  end if;

  select nombre into v_usuario_nombre from perfiles where id = v_usuario_id;

  if tg_op = 'INSERT' then
    insert into cambios_auditoria (tabla, registro_id, operacion, valores_nuevos, usuario_id, usuario_nombre)
    values ('capacitacion_progreso', new.perfil_id, 'insert', to_jsonb(new), v_usuario_id, v_usuario_nombre);
    return new;
  elsif tg_op = 'UPDATE' then
    insert into cambios_auditoria (tabla, registro_id, operacion, valores_anteriores, valores_nuevos, usuario_id, usuario_nombre)
    values ('capacitacion_progreso', new.perfil_id, 'update', to_jsonb(old), to_jsonb(new), v_usuario_id, v_usuario_nombre);
    return new;
  elsif tg_op = 'DELETE' then
    insert into cambios_auditoria (tabla, registro_id, operacion, valores_anteriores, usuario_id, usuario_nombre)
    values ('capacitacion_progreso', old.perfil_id, 'delete', to_jsonb(old), v_usuario_id, v_usuario_nombre);
    return old;
  end if;
  return null;
end;
$$;

create trigger trg_auditoria_capacitacion_progreso
  after insert or update or delete on public.capacitacion_progreso
  for each row execute function public.fn_registrar_cambio_capacitacion_progreso();
