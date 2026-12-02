-- Etiqueta para distinguir la cuenta personal/desarrollador de Tomás del
-- resto de admins — por ahora es solo una marca de identificación, no
-- cambia ningún permiso: todo el código y las políticas RLS siguen
-- revisando rol = 'admin' igual que antes, así que nada existente se rompe.
alter table perfiles add column if not exists super_admin boolean not null default false;
