/**
 * Límites de peticiones (rate limiting) por política, configurables por
 * entorno. Cada política tiene `RATE_LIMIT_<POLÍTICA>_LIMIT` (peticiones) y
 * `RATE_LIMIT_<POLÍTICA>_TTL_MS` (ventana en ms); ver `.env.example`.
 *
 * El límite se cuenta POR RUTA: las rutas que comparten política tienen cada
 * una su propio balde (p. ej. 20/min en register y otros 20/min en
 * register/verify).
 *
 * - global:        cada ruta, por IP (salvo las sondas /health y
 *                  /health/ready, con @SkipThrottle en HealthController, y la
 *                  marca por host, que tiene los dos baldes propios de abajo). Red
 *                  de seguridad contra abuso/scraping, holgada porque una
 *                  clínica entera suele salir por UNA IP (NAT).
 * - auth:          register y su verificación; por IP.
 * - subdomain-check: ¿está libre esta dirección web? (`GET
 *                  /public/subdomains/:slug/availability`), por IP. La web
 *                  pregunta con debounce mientras se escribe en el registro;
 *                  30/min da para escribir y corregir, y frena a quien barra
 *                  direcciones (aunque libre/ocupada ya es público: es el host).
 * - refresh:       renovar sesión; por IP. Holgado: la web renueva en cada
 *                  carga de página (DX-062) y una clínica sale por UNA IP; el
 *                  refresh es un JWT firmado, no hay nada que adivinar.
 * - login-burst:   login, por IP. Solo frena avalanchas (cada intento paga
 *                  argon2): cuenta también los aciertos, así que es holgado
 *                  para una clínica entera tras NAT. La fuerza bruta la corta
 *                  el bloqueo por FALLOS de la BD (DX-048,
 *                  `modules/auth/domain/login-lockout.ts`), que vale entre
 *                  réplicas y no cuenta los logins correctos.
 * - invitation:    ver y aceptar invitación por token; por IP (enumeración).
 * - password:      cambio de contraseña, por IP+usuario (contraseña actual).
 * - confirmation:  ver y responder el enlace público de confirmación de cita
 *                  (DX-005); por IP (enumeración de tokens).
 * - invitation-email: invitar y reenviar invitación (DX-088), por clínica +
 *                  usuario (no por IP): cada una manda un email. Primera
 *                  barrera, en memoria de cada réplica; los topes que valen
 *                  entre réplicas están en la BD (EmailOutbox.assertWithinQuota).
 * - password-reset: pedir el enlace, comprobarlo y restablecer la contraseña
 *                  (DX-010); por IP (enumeración de tokens y bombardeo de
 *                  emails). Los topes por destinatario del email están en la
 *                  BD y no se notan en la respuesta (siempre 202).
 * - direct-upload: pedir la autorización de subida directa al bucket
 *                  (`POST …/documents/upload-url`, DX-259), por clínica +
 *                  usuario, como invitation-email: cada una firma un POST
 *                  para subir hasta 20 MB.
 * - anamnesis:     ver y enviar el cuestionario público de anamnesis
 *                  (DX-099), por IP (enumeración de tokens).
 * - anamnesis-token: las mismas rutas, por TOKEN (sin IP): un mismo enlace no
 *                  admite ráfagas de reintentos aunque cambie la IP. La clave
 *                  es el hash del token, nunca el token.
 * - signature:     las rutas públicas de la firma a distancia (DX-243: ver el
 *                  enlace, pedir y verificar el código, ver y firmar el
 *                  documento), por IP (enumeración de tokens).
 * - signature-token: las mismas rutas, por TOKEN (sin IP), como
 *                  anamnesis-token: un mismo enlace no admite ráfagas aunque
 *                  cambie la IP. Los 5 intentos del código son aparte (BD).
 * - slot-offer:    las rutas públicas de la oferta de hueco (DX-435: ver,
 *                  aceptar y rechazar), por IP (enumeración de tokens).
 * - slot-token:    las mismas rutas, por TOKEN (sin IP), como
 *                  signature-token.
 * - copy-link:     las rutas públicas de la copia del PDF firmado (DX-443:
 *                  ver el enlace y descargar), por IP (enumeración de tokens).
 * - copy-token:    las mismas rutas, por TOKEN (sin IP), como slot-token.
 * - payment-link:  las rutas públicas del enlace de pago (DX-569: ver,
 *                  apertura, subir el comprobante y reportar), por IP
 *                  (enumeración de tokens).
 * - payment-link-token: las mismas rutas, por TOKEN (sin IP), como
 *                  copy-token. Variables: RATE_LIMIT_PAYMENT_LINK_TOKEN_*.
 * - patient-access: el portal del paciente (DX-101: verificar la fecha de
 *                  nacimiento, ver sus datos, confirmar una cita y salir),
 *                  por IP. Los 5 fallos de fecha son aparte (BD y espejo).
 * - patient-access-token: la verificación, por TOKEN (sin IP), como
 *                  payment-link-token.
 * - patient-access-accept: aceptar un presupuesto desde el portal
 *                  (DX-101-bis), por SESIÓN (la cookie del portal, sin IP),
 *                  además de `patient-access` por IP. Variables:
 *                  RATE_LIMIT_PATIENT_ACCESS_ACCEPT_*.
 * - public-files:  servir los avatares (`GET /files/avatars/:name`), por IP
 *                  (DX-259). Ruta anónima que llega al bucket; con la caché
 *                  del navegador (clave versionada, `immutable`) el uso
 *                  normal es bajo, así que frena a quien pida nombres al azar.
 * - patient-import: leer un fichero de importación de pacientes (inspect,
 *                  dry-run y hoja de saldos, SEC-046), por clínica + usuario
 *                  y con UN balde para las tres rutas (no uno por ruta):
 *                  cada lectura puede costar decenas de MB y segundos de CPU.
 *                  El tope de lecturas a la vez es aparte (`ImportReadSlotInterceptor`).
 * - exchange-rates: leer tasas (`GET /exchange/rates` y `/exchange/convert`,
 *                  SEC-054), por clínica + usuario y con UN balde para las
 *                  dos rutas. Primera barrera; lo que de verdad protege la
 *                  cuota del proveedor es el presupuesto de fallos de caché
 *                  de `ProviderRatesGate` (`EXCHANGE_PROVIDER_*`).
 * - exchange-header: la tasa del menú (`GET /exchange/header`, DX-584), por
 *                  clínica + usuario. Suave (60/min): la web la pide al
 *                  montar, al volver el foco, cada 5 min y por evento. Sus
 *                  fallos de caché gastan el mismo presupuesto del proveedor.
 * - caller-lookup: «¿Quién llama?» (`POST /patients/lookup-by-phone`, DX-224),
 *                  por clínica + usuario. Cada petición lee datos de
 *                  pacientes por un teléfono: frena a quien pruebe números
 *                  en bloque, y deja sobrado a una recepción que atiende
 *                  una llamada por minuto.
 * - prescription-verify: verificar una receta por el código de su QR
 *                  (`GET /public/prescriptions/:code`, DX-467), por IP: frena
 *                  el barrido de códigos (12 símbolos de 31, ~59 bits). 30/min
 *                  sobra para una farmacia que comprueba recetas a mano (o con
 *                  varias cajas tras una IP); un barrido no avanza.
 * - branding-host: la marca por host del render de servidor (`GET
 *                  /public/tenant/branding/by-host`, DX-555), por IP + HOST
 *                  normalizado (hash), SIN el balde global: todas esas
 *                  llamadas salen de la IP del servidor web, y con el global
 *                  un aluvión de hosts inventados dejaba sin marca a todas las
 *                  clínicas. Holgado (600/min): la web guarda cada host 30 s,
 *                  pero si un aluvión le vacía esa caché (LRU de 2000 hosts)
 *                  cada render de una clínica real vuelve a preguntar; 600/min
 *                  son 10 renders por segundo de UNA clínica. Por IP + host y
 *                  no solo por host: un cliente externo que machaque el host
 *                  de una clínica agota su balde, no el del servidor web.
 * - branding-miss: la misma ruta, por IP, pero solo cuentan los FALLOS (404:
 *                  host desconocido o mal formado). No es un limitador del
 *                  guard (el fallo se sabe tras la consulta): lo cuenta
 *                  `BrandingMissLimitInterceptor`. Enumerar es una ristra de
 *                  fallos y choca aquí; una clínica real es un acierto, nunca
 *                  lo gasta ni lo ve agotado.
 * - online-booking: las lecturas de la página pública de reserva (DX-016:
 *                  configuración y huecos), por IP y por ruta. 60/min deja
 *                  navegar días y profesionales; un barrido de la agenda no.
 * - online-booking-write: las escrituras de esa página (pedir y verificar el
 *                  código, reservar), por IP y por ruta: 10/min. El código
 *                  tiene además su tope de 5 fallos y de 5 envíos por hora.
 * - appointment-series: las citas en serie (DX-562: vista previa, crear,
 *                  cancelar y mover «esta y las siguientes»), por clínica +
 *                  usuario y con UN balde para todas las rutas: cada petición
 *                  revisa hasta 26 fechas (unas 10 consultas cada una). 30/min
 *                  sobra para quien arma una serie y ajusta la vista previa.
 *                  También buscar y crear el bloque familiar (DX-563).
 * - recall-batch:  «Registrar intento» de varios pacientes de la lista de
 *                  recall a la vez (DX-465: hasta 50 por petición, todos en
 *                  una transacción), por clínica + usuario. 30/min son 1.500
 *                  intentos: más de lo que un mostrador registra a mano.
 * - bank-statement: leer un extracto del banco para conciliar (DX-571:
 *                  inspección, vista previa y confirmación), por clínica +
 *                  usuario y con UN balde para las tres rutas, como
 *                  patient-import (SEC-046). El tope de lecturas a la vez es
 *                  el mismo de las importaciones (`ImportReadSlotInterceptor`).
 * - clinic-export: pedir y descargar la exportación de los datos de la
 *                  clínica (DX-053, volcado de datos de salud), por clínica +
 *                  usuario y con UN balde para las dos rutas. 10/min sobra
 *                  para quien pide una y la descarga; frena el martilleo. El
 *                  historial (que la web sondea) no cuenta.
 * - whatsapp-webhook: el webhook de WhatsApp Business (DX-126, `GET` y
 *                  `POST /public/whatsapp/webhook`), por IP. Lo llama Meta
 *                  desde pocas IPs con ráfagas de estados (enviado,
 *                  entregado, leído por mensaje): 600/min. Lo que de verdad
 *                  protege es la firma HMAC, que se comprueba antes de nada.
 * - waiting-room:  el tablero público de la pantalla de sala de espera
 *                  (DX-588, `GET /public/waiting-room/:token`), por IP. Cada
 *                  televisor sondea cada ~8 s (7,5/min); 120/min deja hasta
 *                  ~15 pantallas tras el NAT de una clínica y frena el barrido
 *                  de tokens. Variables: RATE_LIMIT_WAITING_ROOM_*.
 * - waiting-room-token: la misma ruta, por TOKEN (hash, sin IP), como
 *                  payment-link-token: 30/min es 4 veces el sondeo de una
 *                  pantalla (deja reintentos y una pestaña de más), y una
 *                  pantalla filtrada no admite ráfagas aunque cambie de IP.
 * - check-in:      el QR de llegada de la sede (DX-265: ver la sede e
 *                  identificarse con documento y fecha de nacimiento), por IP
 *                  y por ruta: 20/min. El bloqueo de 15 min tras 5 fallos por
 *                  sede e IP es aparte (BD). Una recepción con varios pacientes
 *                  tras el mismo wifi cabe de sobra. Variables:
 *                  RATE_LIMIT_CHECK_IN_*.
 * - public-api:    la API pública de la clínica (DX-578, `/public/v1/*`), por
 *                  IP y por ruta: frena a quien pruebe claves.
 * - public-api-key: las mismas rutas, por CLAVE (hash de la cabecera, sin IP)
 *                  y con UN balde para todas: 120/min da para sincronizar
 *                  12.000 registros por minuto. Variables:
 *                  RATE_LIMIT_PUBLIC_API_* y RATE_LIMIT_PUBLIC_API_KEY_*.
 */
export type RateLimitPolicy =
  | 'auth'
  | 'subdomain-check'
  | 'login-burst'
  | 'invitation'
  | 'password'
  | 'confirmation'
  | 'refresh'
  | 'invitation-email'
  | 'password-reset'
  | 'public-files'
  | 'direct-upload'
  | 'patient-import'
  | 'exchange-rates'
  | 'exchange-header'
  | 'caller-lookup'
  | 'anamnesis'
  | 'anamnesis-token'
  | 'signature'
  | 'signature-token'
  | 'slot-offer'
  | 'slot-token'
  | 'copy-link'
  | 'copy-token'
  | 'payment-link'
  | 'payment-link-token'
  | 'patient-access'
  | 'patient-access-token'
  | 'patient-access-accept'
  | 'prescription-verify'
  | 'branding-host'
  | 'branding-miss'
  | 'online-booking'
  | 'online-booking-write'
  | 'appointment-series'
  | 'recall-batch'
  | 'bank-statement'
  | 'waiting-room'
  | 'waiting-room-token'
  | 'check-in'
  | 'clinic-export'
  | 'whatsapp-webhook'
  | 'public-api'
  | 'public-api-key';

export interface RateLimitRule {
  limit: number;
  ttlMs: number;
}

export type RateLimitConfig = Record<'global' | RateLimitPolicy, RateLimitRule>;

export const RATE_LIMIT_CONFIG = Symbol('RATE_LIMIT_CONFIG');

const MINUTE = 60_000;

export const DEFAULT_RATE_LIMITS: RateLimitConfig = {
  global: { limit: 1000, ttlMs: MINUTE },
  auth: { limit: 20, ttlMs: MINUTE },
  'subdomain-check': { limit: 30, ttlMs: MINUTE },
  'login-burst': { limit: 60, ttlMs: MINUTE },
  invitation: { limit: 10, ttlMs: MINUTE },
  password: { limit: 5, ttlMs: 15 * MINUTE },
  confirmation: { limit: 20, ttlMs: MINUTE },
  refresh: { limit: 120, ttlMs: MINUTE },
  'invitation-email': { limit: 10, ttlMs: MINUTE },
  'password-reset': { limit: 10, ttlMs: 15 * MINUTE },
  'public-files': { limit: 300, ttlMs: MINUTE },
  'direct-upload': { limit: 60, ttlMs: MINUTE },
  'patient-import': { limit: 10, ttlMs: MINUTE },
  'exchange-rates': { limit: 120, ttlMs: MINUTE },
  'exchange-header': { limit: 60, ttlMs: MINUTE },
  'caller-lookup': { limit: 60, ttlMs: MINUTE },
  anamnesis: { limit: 20, ttlMs: MINUTE },
  'anamnesis-token': { limit: 10, ttlMs: MINUTE },
  signature: { limit: 20, ttlMs: MINUTE },
  'signature-token': { limit: 10, ttlMs: MINUTE },
  'slot-offer': { limit: 20, ttlMs: MINUTE },
  'slot-token': { limit: 10, ttlMs: MINUTE },
  'copy-link': { limit: 20, ttlMs: MINUTE },
  'copy-token': { limit: 10, ttlMs: MINUTE },
  'payment-link': { limit: 20, ttlMs: MINUTE },
  'payment-link-token': { limit: 10, ttlMs: MINUTE },
  'patient-access': { limit: 30, ttlMs: MINUTE },
  'patient-access-token': { limit: 10, ttlMs: MINUTE },
  'patient-access-accept': { limit: 10, ttlMs: MINUTE },
  'prescription-verify': { limit: 30, ttlMs: MINUTE },
  'branding-host': { limit: 600, ttlMs: MINUTE },
  'branding-miss': { limit: 60, ttlMs: MINUTE },
  'online-booking': { limit: 60, ttlMs: MINUTE },
  'online-booking-write': { limit: 10, ttlMs: MINUTE },
  'appointment-series': { limit: 30, ttlMs: MINUTE },
  'recall-batch': { limit: 30, ttlMs: MINUTE },
  'bank-statement': { limit: 10, ttlMs: MINUTE },
  'waiting-room': { limit: 120, ttlMs: MINUTE },
  'waiting-room-token': { limit: 30, ttlMs: MINUTE },
  'check-in': { limit: 20, ttlMs: MINUTE },
  'clinic-export': { limit: 10, ttlMs: MINUTE },
  'whatsapp-webhook': { limit: 600, ttlMs: MINUTE },
  'public-api': { limit: 300, ttlMs: MINUTE },
  'public-api-key': { limit: 120, ttlMs: MINUTE },
};

type EnvReader = (key: string) => string | undefined;

function positiveInt(env: EnvReader, key: string, fallback: number): number {
  const raw = env(key);
  if (raw == null || raw === '') return fallback;
  if (!/^\d+$/.test(raw) || Number(raw) <= 0) {
    throw new Error(
      `Invalid env var ${key}: expected a positive integer, got "${raw}"`,
    );
  }
  return Number(raw);
}

export function loadRateLimitConfig(env: EnvReader): RateLimitConfig {
  const rule = (name: keyof RateLimitConfig): RateLimitRule => {
    // Todos los guiones (DX-569: `payment-link-token` tiene dos).
    const prefix = `RATE_LIMIT_${name.toUpperCase().replaceAll('-', '_')}`;
    const fallback = DEFAULT_RATE_LIMITS[name];
    return {
      limit: positiveInt(env, `${prefix}_LIMIT`, fallback.limit),
      ttlMs: positiveInt(env, `${prefix}_TTL_MS`, fallback.ttlMs),
    };
  };
  return {
    global: rule('global'),
    auth: rule('auth'),
    'subdomain-check': rule('subdomain-check'),
    'login-burst': rule('login-burst'),
    invitation: rule('invitation'),
    password: rule('password'),
    confirmation: rule('confirmation'),
    refresh: rule('refresh'),
    'invitation-email': rule('invitation-email'),
    'password-reset': rule('password-reset'),
    'public-files': rule('public-files'),
    'direct-upload': rule('direct-upload'),
    'patient-import': rule('patient-import'),
    'exchange-rates': rule('exchange-rates'),
    'exchange-header': rule('exchange-header'),
    'caller-lookup': rule('caller-lookup'),
    anamnesis: rule('anamnesis'),
    'anamnesis-token': rule('anamnesis-token'),
    signature: rule('signature'),
    'signature-token': rule('signature-token'),
    'slot-offer': rule('slot-offer'),
    'slot-token': rule('slot-token'),
    'copy-link': rule('copy-link'),
    'copy-token': rule('copy-token'),
    'payment-link': rule('payment-link'),
    'payment-link-token': rule('payment-link-token'),
    'patient-access': rule('patient-access'),
    'patient-access-token': rule('patient-access-token'),
    'patient-access-accept': rule('patient-access-accept'),
    'prescription-verify': rule('prescription-verify'),
    'branding-host': rule('branding-host'),
    'branding-miss': rule('branding-miss'),
    'online-booking': rule('online-booking'),
    'online-booking-write': rule('online-booking-write'),
    'appointment-series': rule('appointment-series'),
    'recall-batch': rule('recall-batch'),
    'bank-statement': rule('bank-statement'),
    'waiting-room': rule('waiting-room'),
    'waiting-room-token': rule('waiting-room-token'),
    'check-in': rule('check-in'),
    'clinic-export': rule('clinic-export'),
    'whatsapp-webhook': rule('whatsapp-webhook'),
    'public-api': rule('public-api'),
    'public-api-key': rule('public-api-key'),
  };
}
