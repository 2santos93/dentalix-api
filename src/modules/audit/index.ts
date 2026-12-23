/**
 * Lo que la auditoría ofrece a los demás módulos (DX-056). Fuera de `audit` se
 * importa de aquí, nunca de su `presentation/` ni de su `infrastructure/`.
 *
 * - Un endpoint se marca con `@Audit(...)`.
 * - Una escritura que audita en su propia transacción usa `writeAuditEvent`
 *   con el contexto que saca `requireAuditRequestContext` de la petición.
 */
export { Audit } from './presentation/audit.decorator';
export type { AuditOptions } from './presentation/audit-options';
export * from './presentation/audit-request';
export * from './presentation/audit-request-context';
export { writeAuditEvent } from './infrastructure/prisma-audit-event.repository';
export { writePlatformAuditEvent } from './infrastructure/platform-audit-event.writer';
