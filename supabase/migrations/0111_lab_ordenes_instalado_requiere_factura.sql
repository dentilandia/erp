-- Un aparato se marcaba "instalado" sin consecutivo ni valor de factura del
-- laboratorio (caso Jerónimo Arrieta Cruz, detectado en la auditoría de la
-- liquidación de noviembre 2026) — la pantalla rápida de "Marcar instalado"
-- en Consultorio no pedía esos datos, así que quedaba sin forma de pagarle
-- al laboratorio ni de que entrara a la liquidación de la doctora. Se agrega
-- como NOT VALID para no romper los pocos registros viejos que ya quedaron
-- así (hay que completarlos a mano), pero bloquea cualquier insert/update
-- nuevo que intente dejar un aparato "instalado" sin esos dos datos.
alter table lab_ordenes add constraint lab_ordenes_instalado_con_factura
  check (estado <> 'instalado' or (factura_numero is not null and valor_factura is not null)) not valid;
