-- Los videos instructivos ("Marcar: ya lo vi y lo entendí") y "Así actuamos
-- en Dentilandia" (el corazoncito 💚) nunca lograban guardar el progreso
-- después del primer clic: el guardado reenvía SIEMPRE la lista completa de
-- lo ya marcado (no solo lo nuevo) en un solo upsert, así que en cuanto
-- había más de uno marcado, ese upsert chocaba con una fila que ya existía
-- — y como estas dos tablas solo tenían política de INSERT (no de UPDATE),
-- Postgres rechazaba el upsert completo por permisos (RLS), perdiendo
-- también lo nuevo que sí se quería guardar. capacitacion_progreso sí tenía
-- su política de UPDATE desde antes, por eso el resto del progreso (los
-- cuestionarios) sí se guardaba bien.
create policy capacitacion_video_visto_update on capacitacion_video_visto for update using (perfil_id = auth.uid());
create policy capacitacion_asi_actuamos_update on capacitacion_asi_actuamos for update using (perfil_id = auth.uid());
