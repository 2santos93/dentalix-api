---
paths:
  - "prisma/**"
---
# Migraciones

- Lee «Migraciones en caliente» en `README.md`. `npm run db:lint-migrations` lo comprueba.
- Nunca edites una migración que ya esté en main. La fecha de la carpeta va después de la última de main; vuelve a mirarlo antes de fusionar.
- DDL sobre tablas existentes: `SET LOCAL lock_timeout`.
- Tabla nueva de clínica: RLS y FK directa a `tenants` con `ON DELETE RESTRICT`.
- Tabla de solo añadir: dala de alta en `prisma/append-only-tables.ts` y `docker/prod/create-app-role.sql`.
- Referencia nueva a `patients`: añádela a `dx_merge_patients` (con `CREATE OR REPLACE`, partiendo de la última versión) y a los catálogos de `test/patient-merge.int-spec.ts` y `test/patient-imports.int-spec.ts`.
- Valor nuevo de `AuditResourceType`: su índice parcial va en otra migración posterior. En la web falta su etiqueta en `AUDIT_RESOURCE_LABELS`.
- Los CHECK de actor de auditoría se redefinen enteros: tras traer main, rehaz la unión de valores.
