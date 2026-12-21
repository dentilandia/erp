-- Auditoría de insumos_consulta (RX, máscara facial, elásticos intraoral,
-- tracción extra oral): patrón recurrente confirmado desde hace meses
-- (ver investigación de "Otros aparatología mal cargada", 9 casos
-- distintos — Valentina Toro, Laura Velasquez, Daniela Jurado — y el caso
-- de Emma Yucuma Perez, dic. 2026) donde un insumo queda marcado en el
-- cobro para el paciente equivocado y nadie puede saber quién lo marcó ni
-- desde qué pantalla, porque esta tabla nunca dejaba ningún rastro.
--
-- insumos_consulta sí tiene una columna id propia (a diferencia de
-- capacitacion_progreso), así que reutiliza el trigger genérico que ya
-- usan cargos/cargo_pagos/visitas (fn_registrar_cambio(), definida en
-- 0092_auditoria_cargos_visitas.sql) — no hace falta una función aparte.
create trigger trg_auditoria_insumos_consulta
  after insert or update or delete on public.insumos_consulta
  for each row execute function public.fn_registrar_cambio();
