-- DX-578: tipos de recurso de auditoría de la API pública: API_KEY (crear,
-- revocar y uso diario) y WEBHOOK_ENDPOINT (alta, cambios, baja y reenvíos).
-- ADD VALUE va en su propio fichero: un valor nuevo no se puede usar en la
-- transacción que lo crea. Aditiva: el código anterior no los usa.
SET LOCAL lock_timeout = '5s';

ALTER TYPE "AuditResourceType" ADD VALUE IF NOT EXISTS 'API_KEY';
ALTER TYPE "AuditResourceType" ADD VALUE IF NOT EXISTS 'WEBHOOK_ENDPOINT';
