import { ClinicRole } from '@prisma/client';

// Shared `@Roles(...)` sets for the Fase 2C role matrix (owner-decided,
// 2026-07-23 — see docs/plans/2026-07-23-fase2c-role-matrix.md). Each
// controller applies exactly one of these instead of redeclaring its own
// duplicated role list.

// Pacientes (demográficos): todas las rutas, los 4 roles.
export const PATIENT_ROLES: ClinicRole[] = [
  ClinicRole.DENTIST,
  ClinicRole.ASSISTANT,
  ClinicRole.RECEPTION,
  ClinicRole.ADMIN,
];

// Coberturas del paciente — verificar el nº de afiliado (SEC-049): solo
// ADMIN; con eso cualquier rol puede asignar el convenio de ese pagador.
export const COVERAGE_VERIFY_ROLES: ClinicRole[] = [ClinicRole.ADMIN];

// Historia clínica / evoluciones / odontograma: todas las rutas (read+write),
// todos MENOS recepción.
export const CLINICAL_ROLES: ClinicRole[] = [
  ClinicRole.DENTIST,
  ClinicRole.ASSISTANT,
  ClinicRole.ADMIN,
];

// Catálogo dental — leer (GET): recepción no registra clínico → no necesita
// catálogo.
export const CATALOG_READ_ROLES: ClinicRole[] = [
  ClinicRole.DENTIST,
  ClinicRole.ASSISTANT,
  ClinicRole.ADMIN,
];

// Catálogo dental — crear/editar (POST/PATCH).
export const CATALOG_WRITE_ROLES: ClinicRole[] = [ClinicRole.ADMIN];

// Plantillas de consentimiento (DX-006) — crear/editar/desactivar: solo
// gestión. Leerlas y abrir la firma: CLINICAL_ROLES (recepción no); figurar
// como profesional del consentimiento: CONSENT_PROFESSIONAL_ROLES (DX-421).
export const CONSENT_TEMPLATE_WRITE_ROLES: ClinicRole[] = [ClinicRole.ADMIN];

// Agenda de citas (Fase 3): todas las rutas, los 4 roles — recepción SÍ
// gestiona la agenda (es su trabajo), a diferencia de la historia clínica.
// Mismo array que PATIENT_ROLES (ver docs/plans/2026-07-23-fase3-appointments.md).
export const APPOINTMENT_ROLES: ClinicRole[] = [
  ClinicRole.DENTIST,
  ClinicRole.ASSISTANT,
  ClinicRole.RECEPTION,
  ClinicRole.ADMIN,
];

// Tipos de cita (DX-121) — crear/editar/desactivar/retirar: solo gestión.
// Leerlos (selector del formulario de cita): APPOINTMENT_ROLES.
export const APPOINTMENT_TYPE_WRITE_ROLES: ClinicRole[] = [ClinicRole.ADMIN];

// Sillones de cada sede (DX-211) — leerlos (selector del formulario de cita y
// columnas de la agenda): APPOINTMENT_ROLES. Crear, editar, ordenar y
// desactivar: solo ADMIN.
export const CHAIR_WRITE_ROLES: ClinicRole[] = [ClinicRole.ADMIN];

// Equipos biomédicos de cada sede y su hoja de vida (DX-542) — leer y
// escribir: solo ADMIN (el dueño prepara la visita de habilitación). No hay
// un rol de gestión de sede; el ADMIN siempre tiene todas las sedes.
export const EQUIPMENT_ROLES: ClinicRole[] = [ClinicRole.ADMIN];

// Pagadores (DX-153) — leer (selectores de cobertura): los 4 roles. Crear:
// ADMIN y recepción, que da de alta al paciente en mostrador y no puede
// esperar al administrador. Editar, desactivar y retirar: solo gestión.
export const PAYER_ROLES: ClinicRole[] = [
  ClinicRole.DENTIST,
  ClinicRole.ASSISTANT,
  ClinicRole.RECEPTION,
  ClinicRole.ADMIN,
];
export const PAYER_CREATE_ROLES: ClinicRole[] = [
  ClinicRole.ADMIN,
  ClinicRole.RECEPTION,
];
export const PAYER_MANAGE_ROLES: ClinicRole[] = [ClinicRole.ADMIN];

// Listas de precios (DX-105) — leer (quien arma el plan y el selector de
// convenios): ADMIN, DENTIST y ASSISTANT; recepción no arma planes. Crear,
// editar, retirar y cargar precios: solo ADMIN.
export const PRICE_LIST_READ_ROLES: ClinicRole[] = [
  ClinicRole.ADMIN,
  ClinicRole.DENTIST,
  ClinicRole.ASSISTANT,
];
export const PRICE_LIST_WRITE_ROLES: ClinicRole[] = [ClinicRole.ADMIN];

// Convenios (DX-105) — leerlos (selector de la ficha del paciente y del plan):
// los 4 roles; recepción asigna el convenio en mostrador. Crear, editar y
// retirar: solo ADMIN.
export const AGREEMENT_ROLES: ClinicRole[] = [
  ClinicRole.ADMIN,
  ClinicRole.DENTIST,
  ClinicRole.ASSISTANT,
  ClinicRole.RECEPTION,
];
export const AGREEMENT_WRITE_ROLES: ClinicRole[] = [ClinicRole.ADMIN];

// Plantillas de evolución (DX-170) — crear, editar, desactivar y cargar las de
// ejemplo: solo gestión. Leerlas (selector de «Nueva evolución»):
// CLINICAL_ROLES; recepción no documenta evoluciones.
export const CLINICAL_NOTE_TEMPLATE_WRITE_ROLES: ClinicRole[] = [
  ClinicRole.ADMIN,
];

// Plantillas de plan de tratamiento (DX-559) — crear, editar y desactivar:
// solo gestión. Leerlas y aplicarlas a un plan: CLINICAL_ROLES; recepción no
// arma planes.
export const TREATMENT_PLAN_TEMPLATE_WRITE_ROLES: ClinicRole[] = [
  ClinicRole.ADMIN,
];

// Bloqueos de agenda (DX-122) — crear/cambiar/retirar: recepción y ADMIN, que
// gestionan la agenda de todos, y el odontólogo, solo la SUYA (lo comprueba el
// caso de uso: 403 si toca otra agenda o la de toda la sede). La asistente los
// ve en la agenda (APPOINTMENT_ROLES) pero no los crea.
export const SCHEDULE_BLOCK_WRITE_ROLES: ClinicRole[] = [
  ClinicRole.ADMIN,
  ClinicRole.RECEPTION,
  ClinicRole.DENTIST,
];

// Pagos / abonos (facturación): ADMIN (gestión) + RECEPTION (mostrador
// -- registra el abono del paciente), pero NO DENTIST/ASSISTANT (dato
// financiero, no clínico -- ver docs/plans/2026-07-24-payments-pivot.md
// "Global Constraints"). Reemplaza a SALES_ROLES (el módulo de ventas fue
// eliminado en el pivote a Payments, ver PAY-T2).
export const PAYMENT_ROLES: ClinicRole[] = [
  ClinicRole.ADMIN,
  ClinicRole.RECEPTION,
];

// Saldo a favor del paciente (DX-253): traspasar a otro plan y devolver. Dato
// financiero como los abonos: ADMIN siempre y RECEPTION hasta el tope de la
// clínica (lo aplica el caso de uso); DENTIST/ASSISTANT no. El tope de
// recepción solo lo cambia ADMIN.
export const PATIENT_CREDIT_ROLES: ClinicRole[] = [
  ClinicRole.ADMIN,
  ClinicRole.RECEPTION,
];
export const PATIENT_CREDIT_POLICY_WRITE_ROLES: ClinicRole[] = [
  ClinicRole.ADMIN,
];

// Reasignar a qué ítems del plan va un abono (DX-051, spec R10): solo
// gestión. Recepción ve la imputación (PAYMENT_ROLES) pero no la cambia.
export const PAYMENT_ALLOCATION_WRITE_ROLES: ClinicRole[] = [ClinicRole.ADMIN];

// Inventario de insumos: gestión (ADMIN) + quien de hecho maneja el
// stock del día a día (ASSISTANT), pero NO RECEPTION/DENTIST -- ver
// docs/plans/2026-07-24-inventory.md "Global Constraints" (asunción v1
// ajustable).
export const INVENTORY_ROLES: ClinicRole[] = [
  ClinicRole.ADMIN,
  ClinicRole.ASSISTANT,
];

// DX-078: el inventario lo CONSULTA también recepción (stock, lotes,
// «Caducan pronto», «Por pedir», proveedores), sin poder ajustarlo: las
// escrituras siguen en INVENTORY_ROLES. El coste y la valoración solo los ve
// el ADMIN (INVENTORY_COST_ROLES).
export const INVENTORY_READ_ROLES: ClinicRole[] = [
  ClinicRole.ADMIN,
  ClinicRole.ASSISTANT,
  ClinicRole.RECEPTION,
];

export const INVENTORY_COST_ROLES: ClinicRole[] = [ClinicRole.ADMIN];

// Dashboard del doctor: agrega pagos/abonos convertidos (dato financiero) +
// bajo stock + próximas citas + # pacientes en una sola vista de gestión ->
// ADMIN solamente, coherente con PAYMENT_ROLES (que ya restringe el
// mismo dato financiero que este endpoint expone) -- ver
// docs/plans/2026-07-24-dashboard.md "Global Constraints" (asunción v1
// ajustable).
export const DASHBOARD_ROLES: ClinicRole[] = [ClinicRole.ADMIN];

// DX-020: tarjeta «Pon en marcha tu clínica» del panel (ver y descartar). La
// configuración que resume (horario, catálogo, personal) es del ADMIN.
export const ONBOARDING_ROLES: ClinicRole[] = [ClinicRole.ADMIN];

// Gestión de personal (crear/editar rol/desactivar): solo gestión.
export const STAFF_WRITE_ROLES: ClinicRole[] = [ClinicRole.ADMIN];

// Autorización de tratamiento de datos (DX-037): la registran quienes reciben al
// paciente — recepción en el mostrador y el personal clínico en el sillón —,
// y todos necesitan leer el estado vigente y la política vigente.
export const DATA_CONSENT_ROLES: ClinicRole[] = [
  ClinicRole.DENTIST,
  ClinicRole.ASSISTANT,
  ClinicRole.RECEPTION,
  ClinicRole.ADMIN,
];

// Publicar una versión de la política de tratamiento de datos: solo gestión.
export const PRIVACY_POLICY_WRITE_ROLES: ClinicRole[] = [ClinicRole.ADMIN];

// Recetas (DX-013) — EMITIR y ANULAR: quien puede prescribir (odontólogo) y
// gestión (ADMIN, que en la clínica suele ser el odontólogo titular). La
// asistente las LEE (CLINICAL_ROLES) pero no prescribe; recepción, nada.
export const PRESCRIPTION_ISSUE_ROLES: ClinicRole[] = [
  ClinicRole.DENTIST,
  ClinicRole.ADMIN,
];

// Consentimientos (DX-421) — quién puede figurar como «Profesional que
// firmará» y firmar como tal: el texto dice «autorizo a <profesional> a
// realizar el tratamiento…», así que solo quien lo realiza: odontólogo y
// ADMIN (suele ser el odontólogo titular), como recetar o decidir el plan.
// UNA sola regla para la firma en la clínica (el usuario que firma en la
// pantalla) y la firma a distancia (el profesional elegido al enviar, que
// firma después en la app). La asistente ve y prepara los consentimientos
// (CLINICAL_ROLES) y recepción los envía (SIGNATURE_REQUEST_ROLES), pero
// ninguna de las dos figura como profesional.
export const CONSENT_PROFESSIONAL_ROLES: ClinicRole[] = [
  ClinicRole.DENTIST,
  ClinicRole.ADMIN,
];

// Plantillas de receta — crear/editar/retirar: solo gestión. Leerlas:
// CLINICAL_ROLES.
export const PRESCRIPTION_TEMPLATE_WRITE_ROLES: ClinicRole[] = [
  ClinicRole.ADMIN,
];

// Presupuesto imprimible del plan (DX-012) — LEER: los cuatro roles. Recepción
// lo imprime y lo archiva (es su trabajo en el mostrador) aunque no vea el
// resto del plan clínico. ACEPTARLO con firma sigue las reglas del plan:
// CLINICAL_ROLES.
export const TREATMENT_PLAN_QUOTE_READ_ROLES: ClinicRole[] = [
  ClinicRole.DENTIST,
  ClinicRole.ASSISTANT,
  ClinicRole.RECEPTION,
  ClinicRole.ADMIN,
];

// Registro de auditoría (DX-009) — LEER: solo gestión. Lleva IP y user agent
// de cada acceso, que solo ve ADMIN.
export const AUDIT_READ_ROLES: ClinicRole[] = [ClinicRole.ADMIN];
// Decidir el plan (DX-040) — PRESENTARLO al paciente y ACEPTARLO (también con
// firma, DX-012): odontólogo y ADMIN. La asistente lo ve y lo prepara
// (CLINICAL_ROLES), pero no lo acepta en nombre del doctor; recepción, nada.
// Mismo conjunto que `PLAN_DECISION_ROLES` del dominio, que lo aplica al PATCH
// de estado (abierto a CLINICAL_ROLES).
export const TREATMENT_PLAN_DECISION_ROLES: ClinicRole[] = [
  ClinicRole.DENTIST,
  ClinicRole.ADMIN,
];

// Marcar un plan presentado como RECHAZADO con su motivo (DX-040): quien decide
// el plan y, además, recepción, que llama al paciente desde «Presupuestos por
// seguir» y anota por qué no siguió. La asistente, no.
export const TREATMENT_PLAN_REJECT_ROLES: ClinicRole[] = [
  ClinicRole.DENTIST,
  ClinicRole.RECEPTION,
  ClinicRole.ADMIN,
];

// Presupuestos por seguir (DX-040): la lista de llamadas de recepción y de la
// administración, con montos y teléfonos. Mismo criterio que PAYMENT_ROLES.
export const TREATMENT_PLAN_FOLLOW_UP_ROLES: ClinicRole[] = [
  ClinicRole.ADMIN,
  ClinicRole.RECEPTION,
];

// Retención de la HC (DX-039): archivar un paciente, cambiar su
// retención extendida, la supresión parcial y la lista de historias que salen
// de retención. Solo gestión: quien responde de la conservación de la
// historia clínica es el titular de la clínica.
export const PATIENT_RETENTION_ROLES: ClinicRole[] = [ClinicRole.ADMIN];

// Cartera por antigüedad (DX-145): la lista de cobro con importes y teléfonos
// de muchos pacientes. Mismo dato financiero que PAYMENT_ROLES: la ven y la
// trabajan la administración y recepción; DENTIST/ASSISTANT, no.
export const RECEIVABLES_ROLES: ClinicRole[] = [
  ClinicRole.ADMIN,
  ClinicRole.RECEPTION,
];

// Exportar la cartera a CSV (DX-145): un dato personal de muchos pacientes
// fuera del sistema. Solo gestión, y queda auditado.
export const RECEIVABLES_EXPORT_ROLES: ClinicRole[] = [ClinicRole.ADMIN];

// Registro de implantes (DX-191) — VER la sección de la ficha e IMPRIMIR la
// tarjeta de implante: los cuatro roles. Recepción entrega la tarjeta en el
// mostrador (como el presupuesto, DX-012), aunque no registre clínica.
export const IMPLANT_READ_ROLES: ClinicRole[] = [
  ClinicRole.DENTIST,
  ClinicRole.ASSISTANT,
  ClinicRole.RECEPTION,
  ClinicRole.ADMIN,
];

// REGISTRAR y ANULAR un implante (y el autocompletar de fabricantes): quien lo
// coloca (odontólogo) y gestión. Anular, además, solo el autor o un ADMIN (lo
// comprueba el caso de uso). Asistente y recepción, no.
export const IMPLANT_WRITE_ROLES: ClinicRole[] = [
  ClinicRole.DENTIST,
  ClinicRole.ADMIN,
];

// «¿Quién recibió este lote?» y su CSV (DX-191): datos personales de muchos
// pacientes para una retirada de lote. Solo gestión, y queda auditado.
export const IMPLANT_LOT_SEARCH_ROLES: ClinicRole[] = [ClinicRole.ADMIN];

// Cobranza (DX-150): registrar gestiones y compromisos de pago y leerlos en la
// ficha. Mismo dato financiero que la cartera: ADMIN y RECEPTION. DENTIST y
// ASSISTANT solo ven la marca «Saldo vencido» (sin importe) en la agenda y en
// la cabecera de la ficha.
export const COLLECTION_ROLES: ClinicRole[] = [
  ClinicRole.ADMIN,
  ClinicRole.RECEPTION,
];

// Política de descuentos (DX-204) — LEERLA: quienes editan ítems de plan
// (CLINICAL_ROLES), para que el formulario avise del tope y del motivo antes de
// enviar; la frontera es el servidor. CAMBIARLA: solo gestión.
export const DISCOUNT_POLICY_READ_ROLES: ClinicRole[] = [
  ClinicRole.DENTIST,
  ClinicRole.ASSISTANT,
  ClinicRole.ADMIN,
];
export const DISCOUNT_POLICY_WRITE_ROLES: ClinicRole[] = [ClinicRole.ADMIN];

// Informe «Descuentos» y su CSV (DX-204): lo que se regala, por profesional y
// sede, con nombres de pacientes. Solo gestión, y queda auditado.
export const DISCOUNT_REPORT_ROLES: ClinicRole[] = [ClinicRole.ADMIN];
// Informe «Retratamientos» y su CSV (DX-217): lo que se rehace y se deja de
// cobrar, por profesional. Solo gestión.
export const REDO_REPORT_ROLES: ClinicRole[] = [ClinicRole.ADMIN];
// Caja por turno (DX-027): abrir, cerrar y consultar las cajas es del
// mostrador y de la gestión (mismo dato financiero que PAYMENT_ROLES). ADMIN
// ve todas; RECEPTION solo abre, cierra y ve las suyas (lo aplica el caso de
// uso). Reabrir un cierre, corregirlo con un ajuste y cambiar los ajustes de
// caja de la clínica: solo ADMIN.
export const CASH_SESSION_ROLES: ClinicRole[] = [
  ClinicRole.ADMIN,
  ClinicRole.RECEPTION,
];
export const CASH_SESSION_ADMIN_ROLES: ClinicRole[] = [ClinicRole.ADMIN];

// Indicaciones postoperatorias (DX-222) — LEER las plantillas y ENTREGARLAS:
// los cuatro roles; recepción entrega las indicaciones en el mostrador, como
// el presupuesto y la tarjeta de implante. Crear, editar, desactivar y cargar
// las plantillas de ejemplo: solo gestión.
export const POSTOP_ROLES: ClinicRole[] = [
  ClinicRole.DENTIST,
  ClinicRole.ASSISTANT,
  ClinicRole.RECEPTION,
  ClinicRole.ADMIN,
];
export const POSTOP_TEMPLATE_WRITE_ROLES: ClinicRole[] = [ClinicRole.ADMIN];

// Documentos del paciente (DX-151) — ver, descargar y SUBIR: los cuatro roles
// (recepción escanea remisiones y consentimientos firmados en el mostrador).
// ANULAR también llega a los cuatro por la ruta, pero solo lo hace quien lo
// subió o un ADMIN (lo comprueba el caso de uso: 403).
export const PATIENT_DOCUMENT_ROLES: ClinicRole[] = [
  ClinicRole.DENTIST,
  ClinicRole.ASSISTANT,
  ClinicRole.RECEPTION,
  ClinicRole.ADMIN,
];
// Series fotográficas (DX-444) — crear, poner fotos y anular: el personal
// clínico (anular, solo quien la creó o un ADMIN: 403 del caso de uso). Leer,
// quien lee los documentos (PATIENT_DOCUMENT_ROLES).
export const PHOTO_SERIES_WRITE_ROLES: ClinicRole[] = [
  ClinicRole.DENTIST,
  ClinicRole.ASSISTANT,
  ClinicRole.ADMIN,
];
// Horario de cada profesional por sede (DX-233) — LEERLO (editor, cuadrante,
// sombreado de la agenda): los cuatro roles de agenda (APPOINTMENT_ROLES).
// Escribir el semanal, las excepciones por fecha y el modo estricto de la
// clínica: solo gestión.
export const PROVIDER_SCHEDULE_WRITE_ROLES: ClinicRole[] = [ClinicRole.ADMIN];
// Vigencia de la anamnesis de la clínica (DX-247) — LEERLA: los cuatro roles
// de agenda (APPOINTMENT_ROLES). Cambiarla: solo gestión.
export const ANAMNESIS_SETTINGS_WRITE_ROLES: ClinicRole[] = [ClinicRole.ADMIN];
// Mayoría de edad de la clínica (DX-328) — LEERLA: los cuatro roles
// (PATIENT_ROLES). Cambiarla: solo gestión.
export const CLINIC_SETTINGS_WRITE_ROLES: ClinicRole[] = [ClinicRole.ADMIN];
// Tasa de cambio (DX-374) — LEER las tasas del día y convertir: los cuatro
// roles (todos cobran y ven saldos). La fuente de la tasa de la clínica y las
// tasas manuales (verlas, registrarlas): solo gestión.
export const EXCHANGE_RATE_READ_ROLES: ClinicRole[] = [
  ClinicRole.ADMIN,
  ClinicRole.DENTIST,
  ClinicRole.ASSISTANT,
  ClinicRole.RECEPTION,
];
export const EXCHANGE_RATE_SETTINGS_ROLES: ClinicRole[] = [ClinicRole.ADMIN];
// DX-586: «Actualizar tasa» del menú: quien cobra (los mismos roles que
// registran abonos, PAYMENT_ROLES).
export const EXCHANGE_RATE_REFRESH_ROLES: ClinicRole[] = PAYMENT_ROLES;
// Importación de pacientes desde CSV/XLSX (DX-107) — todas las rutas
// (plantilla, validar, confirmar, ver, informe, historial, deshacer): solo
// gestión. Escribe miles de fichas de golpe y el informe lleva datos de
// pacientes.
export const PATIENT_IMPORT_ROLES: ClinicRole[] = [ClinicRole.ADMIN];
// Conciliación de transferencias y pagos móviles contra el extracto del banco
// (DX-571) — cuentas, importar el extracto, las cuatro listas, emparejar y
// deshacer: solo gestión. El extracto trae datos de terceros.
export const BANK_RECONCILIATION_ROLES: ClinicRole[] = [ClinicRole.ADMIN];

/** DX-588: Ajustes › Pantallas de sala de espera (crear, ajustar y revocar). */
export const WAITING_ROOM_SCREEN_ROLES: ClinicRole[] = [ClinicRole.ADMIN];
/** DX-265: Ajustes › Llegada de pacientes (ventana de «Ya llegué» y QR de la sede). */
export const CHECK_IN_SETTINGS_ROLES: ClinicRole[] = [ClinicRole.ADMIN];
// Gastos de la sede y salidas de caja menor (DX-274) — la gestión (lista,
// detalle, alta, edición, anulación, pagos, soporte, resumen y CSV): solo
// ADMIN. CAPTURA: recepción también pide la autorización de subida del soporte
// (la usa al registrar una salida de caja), ve las sugerencias de proveedor y
// lee las categorías para el selector.
export const EXPENSE_ROLES: ClinicRole[] = [ClinicRole.ADMIN];
export const EXPENSE_CAPTURE_ROLES: ClinicRole[] = [
  ClinicRole.ADMIN,
  ClinicRole.RECEPTION,
];
// Anamnesis por enlace (DX-099) — CREAR el enlace, verlo en la ficha y
// ANULARLO: los cuatro roles; recepción es quien de hecho lo manda. VER la
// bandeja y las respuestas (dato clínico): CLINICAL_ROLES, recepción no.
// ACEPTAR (crea una versión de la HC) y RECHAZAR: el odontólogo y gestión; la
// asistente la prepara pero no firma la HC en nombre del doctor.
export const ANAMNESIS_REQUEST_ROLES: ClinicRole[] = [
  ClinicRole.DENTIST,
  ClinicRole.ASSISTANT,
  ClinicRole.RECEPTION,
  ClinicRole.ADMIN,
];
// Firma a distancia (DX-243) — ENVIAR un consentimiento a firmar por enlace,
// ver su estado en la ficha y ANULARLO: los cuatro roles, como la anamnesis
// por enlace (recepción lo envía antes de la cita). La lista no lleva el
// texto del documento. FIRMAR como profesional: CONSENT_PROFESSIONAL_ROLES
// (DX-421: odontólogo y ADMIN).
export const SIGNATURE_REQUEST_ROLES: ClinicRole[] = [
  ClinicRole.DENTIST,
  ClinicRole.ASSISTANT,
  ClinicRole.RECEPTION,
  ClinicRole.ADMIN,
];
export const ANAMNESIS_REVIEW_DECISION_ROLES: ClinicRole[] = [
  ClinicRole.DENTIST,
  ClinicRole.ADMIN,
];
// Reportes de gestión (DX-014): «Comparar sedes» y su CSV. Producción, cobros,
// citas y ocupación de todas las sedes, frente a otro período: la mirada del
// dueño. Solo gestión, como el dashboard (DASHBOARD_ROLES).
export const REPORT_ROLES: ClinicRole[] = [ClinicRole.ADMIN];

// «Rentabilidad por sede» (DX-410): ingresos − gastos de cada sede. Junta el
// dato financiero de los abonos y el de los gastos (EXPENSE_ROLES, solo
// ADMIN): la mirada del dueño. No hay todavía un permiso de «reportes
// financieros» aparte de los roles: el día que lo haya, se añade aquí. Las
// sedes las acota el claim `loc` (DX-089).
export const PROFITABILITY_REPORT_ROLES: ClinicRole[] = [ClinicRole.ADMIN];

// «Producción por procedimiento» (DX-423): ADMIN ve la de todo el equipo; un
// DENTIST, solo la suya (lo acota el caso de uso). Asistente y recepción no.
export const PRODUCTION_REPORT_ROLES: ClinicRole[] = [
  ClinicRole.DENTIST,
  ClinicRole.ADMIN,
];

// «Embudo de presupuestos» (DX-558): ADMIN ve toda la clínica; un DENTIST,
// solo los presupuestos que elaboró (lo acota el caso de uso). Quien tenga
// FINANCIAL_REPORTS_VIEW (DX-090, `@AllowPermissions` en cada ruta) ve toda
// la clínica. El CSV, solo ADMIN (QUOTE_FUNNEL_CSV_ROLES).
export const QUOTE_FUNNEL_REPORT_ROLES: ClinicRole[] = [
  ClinicRole.DENTIST,
  ClinicRole.ADMIN,
];
export const QUOTE_FUNNEL_CSV_ROLES: ClinicRole[] = [ClinicRole.ADMIN];

// «Producción agendada y previsión del mes» (DX-567): ADMIN ve toda la
// clínica; un DENTIST, solo sus citas y lo que realizó (lo acota el caso de
// uso). Quien tenga FINANCIAL_REPORTS_VIEW (DX-090, `@AllowPermissions` en
// cada ruta) ve toda la clínica. Recepción y asistente no ven importes: nada.
export const SCHEDULED_PRODUCTION_REPORT_ROLES: ClinicRole[] = [
  ClinicRole.DENTIST,
  ClinicRole.ADMIN,
];

// «Cobrado sin imputar / a cuenta» (DX-399): los abonos que todavía no cubren
// ningún ítem del plan, de muchos pacientes. Dato financiero como los abonos
// (PAYMENT_ROLES): lo trabajan la administración y recepción (y recepción
// puede exportarlo: no lleva teléfonos); DENTIST/ASSISTANT, no.
export const UNALLOCATED_PAYMENTS_ROLES: ClinicRole[] = [
  ClinicRole.ADMIN,
  ClinicRole.RECEPTION,
];

// «Pendiente de cerrar» (DX-439): el desenlace de las citas pasadas es del
// mostrador (RECEPTION, de sus sedes); la evolución y el tratamiento sin
// marcar, del odontólogo (solo sus citas); ADMIN ve todo. La asistente no
// tiene lista propia. Lo acota por sección el caso de uso.
export const CLOSING_QUEUE_ROLES: ClinicRole[] = [
  ClinicRole.ADMIN,
  ClinicRole.DENTIST,
  ClinicRole.RECEPTION,
];

// Medios de pago de la clínica (DX-377) — crear y editar: solo gestión.
// Leerlos (selector del modal de abono): PAYMENT_ROLES.
export const PAYMENT_METHOD_WRITE_ROLES: ClinicRole[] = [ClinicRole.ADMIN];

// Anestesia local en la evolución (DX-307) — REGISTRARLA y previsualizar la
// dosis: quien la aplica (odontólogo) y gestión. La asistente la ve
// (CLINICAL_ROLES) pero no la registra; recepción, nada. El catálogo de
// anestésicos: leerlo, CLINICAL_ROLES; crear, editar y cargar los sugeridos,
// solo gestión.
export const ANESTHESIA_WRITE_ROLES: ClinicRole[] = [
  ClinicRole.DENTIST,
  ClinicRole.ADMIN,
];
export const ANESTHETIC_CATALOG_WRITE_ROLES: ClinicRole[] = [ClinicRole.ADMIN];

// Hoja de sedación en la evolución (DX-407) — valoración previa, checklist,
// fármacos y egreso: quien seda (odontólogo) y gestión. Las tomas de
// constantes, además, la asistente que monitoriza. En esta porción la
// asistente las registra en todas las clínicas; DX-409 lo hará configurable
// por clínica. Leer la hoja: CLINICAL_ROLES; recepción, nada.
export const SEDATION_WRITE_ROLES: ClinicRole[] = [
  ClinicRole.DENTIST,
  ClinicRole.ADMIN,
];
export const SEDATION_VITALS_ROLES: ClinicRole[] = [
  ClinicRole.DENTIST,
  ClinicRole.ADMIN,
  ClinicRole.ASSISTANT,
];

// Agenda de contingencia por sede (DX-339) — descargar el PDF de hoy y mañana
// y la copia nocturna: quien recibe y llama a los pacientes si cae el sistema
// (recepción) y gestión. Odontólogos y asistentes no: lleva los teléfonos de
// todos los pacientes del día.
export const CONTINGENCY_AGENDA_ROLES: ClinicRole[] = [
  ClinicRole.ADMIN,
  ClinicRole.RECEPTION,
];

// Recall (DX-015): la lista de llamada y sus contactos son trabajo del
// mostrador: ADMIN y RECEPTION. Fijar el intervalo o pausar el recall de un
// paciente es una decisión clínica: CLINICAL_ROLES. El bloque de la ficha lo
// leen los cuatro roles (sin datos clínicos).
export const RECALL_LIST_ROLES: ClinicRole[] = [
  ClinicRole.ADMIN,
  ClinicRole.RECEPTION,
];
export const RECALL_INTERVAL_ROLES: ClinicRole[] = [...CLINICAL_ROLES];
// DX-015-bis (porción 3, D15): «Programar recall» con el intervalo por defecto
// del tipo (`POST /patients/:id/recalls/default`). Recepción despide al
// paciente y llama a los de la lista, así que también lo crea; elegir otro
// intervalo, editarlo o reactivarlo sigue siendo clínico (el PUT).
export const RECALL_DEFAULT_ROLES: ClinicRole[] = [
  ...new Set([...RECALL_LIST_ROLES, ...CLINICAL_ROLES, ClinicRole.RECEPTION]),
];
// DX-015-bis: los tipos de recall de la clínica (Ajustes › Recall) — crear,
// editar, desactivar, retirar y fijar sus disparadores: solo gestión, como
// los tipos de cita. Leerlos: APPOINTMENT_ROLES.
export const RECALL_TYPE_WRITE_ROLES: ClinicRole[] = [ClinicRole.ADMIN];
// DX-391: avisos automáticos de recall por sede (Ajustes › Recall), leer y
// escribir: solo ADMIN, como los intentos (`recall-settings`).
export const RECALL_NOTICE_SETTINGS_ROLES: ClinicRole[] = [ClinicRole.ADMIN];

// DX-342: paso a la mayoría de edad. La lista «Pasan a la mayoría de edad» y
// la revisión (a quién van los avisos del paciente ya adulto) son trabajo de
// mostrador: ADMIN + RECEPTION. El estado del aviso de la ficha lo leen los 4
// roles (PATIENT_ROLES), como los responsables.
export const MAJORITY_REVIEW_ROLES: ClinicRole[] = [
  ClinicRole.ADMIN,
  ClinicRole.RECEPTION,
];

// Certificados del paciente (DX-306) — ver la lista, imprimir y emitir el
// JUSTIFICANTE de asistencia: los cuatro roles (recepción lo entrega en el
// mostrador). El certificado de REPOSO solo lo emiten DENTIST y ADMIN con
// registro profesional, y su diagnóstico solo lo ven los roles clínicos y
// quien lo emitió: lo decide el caso de uso. Ajustes: CLINIC_SETTINGS_WRITE_ROLES.
export const CERTIFICATE_ROLES: ClinicRole[] = [
  ClinicRole.DENTIST,
  ClinicRole.ASSISTANT,
  ClinicRole.RECEPTION,
  ClinicRole.ADMIN,
];

// Órdenes de estudios y referencias externas (DX-572) — ver, imprimir sin la
// nota, ligar y desligar el resultado y enviar la copia: los cuatro roles
// (recepción suele subir la radiografía). Emitir (DENTIST/ADMIN), anular
// (ADMIN o quien la emitió), ver la nota clínica (roles clínicos) y desligar
// (roles clínicos o quien lo ligó): lo decide el caso de uso.
export const EXTERNAL_ORDER_ROLES: ClinicRole[] = [
  ClinicRole.DENTIST,
  ClinicRole.ASSISTANT,
  ClinicRole.RECEPTION,
  ClinicRole.ADMIN,
];

// DX-572: plantillas, ajustes y sugerencias de destinatario de las órdenes:
// lectura para los roles clínicos; escritura de plantillas y ajustes, ADMIN.
export const EXTERNAL_ORDER_CONFIG_READ_ROLES: ClinicRole[] = [
  ...CLINICAL_ROLES,
];
export const EXTERNAL_ORDER_CONFIG_WRITE_ROLES: ClinicRole[] = [
  ClinicRole.ADMIN,
];

// Ortodoncia (DX-190). El caso y sus controles son historia clínica: la
// pestaña de la ficha la leen los roles clínicos (recepción no); abren,
// editan y cierran el caso y registran controles quienes atienden (DENTIST y
// ADMIN, como los implantes). La lista de seguimiento (atrasados y sin
// próxima cita) es para llamar y agendar: los 4 roles. Los ajustes los leen
// todos (la web decide si enseña el módulo) y solo ADMIN los cambia.
export const ORTHO_READ_ROLES: ClinicRole[] = [...CLINICAL_ROLES];
export const ORTHO_WRITE_ROLES: ClinicRole[] = [
  ClinicRole.DENTIST,
  ClinicRole.ADMIN,
];
export const ORTHO_FOLLOW_UP_ROLES: ClinicRole[] = [
  ClinicRole.DENTIST,
  ClinicRole.ASSISTANT,
  ClinicRole.RECEPTION,
  ClinicRole.ADMIN,
];
/**
 * DX-285: la cuenta del caso (honorario, realizado, pagado, saldo) no es
 * historia clínica: la leen los cuatro roles (recepción cobra). Editar el
 * honorario y registrar entregas de alineadores, ORTHO_WRITE_ROLES.
 */
export const ORTHO_ACCOUNT_READ_ROLES: ClinicRole[] = [
  ClinicRole.DENTIST,
  ClinicRole.ASSISTANT,
  ClinicRole.RECEPTION,
  ClinicRole.ADMIN,
];
export const ORTHO_SETTINGS_READ_ROLES: ClinicRole[] = [
  ...ORTHO_FOLLOW_UP_ROLES,
];
export const ORTHO_SETTINGS_WRITE_ROLES: ClinicRole[] = [ClinicRole.ADMIN];

// Laboratorio dental (DX-017). El catálogo de laboratorios y servicios lo
// leen los 4 roles (selectores) y solo ADMIN lo cambia (y ve el precio de
// referencia). Las órdenes las leen los 4 (recepción sin color, material ni
// instrucciones: datos de salud). Crean, cambian el contenido y anulan quienes
// prescriben (ADMIN y DENTIST); envían y reciben también recepción, que
// además puede cambiar solo la fecha prometida y la cita de colocación;
// marcan «Revisada» ADMIN y DENTIST. La orden impresa (la prescripción
// completa): los roles clínicos.
export const LAB_CATALOG_READ_ROLES: ClinicRole[] = [
  ClinicRole.DENTIST,
  ClinicRole.ASSISTANT,
  ClinicRole.RECEPTION,
  ClinicRole.ADMIN,
];
export const LAB_CATALOG_WRITE_ROLES: ClinicRole[] = [ClinicRole.ADMIN];
export const LAB_ORDER_READ_ROLES: ClinicRole[] = [...LAB_CATALOG_READ_ROLES];
export const LAB_ORDER_WRITE_ROLES: ClinicRole[] = [
  ClinicRole.DENTIST,
  ClinicRole.ADMIN,
];
/** PATCH: la ruta admite recepción; el caso de uso le limita los campos. */
export const LAB_ORDER_PATCH_ROLES: ClinicRole[] = [
  ClinicRole.DENTIST,
  ClinicRole.RECEPTION,
  ClinicRole.ADMIN,
];
export const LAB_ORDER_SEND_ROLES: ClinicRole[] = [...LAB_ORDER_PATCH_ROLES];
export const LAB_ORDER_RECEIVE_ROLES: ClinicRole[] = [...LAB_ORDER_PATCH_ROLES];
export const LAB_ORDER_CHECK_ROLES: ClinicRole[] = [
  ClinicRole.DENTIST,
  ClinicRole.ADMIN,
];
/** DX-018-bis: el costo del laboratorio (dinero de la clínica): solo ADMIN. */
export const LAB_ORDER_COST_ROLES: ClinicRole[] = [ClinicRole.ADMIN];
export const LAB_ORDER_PRINT_ROLES: ClinicRole[] = [...CLINICAL_ROLES];

// «Honorarios de odontólogos» (DX-018): datos financieros. ADMIN (con todas
// las sedes) configura las reglas, previsualiza, cierra y consulta; un
// DENTIST solo ve lo suyo (su vista previa y sus liquidaciones), y lo acota el
// caso de uso. Asistente y recepción no.
export const COMMISSION_READ_ROLES: ClinicRole[] = [
  ClinicRole.DENTIST,
  ClinicRole.ADMIN,
];
export const COMMISSION_WRITE_ROLES: ClinicRole[] = [ClinicRole.ADMIN];

// Control postoperatorio (DX-566) — la lista de llamadas del día y su
// contador: los 4 roles (recepción llama, sin procedimiento, intentos ni
// notas). Registrar el desenlace (queda en la historia): CLINICAL_ROLES.
export const POST_OP_CHECK_LIST_ROLES: ClinicRole[] = [
  ClinicRole.DENTIST,
  ClinicRole.ASSISTANT,
  ClinicRole.RECEPTION,
  ClinicRole.ADMIN,
];

// Prospectos (DX-556): la bandeja comercial de interesados antes de ser
// paciente — alta, etapas, notas, conversión, informe y el catálogo de
// motivos para el selector: ADMIN y recepción. Datos personales sin
// relación asistencial: los roles clínicos no los ven.
export const LEAD_ROLES: ClinicRole[] = [
  ClinicRole.ADMIN,
  ClinicRole.RECEPTION,
];
// Ajustes de prospectos (retención) y motivos propios: solo ADMIN.
export const LEAD_ADMIN_ROLES: ClinicRole[] = [ClinicRole.ADMIN];

// Tareas internas (DX-201): los cuatro roles se pasan encargos (recepción al
// doctor y al revés); cada uno ve las de sus sedes y, si son de un paciente,
// solo con el paciente vivo (la regla de la ficha).
export const STAFF_TASK_ROLES: ClinicRole[] = [
  ClinicRole.DENTIST,
  ClinicRole.ASSISTANT,
  ClinicRole.RECEPTION,
  ClinicRole.ADMIN,
];

// Libro de esterilización (DX-192): registrar cargas, liberarlas o
// rechazarlas, anotar el biológico y usar paquetes en una cita, el personal
// clínico (el ASSISTANT lleva el autoclave); recepción no lo lee. Autoclaves,
// la frecuencia del biológico y la lista de afectados por un positivo (datos
// de pacientes): solo ADMIN.
export const STERILIZATION_ROLES: ClinicRole[] = [
  ClinicRole.DENTIST,
  ClinicRole.ASSISTANT,
  ClinicRole.ADMIN,
];
export const STERILIZATION_ADMIN_ROLES: ClinicRole[] = [ClinicRole.ADMIN];

// «¿Cómo nos conoció?» (DX-172). El catálogo lo lee quien da de alta o edita
// pacientes (PATIENT_ROLES); lo cambia solo gestión. El informe de captación
// (pacientes nuevos y lo cobrado por fuente): ADMIN, o quien tenga
// FINANCIAL_REPORTS_VIEW (DX-090, `@AllowPermissions` en la ruta). El CSV,
// solo ADMIN.
export const PATIENT_SOURCE_WRITE_ROLES: ClinicRole[] = [ClinicRole.ADMIN];
export const ACQUISITION_REPORT_ROLES: ClinicRole[] = [ClinicRole.ADMIN];
export const ACQUISITION_CSV_ROLES: ClinicRole[] = [ClinicRole.ADMIN];
// DX-557: lo invertido en captación y su retorno. Solo ADMIN, sin permiso
// extra que lo abra.
export const ACQUISITION_SPEND_ROLES: ClinicRole[] = [ClinicRole.ADMIN];

// «Profesionales» e «Inasistencias» (DX-304): ADMIN o quien tenga
// FINANCIAL_REPORTS_VIEW (DX-090, `@AllowPermissions` en cada ruta) ve toda la
// clínica; un DENTIST, solo su fila y las citas de su agenda (lo acota el caso
// de uso). Recepción y asistente, no. El CSV de inasistencias lleva nombres
// de pacientes: solo ADMIN (NO_SHOWS_CSV_ROLES).
export const PROFESSIONAL_REPORT_ROLES: ClinicRole[] = [
  ClinicRole.DENTIST,
  ClinicRole.ADMIN,
];
export const NO_SHOWS_CSV_ROLES: ClinicRole[] = [ClinicRole.ADMIN];

/** DX-053: pedir, ver y descargar la exportación de los datos de la clínica. */
export const CLINIC_EXPORT_ROLES: ClinicRole[] = [ClinicRole.ADMIN];

// «Retención» (DX-260): ADMIN o quien tenga FINANCIAL_REPORTS_VIEW (DX-090,
// `@AllowPermissions` en cada ruta; así la recepción puede verla si se le
// concede). Odontólogo y asistente, no. El CSV de una lista lleva nombres y
// teléfonos de pacientes: solo ADMIN (RETENTION_PATIENTS_CSV_ROLES).
export const RETENTION_REPORT_ROLES: ClinicRole[] = [ClinicRole.ADMIN];
export const RETENTION_PATIENTS_CSV_ROLES: ClinicRole[] = [ClinicRole.ADMIN];

// «Tiempos» (DX-275): espera, duración real y ocupación de la agenda. ADMIN
// ve todo el equipo; un DENTIST, solo lo suyo (lo acota el caso de uso).
// Recepción y asistente, no; tampoco con FINANCIAL_REPORTS_VIEW: no es un
// reporte financiero.
export const TIMING_REPORT_ROLES: ClinicRole[] = [
  ClinicRole.DENTIST,
  ClinicRole.ADMIN,
];

// Encuesta de satisfacción (DX-171): los ajustes por sede y el informe
// «Satisfacción» (NPS y comentarios), solo ADMIN. El estado de la encuesta de
// una cita y mandarla por WhatsApp: APPOINTMENT_ROLES (recepción la manda
// desde la cita; la nota y el comentario nunca salen ahí).
export const SATISFACTION_SURVEY_SETTINGS_ROLES: ClinicRole[] = [
  ClinicRole.ADMIN,
];
export const SATISFACTION_REPORT_ROLES: ClinicRole[] = [ClinicRole.ADMIN];

/** DX-578: Ajustes › Integraciones (claves de la API y avisos). */
export const INTEGRATIONS_ROLES: ClinicRole[] = [ClinicRole.ADMIN];

// Planes de la clínica para pacientes (DX-206): los define solo ADMIN; da de
// alta, da de baja en plazo y ve los planes quien cobra. El estado, lo que
// queda incluido y las cuotas de un paciente, los cuatro roles (como sus
// planes de tratamiento). Anular una cuota y el informe, solo ADMIN.
export const MEMBERSHIP_PLAN_WRITE_ROLES: ClinicRole[] = [ClinicRole.ADMIN];
export const MEMBERSHIP_ENROLL_ROLES: ClinicRole[] = [
  ClinicRole.ADMIN,
  ClinicRole.RECEPTION,
];
export const MEMBERSHIP_READ_ROLES: ClinicRole[] = [...PATIENT_ROLES];
export const MEMBERSHIP_CHARGE_VOID_ROLES: ClinicRole[] = [ClinicRole.ADMIN];
export const MEMBERSHIP_REPORT_ROLES: ClinicRole[] = [ClinicRole.ADMIN];
