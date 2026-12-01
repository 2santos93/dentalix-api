-- DX-078: inventario con lotes, caducidad, proveedores y «Por pedir». Un
-- recurso de auditoría nuevo:
--   INVENTORY_SUPPLIER   alta, edición y baja de un proveedor de la clínica.
-- Los lotes nacen y cambian con los movimientos: quedan en el evento
-- INVENTORY_MOVEMENT que ya existe.
--
-- Solo el valor: su índice parcial de audit_events va en 20270209140100 (un
-- valor nuevo no se puede usar en la transacción que lo crea). Aditiva. IF
-- NOT EXISTS: idempotente. Sin vuelta atrás de ADD VALUE: un valor sin filas
-- es inocuo.

ALTER TYPE "AuditResourceType" ADD VALUE IF NOT EXISTS 'INVENTORY_SUPPLIER';
