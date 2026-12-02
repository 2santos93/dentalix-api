# ADR 0003 · Auditoría de abonos, aceptaciones y HC tras el COMMIT (DX-112)

Estado: aceptado · 2026-12-02 · origen: BE-021 c (auditoría backend 2026-10-16)

## Contexto

`@Audit(...)` escribe el evento en `AuditInterceptor`, **después** de que el
handler terminó bien y su transacción hizo COMMIT, y antes de enviar la
respuesta (`audit.interceptor.ts`, `concatMap`). `RecordAuditEventUseCase`
nunca lanza: si la escritura del evento falla, deja en el log un `error`
`audit event not recorded: <acción> <recurso>` con el request id, la acción,
el recurso y la clínica (sin el mensaje de Prisma), y la petición responde
igual (el cambio ya está hecho; un 500 llevaría al cliente a repetirlo).

Así se auditan hoy, entre otros:

| Cambio | Ruta | Evento |
|---|---|---|
| Registrar un abono | `POST /treatment-plans/:id/payments` | `CREATE PAYMENT` (uno por línea en un cobro dividido, DX-390) |
| Anular un abono | `DELETE /payments/:id` | `VOID PAYMENT` |
| Aceptar un plan por estado | `PATCH /treatment-plans/:id` (`status=ACCEPTED`) | `UPDATE TREATMENT_PLAN` |
| Aceptar un plan firmando | `POST …/acceptance` | `SIGN TREATMENT_PLAN` |
| Guardar la HC (anamnesis) | `PUT …/medical-history` | `UPDATE MEDICAL_HISTORY` |

Los efectos secundarios de esas mismas operaciones que ya tienen su propio
evento (p. ej. el compromiso de pago que vuelve a OPEN al anular, DX-215; las
invitaciones, DX-359; los cambios de plan con `writeAuditEvent`) **sí** van en
la transacción del cambio. Este ADR trata solo los eventos del interceptor.

La pérdida posible es un cambio confirmado **sin** su evento, en dos casos:

1. **El proceso cae** (OOM, `SIGKILL`, despliegue que no drena) entre el COMMIT
   y el INSERT del evento. La ventana es la de un INSERT en `audit_events`
   (unos milisegundos) por petición auditada.
2. **El INSERT del evento falla** con la BD viva: conexión perdida, pool
   agotado, partición inexistente (no aplica: hay partición `DEFAULT` y
   `audit_events_ensure_partitions` crea los meses por adelantado), o un dato
   que viola un CHECK (sería un bug, y saldría en el log en cada petición).

No hay pérdida en el otro sentido (evento de un cambio que no ocurrió): el
evento solo se escribe si el handler terminó bien.

## Decisión

Los eventos de `CREATE`/`VOID` de abonos, de la aceptación de planes y de la
HC **se quedan tras el COMMIT** (en el interceptor), con una tasa de pérdida
aceptada y medida, en lugar de moverlos a la transacción del cambio en este
ticket.

- **Tasa de pérdida aceptada: como mucho 1 evento perdido por cada 100 000
  escrituras auditadas de esos tipos (0,001 %) en un mes natural, por
  clínica y en total**, y **ninguno** por el caso 2 durante más de 15 minutos
  seguidos (un fallo sostenido es una avería, no una pérdida aceptada).
- **Medición**: (a) el recuento de líneas `audit event not recorded` del log
  (nivel `error`, con request id: permite reconstruir el evento a mano) y
  (b) la conciliación mensual de abajo, que también ve el caso 1 (que no deja
  log). La pérdida del mes es (a) + (b) sin duplicar el mismo request.
- **Si se supera** en un mes, o aparece un fallo sostenido, el flujo afectado
  pasa a escribir su evento dentro de su transacción con `writeAuditEvent`
  (como ya hacen invitaciones, planes y compromisos) y `skipAudit` en la
  petición, en un ticket propio.

### Por qué no se mueven ahora a la transacción

- Cada evento del interceptor resuelve datos que hoy calcula fuera del caso de
  uso (`patient.lookup`, `paymentReference`, `cashChange`, `changedFields`
  cruzado con el DTO del cuerpo, un evento por línea en el cobro dividido).
  Llevarlos a la transacción obliga a pasar el contexto de auditoría por los
  cuatro casos de uso y sus repositorios, y a duplicar esa lógica o sacarla
  del interceptor: un cambio grande sobre los flujos de cobro, que no es el
  alcance de DX-112 (atomicidad de la receta y de la invitación, y deuda).
- El riesgo que se evita es pequeño: la ventana del caso 1 es de
  milisegundos, y el caso 2 deja rastro en el log con el request id.
- El camino para hacerlo está probado en el código (DX-359, DX-215), así que
  pasar un flujo a la transacción cuando la medición lo pida es mecánico.

## Conciliación mensual

En la BD de producción, con el rol dueño (lectura), para el mes `[desde,
hasta)`. Devuelve **candidatos** a revisar: una fila puede tener su evento con
otro `resourceId` si llegó por otra ruta (p. ej. el saldo de apertura de una
importación o un abono aprobado desde un enlace de pago, que se auditan con
su propio recurso).

```sql
-- Abonos registrados sin CREATE PAYMENT.
SELECT p.id, p."createdAt" FROM payments p
 WHERE p."createdAt" >= :desde AND p."createdAt" < :hasta
   AND NOT EXISTS (
     SELECT 1 FROM audit_events e
      WHERE e."tenantId" = p."tenantId" AND e."resourceId" = p.id
        AND e."resourceType" = 'PAYMENT' AND e.action = 'CREATE'
        AND e."occurredAt" >= p."createdAt" - interval '1 minute');

-- Abonos anulados sin VOID PAYMENT.
SELECT p.id, p."voidedAt" FROM payments p
 WHERE p."voidedAt" >= :desde AND p."voidedAt" < :hasta
   AND NOT EXISTS (
     SELECT 1 FROM audit_events e
      WHERE e."tenantId" = p."tenantId" AND e."resourceId" = p.id
        AND e."resourceType" = 'PAYMENT' AND e.action = 'VOID'
        AND e."occurredAt" >= p."voidedAt" - interval '1 minute');

-- Planes aceptados sin SIGN ni UPDATE del plan en ese momento.
SELECT t.id, t."acceptedAt" FROM treatment_plans t
 WHERE t."acceptedAt" >= :desde AND t."acceptedAt" < :hasta
   AND NOT EXISTS (
     SELECT 1 FROM audit_events e
      WHERE e."tenantId" = t."tenantId" AND e."resourceId" = t.id
        AND e."resourceType" = 'TREATMENT_PLAN'
        AND e.action IN ('SIGN', 'UPDATE')
        AND e."occurredAt" BETWEEN t."acceptedAt" - interval '1 minute'
                               AND t."acceptedAt" + interval '1 minute');

-- Versiones de la HC sin UPDATE MEDICAL_HISTORY del mismo paciente.
SELECT v.id, v."createdAt" FROM medical_history_versions v
 WHERE v."createdAt" >= :desde AND v."createdAt" < :hasta
   AND NOT EXISTS (
     SELECT 1 FROM audit_events e
      WHERE e."tenantId" = v."tenantId" AND e."patientId" = v."patientId"
        AND e."resourceType" = 'MEDICAL_HISTORY' AND e.action = 'UPDATE'
        AND e."occurredAt" BETWEEN v."createdAt" - interval '1 minute'
                               AND v."createdAt" + interval '1 minute');
```

El denominador de la tasa es el recuento de eventos de esos cuatro tipos del
mes más los candidatos confirmados como perdidos.

## Consecuencias

- «Todo cambio queda auditado» se cumple salvo la tasa aceptada, que se mide
  cada mes y tiene un umbral que obliga a corregir.
- Quien añada otra ruta de cobro o de HC con `@Audit` hereda esta decisión; si
  la ruta ya abre una transacción con `writeAuditEvent`, debe marcar
  `skipAudit` para no duplicar el evento.
