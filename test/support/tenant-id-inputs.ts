import { RouteAccess } from './route-access-matrix';
import { DiscoveredRoute } from './route-discovery';
import { uuidInputsOf } from './uuid-inputs';

/**
 * DX-207 (TST-022): invariante de aislamiento para los ids de recurso que una
 * ruta de clínica (`roles`) recibe por la QUERY o el CUERPO.
 *
 * Cada id (`MÉTODO /ruta ?campo` o `MÉTODO /ruta body.campo`, ver
 * `uuid-inputs.ts`) debe tener:
 *  - un caso en `test/tenant-isolation-matrix.e2e-spec.ts` (la clínica B
 *    manda el id de A y se exige 400/404 en español o una lista sin filas de
 *    A, con la fotografía de A intacta): va en `ID_INPUTS_IN_MATRIX`, y la
 *    matriz comprueba que sus casos `queryIds`/`bodyIds` son exactamente
 *    estos; o
 *  - una exención en `ID_INPUTS_COVERED_ELSEWHERE` que cita el spec que ya lo
 *    prueba.
 *
 * `src/tenant-id-inputs.spec.ts` (unit, `npm test`) descubre los ids de cada
 * ruta y falla con el nombre de la ruta y del campo si uno no está en
 * ninguna de las dos listas (o si una entrada ya no existe).
 */

export const TENANT_ISOLATION_MATRIX_SPEC =
  'tenant-isolation-matrix.e2e-spec.ts';

export const ID_INPUTS_IN_MATRIX: readonly string[] = [
  // --- auditoría (DX-009) ---
  'GET /audit-events ?actorUserId',
  'GET /audit-events ?patientId',
  // --- recall (DX-015-bis) ---
  'GET /recall/due ?recallTypeId',
  'GET /recall/due/count ?recallTypeId',
  // DX-015-bis (porción 3): la sede de A en «Sin recall configurado», el tipo
  // de A en «Programar recall» y en el recall de la evolución.
  'GET /recall/unconfigured ?locationId',
  'GET /recall/funnel ?locationId',
  'GET /recall/funnel ?typeId',
  'GET /recall/funnel ?providerId',
  'GET /recall/funnel.csv ?locationId',
  'GET /recall/funnel.csv ?typeId',
  'GET /recall/funnel.csv ?providerId',
  'POST /patients/:id/recalls/default body.recallTypeId',
  'POST /patients/:id/recalls/default body.appointmentId',
  'POST /patients/:patientId/clinical-entries body.recall.recallTypeId',
  'PUT /recall-types/:id/triggers body.catalogItemIds[]',
  // DX-015-bis (porción 4, D20): el tipo de cita al agendar.
  'POST /recall-types body.appointmentTypeId',
  'PATCH /recall-types/:id body.appointmentTypeId',
  // --- pacientes, cobertura y convenios (DX-105, DX-150, DX-153) ---
  'POST /patients body.dataConsents.policyVersionId',
  'GET /patients ?payerId',
  'POST /patients/:id/payment-promises body.locationId',
  'POST /patients/:patientId/coverages body.payerId',
  'PATCH /patients/:patientId/coverages/:coverageId body.payerId',
  'PUT /patients/:patientId/agreement body.agreementId',
  'PUT /patients/:patientId/agreement body.coverageId',
  'POST /agreements body.locationId',
  'POST /agreements body.payerId',
  'POST /agreements body.priceListId',
  'PATCH /agreements/:id body.locationId',
  'PATCH /agreements/:id body.payerId',
  'PATCH /agreements/:id body.priceListId',
  'POST /price-lists body.locationId',
  'PATCH /price-lists/:id body.locationId',
  'PUT /price-lists/:id/items body.items[].catalogItemId',
  // --- plantillas de plan (DX-559) ---
  'POST /treatment-plan-templates body.lines[].catalogItemId',
  'PATCH /treatment-plan-templates/:id body.lines[].catalogItemId',
  'POST /treatment-plans/:id/apply-template/preview body.templateId',
  'POST /treatment-plans/:id/apply-template body.templateId',
  'POST /treatment-plans/:id/apply-template body.lines[].lineId',
  'GET /patients/:patientId/price-quote ?catalogItemId',
  // DX-342: «Pasan a la mayoría de edad» filtrada por una sede.
  'GET /patients/coming-of-age ?locationId',
  // --- historia clínica y odontograma ---
  'POST /patients/:patientId/clinical-entries body.answers[].promptId',
  'POST /patients/:patientId/clinical-entries body.appointmentId',
  'POST /patients/:patientId/clinical-entries body.templateId',
  'POST /patients/:patientId/tooth-records body.catalogItemId',
  'POST /patients/:patientId/tooth-records body.clinicalEntryId',
  // --- agenda (DX-122, DX-210, DX-233) ---
  'POST /appointments body.appointmentTypeId',
  'POST /appointments body.patientId',
  'POST /appointments body.planItemIds[]',
  'POST /appointments body.providerId',
  // DX-563: citas del grupo familiar.
  'GET /appointments/family-block/members ?patientId',
  'POST /appointments/family-block body.anchorAppointmentId',
  'POST /appointments/family-block body.chairIds[]',
  'POST /appointments/family-block body.members[].appointmentTypeId',
  'POST /appointments/family-block body.members[].patientId',
  'POST /appointments/family-block body.providerIds[]',
  'POST /appointments/family-block/confirm body.anchorAppointmentId',
  'POST /appointments/family-block/confirm body.members[].appointmentTypeId',
  'POST /appointments/family-block/confirm body.members[].chairId',
  'POST /appointments/family-block/confirm body.members[].patientId',
  'POST /appointments/family-block/confirm body.members[].providerId',
  // DX-562: citas en serie.
  'POST /appointments/series body.appointmentTypeId',
  'POST /appointments/series body.chairId',
  'POST /appointments/series body.patientId',
  'POST /appointments/series body.providerId',
  'POST /appointments/series/:id/cancel body.fromAppointmentId',
  'POST /appointments/series/:id/move body.fromAppointmentId',
  'POST /appointments/series/:id/move/preview body.fromAppointmentId',
  'POST /appointments/series/preview body.appointmentTypeId',
  'POST /appointments/series/preview body.chairId',
  'POST /appointments/series/preview body.patientId',
  'POST /appointments/series/preview body.providerId',
  'GET /appointments ?locationId',
  'GET /appointments ?providerId',
  'GET /appointments ?providerIds[]',
  'GET /appointments/openings ?locationId',
  'GET /appointments/openings ?patientId',
  'GET /appointments/openings ?excludeAppointmentId',
  'GET /appointments/openings ?providerId',
  // DX-471: el tipo de la cita (huecos reservados).
  'GET /appointments/openings ?appointmentTypeId',
  'PATCH /appointments/:id body.planItemIds[]',
  'PATCH /appointments/:id body.providerId',
  'PATCH /appointments/:id/opening body.providerId',
  // DX-470: «Atender sin cita».
  'POST /appointments/walk-in body.appointmentTypeId',
  'POST /appointments/walk-in body.patientId',
  'POST /appointments/walk-in body.providerId',
  'PUT /staff/:userId/locations body.locationIds[]',
  // DX-016: profesionales y sedes de un tipo en la reserva online.
  'PUT /online-booking/types/:appointmentTypeId body.locationIds[]',
  'PUT /online-booking/types/:appointmentTypeId body.providerIds[]',
  'GET /schedule-blocks ?locationId',
  'GET /schedule-blocks ?providerIds[]',
  'GET /schedule-blocks/affected-appointments ?locationId',
  'GET /schedule-blocks/affected-appointments ?providerId',
  'POST /schedule-blocks body.locationId',
  'POST /schedule-blocks body.providerId',
  // DX-471: reservados recurrentes.
  'POST /schedule-blocks/series body.locationId',
  'POST /schedule-blocks/series body.providerId',
  'POST /schedule-blocks/series body.reservedForTypeIds[]',
  'PATCH /schedule-blocks/series/:seriesId body.reservedForTypeIds[]',
  // DX-446: tipos de cita de un hueco reservado.
  'POST /schedule-blocks body.reservedForTypeIds[]',
  'PATCH /schedule-blocks/:id body.reservedForTypeIds[]',
  'PUT /providers/:providerId/schedule body.locations[].locationId',
  'POST /providers/:providerId/schedule-overrides body.locationId',
  'GET /schedule/roster ?locationId',
  'GET /waitlist ?locationId',
  'POST /waitlist body.appointmentTypeId',
  'POST /waitlist body.locationId',
  'POST /waitlist body.patientId',
  'POST /waitlist body.providerId',
  'POST /waitlist/:id/schedule body.appointmentTypeId',
  'POST /waitlist/:id/schedule body.providerId',
  'GET /appointments/openings/:locationId/candidates ?providerId',
  'POST /appointments/openings/:locationId/offers body.appointmentId',
  'POST /appointments/openings/:locationId/offers body.patientId',
  'POST /appointments/openings/:locationId/offers body.providerId',
  'POST /appointments/openings/:locationId/offers body.waitlistEntryId',
  // --- planes de tratamiento ---
  'GET /treatment-plans/unscheduled ?cursor',
  'GET /treatment-plans/unscheduled ?locationId',
  'GET /treatment-plans/unscheduled/count ?locationId',
  'PATCH /treatment-plans/:id/visits body.items[].itemId',
  // DX-051: los ítems de una reasignación manual.
  'PUT /payments/:id/allocations body.allocations[].treatmentPlanItemId',
  'POST /treatment-plans/:id/items body.catalogItemId',
  'POST /treatment-plans/:id/items/bulk-discount body.itemIds[]',
  // DX-379 (B): los ítems de la vista previa de «Actualizar precios».
  'POST /patients/:patientId/treatment-plans/:planId/reprice/preview body.itemIds[]',
  // DX-417: los ítems que se aceptan en parte (vista previa y firma).
  'POST /patients/:patientId/treatment-plans/:planId/acceptance/partial-preview body.itemIds[]',
  'POST /patients/:patientId/treatment-plans/:planId/acceptance body.partial.itemIds[]',
  'PATCH /treatment-plans/:id/items/:itemId body.performedById',
  'PATCH /treatment-plans/:id/items/:itemId body.performedLocationId',
  // --- reportes, cartera y caja (DX-027, DX-204) ---
  'GET /reports/chair-occupancy ?locationId',
  'GET /reports/chair-occupancy.csv ?locationId',
  // DX-410: rentabilidad por sede, su CSV y el detalle de cada cifra.
  'GET /reports/profitability ?locationId',
  'GET /reports/profitability.csv ?locationId',
  'GET /reports/profitability/lines ?locationId',
  'GET /reports/patient-links ?locationId',
  'GET /reports/redos ?locationId',
  'GET /reports/redos ?professionalId',
  'GET /reports/redos.csv ?locationId',
  'GET /reports/redos.csv ?professionalId',
  'GET /reports/discounts ?locationId',
  'GET /reports/discounts ?professionalId',
  'GET /reports/discounts.csv ?locationId',
  'GET /reports/discounts.csv ?professionalId',
  'GET /reports/production-by-procedure ?locationId',
  'GET /reports/production-by-procedure ?professionalId',
  'GET /reports/production-by-procedure.csv ?locationId',
  'GET /reports/production-by-procedure.csv ?professionalId',
  'GET /reports/production-by-procedure/items ?catalogItemId',
  'GET /reports/production-by-procedure/items ?locationId',
  'GET /reports/production-by-procedure/items ?professionalId',
  // DX-561: efectividad del seguimiento automático.
  'GET /reports/quote-follow-up ?locationId',
  'GET /reports/quote-funnel ?locationId',
  'GET /reports/quote-funnel ?providerId',
  'GET /reports/quote-funnel.csv ?locationId',
  'GET /reports/quote-funnel.csv ?providerId',
  'GET /reports/quote-funnel/presentations ?locationId',
  'GET /reports/quote-funnel/presentations ?providerId',
  // DX-304: «Profesionales» e «Inasistencias» y sus CSV.
  'GET /reports/professional-productivity ?locationId',
  'GET /reports/professional-productivity ?professionalId',
  'GET /reports/professional-productivity.csv ?locationId',
  'GET /reports/professional-productivity.csv ?professionalId',
  'GET /reports/no-shows ?locationId',
  'GET /reports/no-shows ?professionalId',
  'GET /reports/no-shows.csv ?locationId',
  'GET /reports/no-shows.csv ?professionalId',
  // DX-260: «Retención», sus listas y sus CSV.
  'GET /reports/retention ?locationId',
  'GET /reports/retention ?providerId',
  'GET /reports/retention.csv ?locationId',
  'GET /reports/retention.csv ?providerId',
  'GET /reports/retention/patients ?locationId',
  'GET /reports/retention/patients ?providerId',
  'GET /reports/retention/patients.csv ?locationId',
  'GET /reports/retention/patients.csv ?providerId',
  // DX-275: «Tiempos» y su CSV.
  'GET /reports/timing ?locationId',
  'GET /reports/timing ?providerId',
  'GET /reports/timing.csv ?locationId',
  'GET /reports/timing.csv ?providerId',
  'GET /reports/scheduled-production ?locationId',
  'GET /reports/scheduled-production ?providerId',
  'GET /reports/scheduled-production/unlinked ?locationId',
  'GET /reports/scheduled-production/unlinked ?providerId',
  'GET /reports/urgencies ?locationId',
  'GET /reports/recovered-slots ?locationId',
  'GET /reports/recovered-slots ?providerId',
  'GET /reports/recovered-slots.csv ?locationId',
  'GET /reports/recovered-slots.csv ?providerId',
  'GET /reports/unallocated-payments ?locationId',
  'GET /reports/unallocated-payments.csv ?locationId',
  'GET /receivables/aging ?locationId',
  'GET /receivables/aging ?providerId',
  'GET /receivables/aging/summary ?locationId',
  'GET /receivables/aging/summary ?providerId',
  'GET /receivables/aging.csv ?locationId',
  'GET /receivables/aging.csv ?providerId',
  'GET /receivables/aging/summary.csv ?locationId',
  'GET /receivables/aging/summary.csv ?providerId',
  'GET /receivables/credit-balances ?locationId',
  'GET /cash-sessions/current ?locationId',
  'POST /cash-sessions/open body.locationId',
  'GET /cash-sessions ?locationId',
  // --- consentimientos, indicaciones y anamnesis ---
  'GET /patients/:patientId/consents/preview ?templateId',
  'GET /patients/:patientId/consents/preview ?treatmentPlanId',
  'POST /patients/:patientId/consents/preview body.templateId',
  'POST /patients/:patientId/consents/preview body.treatmentPlanId',
  'POST /patients/:patientId/consents body.templateId',
  'POST /patients/:patientId/consents body.treatmentPlanId',
  'POST /post-op-templates body.appointmentTypeIds[]',
  'PATCH /post-op-templates/:id body.appointmentTypeIds[]',
  'PATCH /post-op-templates/:id body.catalogItemIds[]',
  'POST /appointments/:appointmentId/post-op-instructions/deliveries body.templateId',
  'POST /patients/:patientId/medical-history/requests body.appointmentId',
];

/** Ids cuyo caso «B manda el id de A» ya está en otro spec (se cita cuál). */
export const ID_INPUTS_COVERED_ELSEWHERE: Record<string, string> = {
  // DX-126-bis: el detalle del panel «Mensajes» con la sede de otra clínica:
  // 404 «Sede no encontrada» y ni un mensaje de A.
  'GET /whatsapp/messages ?locationId': 'whatsapp-reply-resolve.e2e-spec.ts',
  // DX-465: el recall de otra clínica en el lote de intentos: 404 con su id y
  // no se registra ninguno (ni los de la propia clínica del mismo lote).
  'POST /recall/contacts/batch body.items[].recallId':
    'recall-attempts.e2e-spec.ts',
  // DX-465: agendar desde recall con el recall de otra clínica: 404 y no se
  // crea la cita ni el contacto.
  'POST /appointments body.recallContact.recallId':
    'recall-attempts.e2e-spec.ts',
  // DX-571: el medio de pago de otra clínica en la cuenta de conciliación
  // (409 BANK_PAYMENT_METHOD_INVALID, la cuenta intacta) y el movimiento o el
  // abono de otra clínica al emparejar a mano (404, nada emparejado).
  'POST /bank-reconciliation/accounts body.paymentMethodIds[]':
    'bank-reconciliation.e2e-spec.ts',
  'PATCH /bank-reconciliation/accounts/:id body.paymentMethodIds[]':
    'bank-reconciliation.e2e-spec.ts',
  'POST /bank-reconciliation/matches body.movementId':
    'bank-reconciliation.e2e-spec.ts',
  'POST /bank-reconciliation/matches body.paymentId':
    'bank-reconciliation.e2e-spec.ts',
  // DX-172: la fuente y el referente de otra clínica en el alta y la edición
  // (400, el paciente intacto).
  'POST /patients body.sourceId': 'patient-acquisition.e2e-spec.ts',
  'POST /patients body.referredByPatientId': 'patient-acquisition.e2e-spec.ts',
  'PATCH /patients/:id body.sourceId': 'patient-acquisition.e2e-spec.ts',
  'PATCH /patients/:id body.referredByPatientId':
    'patient-acquisition.e2e-spec.ts',
  // DX-172: la sede de otra clínica en el informe de captación (403, el mismo
  // que una sede no permitida).
  'GET /reports/acquisition ?locationId': 'patient-acquisition.e2e-spec.ts',
  'GET /reports/acquisition.csv ?locationId': 'patient-acquisition.e2e-spec.ts',
  // DX-557: B con la sede de A → 403 en la inversión y su retorno; con una
  // fuente de A → 400 y no se guarda nada.
  'GET /reports/acquisition-return ?locationId':
    'acquisition-spends.e2e-spec.ts',
  'GET /acquisition-spends ?locationId': 'acquisition-spends.e2e-spec.ts',
  'PUT /acquisition-spends body.locationId': 'acquisition-spends.e2e-spec.ts',
  'PUT /acquisition-spends body.items[].sourceId':
    'acquisition-spends.e2e-spec.ts',
  // DX-171: B con la sede de A → 403; con un profesional de A, el informe
  // vacío (sin datos de A).
  'GET /reports/satisfaction ?locationId': 'satisfaction-surveys.e2e-spec.ts',
  'GET /reports/satisfaction ?providerId': 'satisfaction-surveys.e2e-spec.ts',
  'GET /reports/satisfaction.csv ?locationId':
    'satisfaction-surveys.e2e-spec.ts',
  'GET /reports/satisfaction.csv ?providerId':
    'satisfaction-surveys.e2e-spec.ts',
  // DX-018: el profesional de A en la vista previa, la lista y el cierre de
  // honorarios desde la clínica B (404 / lista vacía, la regla de A intacta).
  'GET /commissions/preview ?userId': 'commissions.e2e-spec.ts',
  'GET /commissions/settlements ?userId': 'commissions.e2e-spec.ts',
  'POST /commissions/settlements body.userId': 'commissions.e2e-spec.ts',
  // DX-464: B paga su liquidación con una línea de A (nada que pagar, 409) y
  // A paga con la sede de B (400, sin gasto); la liquidación de A intacta.
  'POST /commissions/settlements/:id/payments body.lineIds[]':
    'commission-payments.e2e-spec.ts',
  'POST /commissions/settlements/:id/payments body.locationId':
    'commission-payments.e2e-spec.ts',
  // DX-568: «B guarda como destinatario del resumen semanal la membresía ADMIN
  // de A → 400 en español y ni los ajustes de B ni los de A cambian».
  'PUT /clinic/weekly-digest-settings body.recipientMembershipIds[]':
    'weekly-digest.e2e-spec.ts',
  // DX-017: «B crea o edita una orden de laboratorio, lista o pide la fecha
  // sugerida con el laboratorio, el servicio, la sede, el ítem del plan, la
  // cita o la orden de A → 404/422 en español sin datos de A, o una lista sin
  // filas de A, y nada de A cambia».
  'GET /lab-orders ?labId': 'dental-lab-orders.e2e-spec.ts',
  'GET /lab-orders ?locationId': 'dental-lab-orders.e2e-spec.ts',
  'GET /lab-orders/due-date-suggestion ?locationId':
    'dental-lab-orders.e2e-spec.ts',
  'GET /lab-orders/due-date-suggestion ?serviceId':
    'dental-lab-orders.e2e-spec.ts',
  'PATCH /lab-orders/:id body.appointmentId': 'dental-lab-orders.e2e-spec.ts',
  'PATCH /lab-orders/:id body.labId': 'dental-lab-orders.e2e-spec.ts',
  'PATCH /lab-orders/:id body.replacesOrderId': 'dental-lab-orders.e2e-spec.ts',
  'PATCH /lab-orders/:id body.serviceId': 'dental-lab-orders.e2e-spec.ts',
  'PATCH /lab-orders/:id body.treatmentPlanItemId':
    'dental-lab-orders.e2e-spec.ts',
  'POST /patients/:patientId/lab-orders body.appointmentId':
    'dental-lab-orders.e2e-spec.ts',
  'POST /patients/:patientId/lab-orders body.labId':
    'dental-lab-orders.e2e-spec.ts',
  'POST /patients/:patientId/lab-orders body.locationId':
    'dental-lab-orders.e2e-spec.ts',
  'POST /patients/:patientId/lab-orders body.replacesOrderId':
    'dental-lab-orders.e2e-spec.ts',
  'POST /patients/:patientId/lab-orders body.serviceId':
    'dental-lab-orders.e2e-spec.ts',
  'POST /patients/:patientId/lab-orders body.treatmentPlanItemId':
    'dental-lab-orders.e2e-spec.ts',
  // DX-190: «B abre un caso, lo edita, registra un control o lista el
  // seguimiento con la sede, el profesional, el plan o la cita de A → 400/404
  // en español o una lista sin filas de A, y nada de A cambia».
  'GET /ortho/follow-up ?locationId': 'orthodontics.e2e-spec.ts',
  'GET /ortho/follow-up ?providerId': 'orthodontics.e2e-spec.ts',
  'POST /patients/:patientId/ortho-cases body.locationId':
    'orthodontics.e2e-spec.ts',
  'POST /patients/:patientId/ortho-cases body.providerId':
    'orthodontics.e2e-spec.ts',
  'POST /patients/:patientId/ortho-cases body.treatmentPlanId':
    'orthodontics.e2e-spec.ts',
  'PATCH /patients/:patientId/ortho-cases/:caseId body.providerId':
    'orthodontics.e2e-spec.ts',
  'PATCH /patients/:patientId/ortho-cases/:caseId body.treatmentPlanId':
    'orthodontics.e2e-spec.ts',
  'POST /patients/:patientId/ortho-cases/:caseId/visits body.appointmentId':
    'orthodontics.e2e-spec.ts',
  // DX-285: B con la serie o el control de A en el cuerpo → 400.
  'POST /patients/:patientId/ortho-cases/:caseId/aligner-series body.refinementOfId':
    'ortho-billing.e2e-spec.ts',
  'POST /patients/:patientId/ortho-cases/:caseId/aligner-series/:seriesId/deliveries body.visitId':
    'ortho-billing.e2e-spec.ts',
  // DX-146: «B pide "Por avisar hoy" con la sede de A → 400 en español, y su
  // lista no trae a nadie de A».
  'GET /receivables/reminders ?locationId': 'receivables-reminders.e2e-spec.ts',
  // DX-266: «B lista duplicados con la sede de A, descarta, previsualiza o
  // fusiona con pacientes de A → lista vacía o 404 en español y nada de A
  // cambia».
  'GET /patient-duplicates ?locationId': 'patient-merge.e2e-spec.ts',
  'POST /patient-duplicates/dismissals body.patientIds[]':
    'patient-merge.e2e-spec.ts',
  'GET /patient-duplicates/merge-preview ?keptId': 'patient-merge.e2e-spec.ts',
  'GET /patient-duplicates/merge-preview ?absorbedId':
    'patient-merge.e2e-spec.ts',
  'POST /patient-duplicates/merge body.keptId': 'patient-merge.e2e-spec.ts',
  'POST /patient-duplicates/merge body.absorbedId': 'patient-merge.e2e-spec.ts',
  // DX-266-bis: «B pide o vuelve a pasar lo que quedó con un paciente de A →
  // 404 en español y nada de A cambia».
  'GET /patient-duplicates/merge-leftovers ?keptId':
    'patient-merge.e2e-spec.ts',
  'POST /patient-duplicates/merge-leftovers body.absorbedId':
    'patient-merge.e2e-spec.ts',
  // DX-379 (B): «B aplica "Actualizar precios" a su plan con un ítem de A →
  // 404 en español y nada cambia» (lleva Idempotency-Key: fuera de la matriz).
  'POST /patients/:patientId/treatment-plans/:planId/reprice/apply body.itemIds[]':
    'treatment-plan-repricing.e2e-spec.ts',
  // DX-542: «B manda la sede o el sillón de A al listar, crear o editar un
  // equipo → 404 en español y nada de A cambia».
  'GET /equipment ?locationId': 'equipment.e2e-spec.ts',
  'POST /equipment body.locationId': 'equipment.e2e-spec.ts',
  'POST /equipment body.chairId': 'equipment.e2e-spec.ts',
  'PATCH /equipment/:id body.locationId': 'equipment.e2e-spec.ts',
  'PATCH /equipment/:id body.chairId': 'equipment.e2e-spec.ts',
  // DX-231: el id de pregunta de otra clínica en un PATCH de plantilla no se
  // adopta (es una pregunta nueva) y la ajena queda intacta.
  'PATCH /clinical-note-templates/:id body.prompts[].id':
    'clinical-note-templates.e2e-spec.ts',
  'POST /clinical-note-templates body.prompts[].id':
    'clinical-note-templates.e2e-spec.ts',
  // DX-211: «B manda el sillón, la sede o el profesional de A → 404/400 en
  // español (o 403 por la sede) y no se crea ni cambia nada».
  // DX-588: «B manda la sede o la pantalla de A → 403/404 y nada cambia».
  // DX-578: «B crea una clave con la sede de A → 404».
  'POST /integrations/api-keys body.locationIds[]': 'public-api.e2e-spec.ts',
  'GET /waiting-room-screens ?locationId': 'waiting-room.e2e-spec.ts',
  'POST /waiting-room-screens body.locationId': 'waiting-room.e2e-spec.ts',
  'GET /chairs ?locationId': 'chairs.e2e-spec.ts',
  'POST /chairs body.locationId': 'chairs.e2e-spec.ts',
  'POST /chairs body.defaultProviderId': 'chairs.e2e-spec.ts',
  'PATCH /chairs/:id body.defaultProviderId': 'chairs.e2e-spec.ts',
  'PUT /chairs/order body.locationId': 'chairs.e2e-spec.ts',
  'PUT /chairs/order body.chairIds[]': 'chairs.e2e-spec.ts',
  'POST /appointments body.chairId': 'chairs.e2e-spec.ts',
  'PATCH /appointments/:id body.chairId': 'chairs.e2e-spec.ts',
  'GET /appointments ?chairIds[]': 'chairs.e2e-spec.ts',
  // DX-066: «B manda exámenes de A a la comparación → 404 y nada se
  // devuelve» (desde el paciente de A y desde uno propio).
  'GET /patients/:patientId/perio-exams/compare ?examIds[]':
    'perio-exams.e2e-spec.ts',
  // DX-492: «Buscar hueco», «Atender sin cita» y «Agendar aquí» con sillón.
  'GET /appointments/openings ?chairIds[]': 'chairs.e2e-spec.ts',
  'POST /appointments/walk-in body.chairId': 'chairs.e2e-spec.ts',
  'POST /waitlist/:id/schedule body.chairId': 'chairs.e2e-spec.ts',
  // DX-439: «B manda la sede, el profesional, la cita o el ítem de A → 403 o
  // lista sin filas de A, y 404 sin descarte».
  // DX-566: la sede de otra clínica en la lista de controles
  // postoperatorios y en su contador → 403 sin datos de A.
  // DX-201: tareas. B manda la sede de A (403 sin datos de A), el usuario de
  // A como responsable (400 «responsable no válido», o la lista sin filas de
  // A), o el paciente o la cita de A (404) — staff-tasks.e2e-spec.ts.
  'GET /tasks ?locationId': 'staff-tasks.e2e-spec.ts',
  'GET /tasks ?assigneeUserId': 'staff-tasks.e2e-spec.ts',
  'GET /tasks ?patientId': 'staff-tasks.e2e-spec.ts',
  'GET /tasks ?appointmentId': 'staff-tasks.e2e-spec.ts',
  'GET /tasks/count ?locationId': 'staff-tasks.e2e-spec.ts',
  'GET /tasks/appointment-flags ?locationId': 'staff-tasks.e2e-spec.ts',
  'GET /tasks/assignees ?locationId': 'staff-tasks.e2e-spec.ts',
  'POST /tasks body.locationId': 'staff-tasks.e2e-spec.ts',
  'POST /tasks body.assigneeUserId': 'staff-tasks.e2e-spec.ts',
  'POST /tasks body.patientId': 'staff-tasks.e2e-spec.ts',
  'POST /tasks body.appointmentId': 'staff-tasks.e2e-spec.ts',
  'PATCH /tasks/:id body.assigneeUserId': 'staff-tasks.e2e-spec.ts',
  'GET /post-op-checks ?locationId': 'post-op-checks.e2e-spec.ts',
  // DX-192: libro de esterilización. B manda la sede de A (403 sin datos de
  // A), el autoclave de A (lista vacía, o 404 al registrar o exportar), la
  // cita o el paciente de A (404) — sterilization.e2e-spec.ts.
  'GET /sterilization/sterilizers ?locationId': 'sterilization.e2e-spec.ts',
  'POST /sterilization/sterilizers body.locationId':
    'sterilization.e2e-spec.ts',
  'GET /sterilization/loads ?locationId': 'sterilization.e2e-spec.ts',
  'GET /sterilization/loads ?sterilizerId': 'sterilization.e2e-spec.ts',
  'GET /sterilization/loads/export ?locationId': 'sterilization.e2e-spec.ts',
  'GET /sterilization/loads/export ?sterilizerId': 'sterilization.e2e-spec.ts',
  'POST /sterilization/loads body.sterilizerId': 'sterilization.e2e-spec.ts',
  'POST /sterilization/uses body.appointmentId': 'sterilization.e2e-spec.ts',
  'GET /sterilization/uses ?appointmentId': 'sterilization.e2e-spec.ts',
  'GET /sterilization/uses ?patientId': 'sterilization.e2e-spec.ts',
  // DX-444: B pone una foto de A en una serie suya (404).
  'PUT /patients/:patientId/photo-series/:id/slots/:position body.documentId':
    'patient-photo-series.e2e-spec.ts',
  // DX-556: prospectos. B manda la sede de A (403 sin datos de A), el
  // usuario de A como responsable (400 «responsable no válido», o la lista
  // sin filas de A) o el paciente de A al convertir (400: no es candidato).
  'GET /leads ?locationId': 'leads.e2e-spec.ts',
  'GET /leads ?ownerId': 'leads.e2e-spec.ts',
  'GET /leads/board ?locationId': 'leads.e2e-spec.ts',
  'GET /leads/board ?ownerId': 'leads.e2e-spec.ts',
  'GET /leads/count ?locationId': 'leads.e2e-spec.ts',
  'GET /leads/report ?locationId': 'leads.e2e-spec.ts',
  'PATCH /leads/:id body.locationId': 'leads.e2e-spec.ts',
  'PATCH /leads/:id body.ownerId': 'leads.e2e-spec.ts',
  'POST /leads body.locationId': 'leads.e2e-spec.ts',
  'POST /leads body.ownerId': 'leads.e2e-spec.ts',
  'POST /leads/:id/convert body.patientId': 'leads.e2e-spec.ts',
  'GET /post-op-checks/count ?locationId': 'post-op-checks.e2e-spec.ts',
  'GET /closing-queue ?locationId': 'closing-queue.e2e-spec.ts',
  // DX-439: marcar DONE «desde» la cita atendida de A con el ítem de B → 409.
  'PATCH /treatment-plans/:id/items/:itemId body.appointmentId':
    'closing-queue.e2e-spec.ts',
  'GET /closing-queue ?professionalId': 'closing-queue.e2e-spec.ts',
  'GET /closing-queue/count ?locationId': 'closing-queue.e2e-spec.ts',
  'GET /closing-queue/count ?professionalId': 'closing-queue.e2e-spec.ts',
  'POST /closing-queue/dismissals body.appointmentId':
    'closing-queue.e2e-spec.ts',
  'POST /closing-queue/dismissals body.planItemId': 'closing-queue.e2e-spec.ts',
  // DX-015: «B registra un contacto de recall con la cita de A → 400 en
  // español y no se crea nada».
  'POST /recall/:recallId/contacts body.appointmentId': 'recall.e2e-spec.ts',
  // DX-306: «B emite un certificado de su paciente con la cita de A → 404 y
  // no se crea ninguno».
  'POST /patients/:patientId/certificates body.appointmentId':
    'patient-certificates.e2e-spec.ts',
  // DX-572: «B emite una orden de su paciente con la cita o la plantilla de
  // A → 404 y no se crea ninguna; B liga a su orden un documento de A → 404
  // y su orden sigue sin resultado; B pide los pendientes de la sede de A →
  // 404».
  'POST /patients/:patientId/external-orders body.appointmentId':
    'external-orders.e2e-spec.ts',
  'POST /patients/:patientId/external-orders body.templateId':
    'external-orders.e2e-spec.ts',
  'POST /external-orders/:id/result body.documentId':
    'external-orders.e2e-spec.ts',
  'GET /external-orders/pending ?locationId': 'external-orders.e2e-spec.ts',
  // DX-243: «B manda la plantilla, el plan o el profesional de A → 404/400 y
  // no se crea nada».
  'POST /patients/:patientId/signature-requests body.templateId':
    'signature-requests.e2e-spec.ts',
  'POST /patients/:patientId/signature-requests body.treatmentPlanId':
    'signature-requests.e2e-spec.ts',
  'POST /patients/:patientId/signature-requests body.professionalId':
    'signature-requests.e2e-spec.ts',
  // DX-307: «un anestésico de otra clínica no se acepta (404)».
  'POST /patients/:patientId/clinical-entries/:entryId/anesthesia body.anestheticId':
    'anesthesia.e2e-spec.ts',
  'POST /patients/:patientId/clinical-entries/:entryId/anesthesia/check body.anestheticId':
    'anesthesia.e2e-spec.ts',
  // DX-421-bis: un procedimiento del catálogo de otra clínica (400, la
  // plantilla intacta).
  'POST /consent-templates body.procedureIds[]':
    'consent-template-procedures.e2e-spec.ts',
  'PATCH /consent-templates/:id body.procedureIds[]':
    'consent-template-procedures.e2e-spec.ts',
  // DX-407: «un consentimiento o un monitor de otra clínica no se acepta».
  'POST /patients/:patientId/clinical-entries/:entryId/sedation body.consentId':
    'sedation.e2e-spec.ts',
  'POST /patients/:patientId/clinical-entries/:entryId/sedation/discharge body.monitorId':
    'sedation.e2e-spec.ts',
  // DX-377: «un medio de pago de otra clínica no se acepta (400)».
  'POST /treatment-plans/:id/payments body.paymentMethodId':
    'payment-methods.e2e-spec.ts',
  'POST /opening-balances/:id/payments body.paymentMethodId':
    'payment-methods.e2e-spec.ts',
  // DX-390: «un medio de otra clínica en una línea del cobro no se acepta (400)».
  'POST /treatment-plans/:id/split-payments body.lines[].paymentMethodId':
    'split-payments.e2e-spec.ts',
  // DX-570: «un medio de otra clínica en una línea del vuelto no se acepta
  // (400) y no se inserta ni el abono ni el vuelto».
  'POST /treatment-plans/:id/payments body.change[].paymentMethodId':
    'cash-change.e2e-spec.ts',
  // DX-206: «otra clínica no ve ni toca nada».
  'POST /membership-plans body.benefits[].catalogItemId':
    'memberships.e2e-spec.ts',
  'PUT /membership-plans/:id body.benefits[].catalogItemId':
    'memberships.e2e-spec.ts',
  'POST /patients/:patientId/memberships body.planId':
    'memberships.e2e-spec.ts',
  // DX-579: «nada de otra clínica: ni producto, ni paciente, ni medio, ni
  // comprobante».
  'POST /product-sales body.patientId': 'product-sales.e2e-spec.ts',
  'POST /product-sales body.lines[].itemId': 'product-sales.e2e-spec.ts',
  'POST /product-sales body.payments[].paymentMethodId':
    'product-sales.e2e-spec.ts',
  'POST /product-sales body.payments[].proofUploadId':
    'product-sales.e2e-spec.ts',
  'POST /product-sales body.change[].paymentMethodId':
    'product-sales.e2e-spec.ts',
  // DX-253: «un plan de destino o un abono de referencia de otra clínica no
  // se aceptan (404 / 400) y no guardan nada».
  'POST /treatment-plans/:id/credit-transfers body.targetPlanId':
    'patient-credit.e2e-spec.ts',
  'POST /treatment-plans/:id/credit-refunds body.paymentIds[]':
    'patient-credit.e2e-spec.ts',
  // DX-395: «filtrar la caja (y su CSV) por un medio de otra clínica es 400».
  'GET /payments ?paymentMethodId': 'payment-method-statement.e2e-spec.ts',
  'GET /payments.csv ?paymentMethodId': 'payment-method-statement.e2e-spec.ts',
  // DX-569: «el enlace de pago no acepta un plan ni un saldo migrado de otra
  // clínica (404), los datos para pagar no se cuelgan de una sede de otra
  // clínica (400), la bandeja filtrada por una sede de otra clínica sale
  // vacía y confirmar con un medio de otra clínica es 400; nada cambia».
  'POST /patients/:id/payment-links body.target.treatmentPlanId':
    'payment-links.e2e-spec.ts',
  'POST /patients/:id/payment-links body.target.openingBalanceId':
    'payment-links.e2e-spec.ts',
  'PUT /payment-methods/:id/instructions body.locationId':
    'payment-links.e2e-spec.ts',
  'GET /payment-reports ?locationId': 'payment-links.e2e-spec.ts',
  'GET /payment-reports/count ?locationId': 'payment-links.e2e-spec.ts',
  'POST /payment-reports/:id/confirm body.paymentMethodId':
    'payment-links.e2e-spec.ts',
  // «la clínica B no puede usar la política de A para su propio paciente (409)».
  'POST /patients/:patientId/data-consents body.policyVersionId':
    'data-consents.e2e-spec.ts',
  // «el ítem del plan tiene que ser de un plan del MISMO paciente y clínica».
  'POST /patients/:patientId/implants body.treatmentPlanItemId':
    'implants.e2e-spec.ts',
  // «no se puede vincular a un paciente de otra clínica (404)».
  'POST /patients/:patientId/responsible-parties body.responsiblePatientId':
    'patient-responsible-parties.e2e-spec.ts',
  // DX-455: «aislamiento: no se liga la plantilla de otra clínica (404)»,
  // en el alta y en la edición del procedimiento.
  'POST /catalog/items body.clinicalNoteTemplateId':
    'note-template-shortcuts.e2e-spec.ts',
  'PATCH /catalog/items/:id body.clinicalNoteTemplateId':
    'note-template-shortcuts.e2e-spec.ts',
  // «un ítem … de otra clínica … dan 400» (procedimiento de otra clínica).
  'POST /post-op-templates body.catalogItemIds[]':
    'post-op-templates.e2e-spec.ts',
  // DX-078: el proveedor de otra clínica es 404 «Proveedor no encontrado.»
  // (alta y edición del insumo) y el lote de otra clínica, 404 «Lote no
  // encontrado en este insumo.» (la FK compuesta además lo impide en la BD).
  'POST /inventory/items body.supplierId': 'inventory-lots.e2e-spec.ts',
  'PATCH /inventory/items/:id body.supplierId': 'inventory-lots.e2e-spec.ts',
  'POST /inventory/items/:id/movements body.lotId':
    'inventory-lots.e2e-spec.ts',
  // DX-274: gastos. «Una sede de otra clínica es 400 (alta y edición)» y «la
  // subida de otra clínica es 404» (alta y adjuntar después).
  'POST /expenses body.locationId': 'expenses.e2e-spec.ts',
  'PATCH /expenses/:id body.locationId': 'expenses.e2e-spec.ts',
  'POST /expenses body.attachmentUploadId': 'expenses.e2e-spec.ts',
  'POST /expenses/:id/attachment body.uploadId': 'expenses.e2e-spec.ts',
  // «una subida de otra clínica no sirve de soporte de una salida (404)».
  'POST /cash-sessions/current/outflows body.attachmentUploadId':
    'expense-cash-outflows.e2e-spec.ts',
  // DX-389: «la subida del comprobante de otra clínica es 404» (abono a un
  // plan, a un saldo migrado y en cada línea de un cobro dividido).
  'POST /treatment-plans/:id/payments body.proofUploadId':
    'payment-proofs.e2e-spec.ts',
  'POST /opening-balances/:id/payments body.proofUploadId':
    'payment-proofs.e2e-spec.ts',
  'POST /treatment-plans/:id/split-payments body.lines[].proofUploadId':
    'payment-proofs.e2e-spec.ts',
  // Una sede ajena en la lista, el resumen y sus CSV no devuelve nada.
  'GET /expenses ?locationId': 'expenses-reports.e2e-spec.ts',
  'GET /expenses.csv ?locationId': 'expenses-reports.e2e-spec.ts',
  'GET /expenses/summary ?locationId': 'expenses-reports.e2e-spec.ts',
  'GET /expenses/summary.csv ?locationId': 'expenses-reports.e2e-spec.ts',
  // DX-411: una sede ajena en las cuentas por pagar no devuelve nada.
  'GET /expenses/payables ?locationId': 'expense-payables.e2e-spec.ts',
  'GET /expenses/payables.csv ?locationId': 'expense-payables.e2e-spec.ts',
  'GET /expenses/payables/expenses ?locationId': 'expense-payables.e2e-spec.ts',
};

/** Ids por query/cuerpo de las rutas de clínica (`roles`) dadas. */
export function tenantIdInputs(
  routes: DiscoveredRoute[],
  access: Record<string, RouteAccess>,
): string[] {
  return routes
    .filter((route) => access[route.key]?.kind === 'roles')
    .flatMap((route) =>
      uuidInputsOf(route.controllerClass, route.handler).map(
        (field) => `${route.key} ${field}`,
      ),
    )
    .sort();
}

/**
 * Diferencias entre los ids descubiertos y las dos listas: ids sin caso ni
 * exención, entradas que ya no corresponden a ningún id y entradas repetidas
 * (en la matriz y exentas a la vez).
 */
export function idInputCoverageGaps(
  discovered: string[],
  inMatrix: readonly string[] = ID_INPUTS_IN_MATRIX,
  elsewhere: Record<string, string> = ID_INPUTS_COVERED_ELSEWHERE,
): { sinCaso: string[]; entradaSinId: string[]; duplicada: string[] } {
  const covered = [...inMatrix, ...Object.keys(elsewhere)];
  return {
    sinCaso: discovered.filter((id) => !covered.includes(id)),
    entradaSinId: covered.filter((id) => !discovered.includes(id)),
    duplicada: covered.filter((id, i) => covered.indexOf(id) !== i),
  };
}
