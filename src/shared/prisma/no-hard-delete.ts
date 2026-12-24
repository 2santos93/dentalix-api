import { Prisma } from '@prisma/client';

/**
 * Guardia en tiempo de ejecución contra el borrado duro.
 *
 * En Dentalix ningún dato de negocio se borra: se retira marcando `deletedAt`.
 * Esa convención se sostenía sólo por disciplina en cada repositorio — nada
 * impedía que un `.delete()` se colara en la siguiente PR y se llevara filas
 * por delante sin dejar rastro. Esta guardia la vuelve estructural: envuelve el
 * cliente de transacción de `runWithTenant` y lanza si alguien llama `delete` o
 * `deleteMany` sobre un modelo que no esté en la allowlist.
 *
 * Alcance, para no venderla como más de lo que es:
 * - CUBRE todo lo que pasa por `runWithTenant`, que es donde vive el 100% de
 *   los datos con RLS (pacientes, citas, planes, abonos, inventario, horarios…).
 * - NO cubre el SQL crudo (`$executeRaw`) ni las tablas globales que se tocan
 *   con el cliente base fuera de transacción (`revoked_tokens`). Para eso está
 *   la regla de ESLint `no-restricted-syntax` en `eslint.config.mjs`, que marca
 *   cualquier `.delete(`/`.deleteMany(` en `src/` en tiempo de revisión.
 */

/**
 * Modelos donde un borrado duro es legítimo dentro de una transacción de tenant.
 *
 * Cada entrada aquí es una decisión de diseño explícita (dato derivado, caché,
 * o housekeeping con TTL), nunca un atajo para no añadir la columna
 * `deletedAt`.
 */
const HARD_DELETE_ALLOWLIST: ReadonlySet<string> = new Set<string>([
  // DX-170: las preguntas son configuración de la plantilla, sin datos de
  // pacientes y sin nada que las referencie (la evolución guarda su texto
  // compuesto). Editar la plantilla las sustituye en la misma transacción y
  // el cambio queda en audit_events.
  'clinicalNoteTemplatePrompt',
  // DX-559: las líneas de una plantilla de plan son configuración, sin datos
  // de pacientes y sin nada que las referencie (el plan guarda sus propios
  // ítems, que no apuntan a la plantilla). Editar la plantilla las sustituye
  // en la misma transacción y el cambio queda en audit_events
  // (PLAN_TEMPLATE_UPDATED). La plantilla en sí no se borra: se desactiva.
  'treatmentPlanTemplateLine',
  // DX-089: sedes permitidas de un miembro. Configuración de acceso, sin
  // datos de pacientes y sin nada que las referencie. El PUT las sustituye en
  // la misma transacción (y ascender a ADMIN las vacía) y el cambio queda en
  // audit_events.
  'membershipLocation',
  // DX-568: quién recibe el resumen semanal. Configuración, sin datos de
  // pacientes; las entregas guardan su propia membresía. El PUT de Ajustes
  // sustituye el conjunto y la baja por enlace quita la fila, en la misma
  // transacción que su evento de audit_events.
  'weeklyDigestRecipient',
  // DX-222: los vínculos de una plantilla de indicaciones (procedimiento o
  // tipo de cita que la sugiere) son configuración, sin datos de pacientes y
  // sin nada que los referencie (la entrega guarda su propia copia del texto).
  // Editar la plantilla los sustituye en la misma transacción y el cambio
  // queda en audit_events.
  'postOpInstructionTemplateLink',
  // DX-015-bis: los disparadores de un tipo de recall (qué procedimiento
  // mueve su reloj) son configuración, sin datos de pacientes y sin nada que
  // los referencie (el recall guarda su base, no el disparador). El PUT de
  // Ajustes › Recall sustituye el conjunto en la misma transacción y el
  // cambio queda en audit_events (RECALL_TYPE_TRIGGERS_UPDATED).
  'recallTypeTrigger',
  // DX-421-bis: los procedimientos que espera una plantilla de consentimiento
  // son configuración, sin datos de pacientes y sin nada que los referencie.
  // Guardar la plantilla sustituye el conjunto en la misma transacción y el
  // cambio queda en audit_events (CONSENT_TEMPLATE_UPDATED).
  'consentTemplateProcedure',
  // DX-206: las prestaciones incluidas de un plan de la clínica son
  // configuración, sin datos de pacientes y sin nada que las referencie (cada
  // socio guarda su propia copia). Guardar el plan sustituye el conjunto en la
  // misma transacción y queda en audit_events (MEMBERSHIP_PLAN).
  'membershipPlanBenefit',
  // DX-018: los % por categoría de una regla de honorarios son configuración,
  // sin datos de pacientes y sin nada que los referencie (la liquidación
  // cerrada guarda su propia foto de la regla). Guardar la regla los sustituye
  // en la misma transacción y el cambio queda en audit_events
  // (COMMISSION_RULE con el antes y el después). La regla no se borra: se
  // desactiva.
  'commissionRuleCategory',
  // DX-107: filas preparadas de un dry-run de importación que CADUCÓ (nadie
  // lo confirmó o se subió otro fichero). Son datos del fichero que ya no
  // hacen falta, nunca crearon ni tocaron un paciente (outcome PENDING, sin
  // patientId) y nada las referencia; el lote queda EXPIRED como rastro.
  'patientImportRow',
  // DX-262: saldos preparados de la hoja de saldos de un dry-run que caduca,
  // se reemplaza (otra hoja) o se quita. Solo los PENDING: nunca crearon un
  // saldo migrado y nada los referencia; el lote guarda hash y totales.
  'patientImportBalanceRow',
  // DX-263: citas preparadas de la hoja de citas de un dry-run que caduca,
  // se reemplaza o se quita (solo PENDING: nunca crearon una cita), y las de
  // un lote cuyo informe se purga (llevan el documento y el motivo del
  // fichero; la cita creada sigue en appointments con su lote).
  'patientImportAppointmentRow',
  // DX-105: el precio de un procedimiento en una lista es configuración, sin
  // datos de pacientes y sin nada que lo referencie (el ítem del plan guarda
  // su propia foto del precio al crearse). «Quitar el precio» borra la fila
  // dentro de la misma transacción que el resto del lote y el cambio queda en
  // audit_events (PRICES_REPLACED). La lista entera sí se retira en blando.
  'priceListItem',
  // DX-021: huellas (HMAC) de los códigos de recuperación de la verificación
  // en dos pasos. Son material de credencial, sin datos de pacientes y sin
  // nada que las referencie: regenerarlos o desactivar el MFA DEBE
  // destruirlos (conservarlos «en blando» solo dejaría credenciales viejas en
  // la BD). Cada cambio queda en audit_events (MFA_RECOVERY_CODES_REGENERATED
  // / MFA_DISABLED).
  'userMfaRecoveryCode',
  // DX-569: los datos para pagar de un medio en una sede son configuración
  // de cobro, sin datos de pacientes y sin nada que los referencie (el enlace
  // de pago muestra los que rigen al abrirse). Quitar los de una sede vuelve
  // a los de la clínica; el cambio queda en audit_events
  // (PAYMENT_METHOD_INSTRUCTIONS_REMOVED).
  'paymentMethodInstruction',
  // DX-021-bis: huellas de tokens de dispositivos de confianza ya caducados o
  // revocados; al guardar uno nuevo se borran los muertos del usuario.
  // Material de credencial sin datos de pacientes y sin nada que lo referencie.
  'userTrustedDevice',
  // DX-565: el texto de un mensaje al paciente reescrito por la clínica es
  // configuración, sin datos de pacientes y sin nada que lo referencie (cada
  // email se guarda ya renderizado en el outbox). «Restablecer» borra la fila
  // para volver al texto del código, en la misma transacción que su evento de
  // audit_events (MESSAGE_TEMPLATE_RESET, con el antes).
  'messageTemplate',
  // DX-571: qué medios de pago liquidan en una cuenta de conciliación. Es
  // configuración sin datos de pacientes ni nada que la referencie; editar la
  // cuenta la reemplaza en la misma transacción que su evento de audit_events
  // (UPDATE de BANK_ACCOUNT).
  'bankAccountPaymentMethod',
  // DX-126: el canal de WhatsApp de la clínica son credenciales cifradas
  // (token, app secret, verify token) sin datos de pacientes ni nada que las
  // referencie: quitar el canal DEBE destruirlas (conservarlas «en blando»
  // dejaría secretos vivos en la BD). Queda en audit_events
  // (WHATSAPP_CHANNEL_REMOVED).
  'whatsappChannel',
  // DX-126: el reclamo técnico de un wamid entrante (solo ids) se libera si
  // aplicar la respuesta falló, para que el reintento de Meta la procese.
  'whatsappInboundMessage',
  // DX-578: registro técnico de entregas de avisos (solo ids y códigos HTTP),
  // con caducidad de 30 días: lo limpia la propia entrega.
  'webhookDelivery',
]);

const FORBIDDEN_OPERATIONS: ReadonlySet<string> = new Set([
  'delete',
  'deleteMany',
]);

export class HardDeleteForbiddenError extends Error {
  constructor(
    readonly model: string,
    readonly operation: string,
  ) {
    super(
      `Borrado duro prohibido: ${model}.${operation}(). En Dentalix los datos ` +
        `se retiran en blando — usa update/updateMany con { deletedAt: new Date() } ` +
        `y filtra { deletedAt: null } en las lecturas. Si este modelo de verdad ` +
        `debe poder borrarse (dato derivado o housekeeping con TTL), añádelo a ` +
        `HARD_DELETE_ALLOWLIST en src/shared/prisma/no-hard-delete.ts con el ` +
        `motivo escrito.`,
    );
    this.name = 'HardDeleteForbiddenError';
  }
}

type UnknownFn = (...args: unknown[]) => unknown;

/** Lee la propiedad conservando el `this` del delegate original. */
function readBound(
  target: object,
  prop: string | symbol,
  receiver: unknown,
): unknown {
  const value: unknown = Reflect.get(target, prop, receiver);
  return typeof value === 'function'
    ? (value as UnknownFn).bind(target)
    : value;
}

function wrapDelegate(model: string, delegate: object): object {
  return new Proxy(delegate, {
    get(target, prop, receiver) {
      if (typeof prop === 'string' && FORBIDDEN_OPERATIONS.has(prop)) {
        return () => {
          throw new HardDeleteForbiddenError(model, prop);
        };
      }
      return readBound(target, prop, receiver);
    },
  });
}

/**
 * Devuelve un `tx` equivalente en el que `delete`/`deleteMany` lanzan para todo
 * modelo fuera de la allowlist. Los `$`-métodos (`$executeRaw`, `$queryRaw`) y
 * todo lo demás pasan intactos.
 */
export function guardHardDeletes(
  tx: Prisma.TransactionClient,
): Prisma.TransactionClient {
  const delegateCache = new Map<string, object>();

  return new Proxy(tx, {
    get(target, prop, receiver) {
      // `$transaction`, `$executeRaw`, símbolos internos: sin tocar.
      if (typeof prop !== 'string' || prop.startsWith('$')) {
        return readBound(target, prop, receiver);
      }

      const value: unknown = Reflect.get(target, prop, receiver);
      // Sólo los delegates de modelo son objetos; el resto se devuelve tal cual.
      if (typeof value !== 'object' || value === null) {
        return readBound(target, prop, receiver);
      }
      if (HARD_DELETE_ALLOWLIST.has(prop)) {
        return value;
      }

      // Un delegate estable por modelo: el Proxy se crea una vez, no en cada
      // acceso, para que `tx.patient` siga siendo comparable consigo mismo.
      const cached = delegateCache.get(prop);
      if (cached) return cached;
      const wrapped = wrapDelegate(prop, value);
      delegateCache.set(prop, wrapped);
      return wrapped;
    },
  });
}
