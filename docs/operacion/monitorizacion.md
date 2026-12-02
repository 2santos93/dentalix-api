# Monitorización: servicio de errores, uptime y cola de trabajos (DX-087)

Objetivo: que el dueño se entere de un fallo **antes que la clínica**. Tres piezas:

1. **Servicio de errores** (protocolo de Sentry) en la API, el servidor de Next y el navegador.
2. **Monitor de uptime externo** sobre `/health/ready` de la API y la home de la demo.
3. **Avisos de la cola de trabajos** (worker) por el mismo servicio de errores.

Fuera de alcance (lo quitó el triage del 14-11): `/metrics`, el pool de Prisma, el log de consultas lentas y
OpenTelemetry.

---

## 1. Servicio de errores

### Proveedor: pendiente del dueño

El código no depende del proveedor. Sentry SaaS y GlitchTip autoalojado hablan el mismo protocolo, así que solo cambia
el **DSN**.

| | Sentry SaaS | GlitchTip autoalojado |
|---|---|---|
| Coste | Plan gratuito con cupo mensual; después, de pago | El servidor donde corra (Postgres + Redis + la app) |
| Región de los datos | EE. UU. o UE (se elige al crear la organización y no se cambia) | Donde lo alojes |
| DPA | Hay que aceptarlo en la cuenta | No hace falta (los datos no salen de tu infraestructura) |
| Mantenimiento | Ninguno | Actualizaciones, copias y disponibilidad son tuyas |

**Región y DPA quedan pendientes del dueño.** Con Sentry SaaS hay que elegir la región **al crear la organización**
(no se puede mover después) y aceptar el DPA antes de poner el DSN en producción. Aunque por diseño no se envían datos de
pacientes (ver «Qué se envía»), los eventos llevan ids técnicos (request id, tenant id, id de usuario) y la release. Eso
son datos de la operación de las clínicas y deben tratarse con contrato.

### Configuración

Todas las variables se leen **en runtime**: la misma imagen sirve con o sin servicio. **Sin `SENTRY_DSN`, apagado del
todo:** no se carga el SDK, no se inicializa, no se envía nada y la app funciona igual. En la web, además, el navegador ni
siquiera descarga el SDK.

| Variable | API | Web (servidor de Next y navegador) | Valor |
|---|---|---|---|
| `SENTRY_DSN` | sí | sí | `https://<clave pública>@<host>/<id del proyecto>` |
| `SENTRY_ENVIRONMENT` | sí | sí | `production`, `demo`, `staging`… Vacío = `NODE_ENV` |
| `APP_VERSION` | sí (ya existía, DX-220) | sí | La **release**: el SHA corto de la imagen |

- **API:** un DSN mal formado o un `SENTRY_ENVIRONMENT` inválido **impiden el arranque** (`validateEnv`). El mensaje
  nunca repite el valor.
- **Web:** un DSN inválido deja el servicio apagado y lo avisa una vez al arrancar.
- Se recomiendan **dos proyectos**, `dentalix-api` y `dentalix-web`, cada uno con su DSN. Así las alertas y las cuotas
  van por separado. La web usa un único DSN para el servidor de Next y para el navegador: el DSN es público por diseño y
  el layout se lo pasa al navegador.
- **CSP de la web:** con DSN, `connect-src` incluye el origen del DSN (y solo entonces). Sin DSN la CSP no cambia.

Comprobación tras configurarlo:

- API: provoca un 500 en staging; en el log, la línea `error` del `ExceptionFilter` lleva el mismo `requestId` que la
  etiqueta `request_id` del evento.
- Web: abre la consola del navegador en una página de la clínica y ejecuta `setTimeout(() => { throw new Error('prueba') })`.
  Llega un evento con `runtime: browser` y `page_request_id`.

### Qué se envía y qué no

**Se captura:**

- **API:**
  - los 500 no controlados (filtro global `AppExceptionFilter`);
  - el 500 genérico de Prisma (`PrismaExceptionFilter`);
  - los avisos de operación de la sección 3.
- **Servidor de Next:** lo que Next pasa a `onRequestError`: render de Server Components, route handlers, server actions
  y proxy.
- **Navegador:**
  - errores no capturados y promesas rechazadas;
  - los errores que atrapan `error.tsx` y `global-error.tsx` (`reportBoundaryError`).

**No se captura:**

- los 4xx esperados (validación, 401, 403, 404, 409…);
- los 5xx previstos: el 503 de la readiness, el del almacén de ficheros y los de tiempo agotado de transacción o
  sentencia. Son estados, no fallos del código.

**Lo que lleva cada evento:**

- el **tipo** del error;
- los **marcos del stack** (fichero, función, línea y columna), solo los que tienen ruta real con línea y columna;
- **etiquetas por lista cerrada:**

| Etiqueta | Dónde | Qué |
|---|---|---|
| `request_id` | API, servidor de Next, navegador (5xx de la API) | El `X-Request-Id`, el mismo en la web, la API y sus logs |
| `page_request_id` | navegador | El request id de la página (el que el servidor de Next usó con la API) |
| `tenant_id` | API | El **id** de la clínica (nunca el nombre ni el subdominio) |
| `route`, `method`, `status` | API | Ruta **plantilla** (`/api/v1/patients/:id`), método y status |
| `route`, `route_type` | servidor de Next | Ruta del fichero (`/(app)/patients/[id]`), ya plantilla |
| `digest` | web | El hash de Next que cruza el error del navegador con el del servidor |
| `app_role` / `runtime` | API / web | `api`, `worker` o `all` / `server` o `browser` |
| `event` | API | Nombre del aviso de operación |

Además va la **release** (`APP_VERSION`) y el **entorno**.

**Lo que NUNCA sale.** Lo garantizan dos capas:

1. Solo se captura lo que el código arma: una **copia del error sin mensaje**, con el stack sin las líneas del mensaje
   y la cadena `cause` tratada igual.
2. Un **scrubber** (`beforeSend` y `beforeBreadcrumb`). En la API está en
   `src/shared/observability/error-reporting/scrub-event.ts`; en la web, en `src/lib/error-reporting/scrub-event.ts`.
   Los dos aplican las mismas reglas.

Lo que se elimina:

- el **cuerpo** de la petición, la **query string**, las **cookies** y **todas las cabeceras**, entre ellas
  Authorization, Cookie y cualquiera con token;
- la **URL real**: queda la ruta plantilla, sin host (el subdominio identifica a la clínica) y con ids, tokens, emails y
  números largos como `:id`;
- del **usuario**, todo salvo el id;
- el **mensaje de las excepciones**, porque puede llevar el nombre o el documento que lo provocó. Como en el log
  (DX-023), basta con el tipo, el marco y el request id;
- los marcos que el SDK pudiera sacar de una línea del mensaje que empiece por «at»: solo pasan marcos con ruta real,
  línea y columna, y su función, módulo y fichero se redactan;
- variables locales y líneas de código de los marcos;
- de `extra` y de los contextos, cualquier clave de credencial (la lista del log de DX-023: contraseñas, tokens,
  secretos, nº de afiliado, triaje) o de un dato del paciente: nombres, documento, teléfono, email, fecha de
  nacimiento, sexo, dirección, notas clínicas, diagnóstico, alergias, medicación, firma, anamnesis, tratamiento,
  dientes…;
- emails, UUID y números de 5 dígitos o más que queden en un texto libre;
- migas de consola y de interfaz (clics, teclas). Las de red y navegación quedan solo con método, URL plantilla y
  status.

Sin integraciones automáticas ni trazas: no se instrumenta HTTP, Prisma ni `fetch`. En la web, el `dataCollection` de
Sentry 11 está apagado entero: usuario, cookies, cabeceras, cuerpos, query, variables y líneas de contexto.

### Alertas del servicio de errores (en la cuenta del dueño)

En cada proyecto:

- **Issue nueva** → email (o Telegram, por la integración del proveedor) al dueño, **al momento**.
- **Issue que vuelve** (regresión) → igual.
- En `dentalix-api`, una regla para `level:error` con `event:jobs.*`, y otra para `event:domains.disabled`. Las dos al
  momento (sección 3).

---

## 2. Monitor de uptime externo

Un servicio **externo** (UptimeRobot, Better Stack, Uptime Kuma en otra máquina, o el uptime monitor del propio
Sentry o GlitchTip), **nunca** en el mismo servidor que la API. Si cae el servidor, cae también el monitor.

| Monitor | URL | Comprobación |
|---|---|---|
| API lista | `https://<api>/api/v1/health/ready` | HTTP 200 y cuerpo con `"database":"up"` |
| Demo | `https://<subdominio demo>.<dominio>/` (la home de la clínica demo) | HTTP 200 |

Parámetros, para avisar al dueño en **≤ 5 min**:

- **intervalo de 1 min**;
- **2 fallos seguidos** (3 si el proveedor da falsos positivos) antes de alertar, con un timeout de 10 s por
  comprobación;
- alerta por **email y Telegram** (o push) al dueño, y aviso también cuando se recupera.

Peor caso: 1 min de intervalo × 3 fallos + 10 s de timeout + entrega ≈ 3,5 min, dentro de los 5.

`/health/ready` da 503 si la base no responde en 2 s o mientras la API drena tras un SIGTERM (DX-083). Un despliegue
ordenado puede dar 1 o 2 fallos sueltos; con 2 fallos seguidos de umbral no debería alertar. Si alerta en cada
despliegue, sube a 3.

### Prueba manual de la alerta (pendiente: necesita la cuenta del dueño)

1. Con el monitor ya creado y la alerta configurada, en **staging** (nunca en producción con clínicas):
   - corta la base de la API, por ejemplo parando su contenedor de Postgres de staging,
   - o, sin tocar la base, haz que la readiness dé 503 enviando `SIGTERM` a una réplica que no se reinicie sola. Con
     la base parada es más realista.
2. Comprueba con `curl -i https://<api-staging>/api/v1/health/ready` que da **503**
   `{"status":"unavailable","database":"down"}`.
3. Anota la hora. La alerta debe llegar en **≤ 5 min**.
4. Restaura la base. Debe llegar el aviso de recuperación.
5. Deja como evidencia, en el informe del ticket, la hora de la caída, la hora de la alerta, la de la recuperación y una
   captura del aviso.

---

## 3. Worker y cola de trabajos (OPS-029, OPS-033)

`GET /api/v1/platform/jobs/stats` (DX-220) da todo lo necesario, pero exige un **token de plataforma de superadmin con
MFA y corta duración**. Un monitor externo no puede renovarlo solo. Por eso los avisos los emite **la propia API** al
servicio de errores, con el mismo cálculo que `stats` y sin token.

| Condición | Quién la detecta | Evento (`event`) | Nivel |
|---|---|---|---|
| Retraso de la cola **> 10 min** (`queue.lagMs`) | Vigía en la API (`JobsWatchdog`, cada 60 s) | `jobs.queue_lag` | error |
| **0 workers vivos** (`workers.alive`, latido < 60 s) | Vigía en la API | `jobs.no_workers` | error |
| Una tarea programada con **más de 2 periodos sin correr** (`schedules[].overdue`) | Vigía en la API | `jobs.schedule_overdue` | error |
| `jobs.poll_failed` **sostenido > 2 min** | El propio worker (`SustainedFailureAlarm`) | `jobs.poll_failed` | error |
| **Cualquier** `domains.disabled` | La re-verificación de dominios | `domains.disabled` | warning |

Cómo funcionan:

- **Vigía (`src/modules/jobs/application/jobs-watchdog.ts`):**
  - corre en los procesos con `APP_ROLE=api` o `all`, que siguen vivos aunque caiga el worker, y **solo si hay
    `SENTRY_DSN`**: sin DSN no hay temporizador ni consultas;
  - avisa al empezar cada condición y, si sigue, como mucho cada 30 min;
  - cuando una condición se resuelve, se olvida;
  - con varias réplicas avisan todas, pero la huella (`event`) las agrupa en una sola incidencia;
  - si la consulta falla porque la base está caída, no avisa: eso lo ve el monitor de `/health/ready`.
- **`jobs.poll_failed`:** un fallo suelto (un corte de segundos) no avisa. Uno que dura más de 2 min avisa una vez por
  episodio y se rearma cuando una vuelta sale bien. Lleva el id del worker, cuánto lleva fallando y el tipo del error,
  nunca su mensaje.
- **`domains.disabled`:** lleva `domainId`, `tenantId`, `failedChecks` y `maxFailures`, **nunca el host**. Si la ronda
  entera es sospechosa (`domains.recheck_suspect`, más del 50 % de fallos) no se desactiva nada, así que tampoco hay
  aviso.

Los campos de cada aviso van en el contexto `alert` del evento y solo son contadores, fechas, ids y nombres de tareas.
Nunca payloads.

**Consultar `stats` a mano** cuando llegue un aviso: los pasos de «No salen recordatorios: qué mirar» del README, en la
sección «Trabajos en segundo plano».

```bash
curl -s -H "Authorization: Bearer $PLATFORM_TOKEN" https://<api>/api/v1/platform/jobs/stats | jq
```

**Pendiente (no hecho aquí, por tamaño):** un endpoint de monitor con token propio (sin MFA), p. ej.
`GET /api/v1/health/jobs` con `MONITOR_TOKEN`, para que un monitor externo vigile la cola aunque falle el servicio de
errores. Supone una ruta nueva en la matriz de acceso y en el contrato OpenAPI. Mientras tanto, si el servicio de errores
cae, la cola sigue vigilada por la sonda de liveness del worker (`JOBS_HEALTH_PORT`, DX-220), que reinicia un bucle
bloqueado.

---

## Request id de punta a punta

- **API (DX-023):**
  - acepta `X-Request-Id` válido (8–128 caracteres `A-Z a-z 0-9 . _ : -`); si no llega o no es válido, genera un UUID;
  - lo devuelve en la respuesta y lo pone en el log y en el cuerpo de los 5xx.
- **Web (DX-087):**
  - `src/proxy.ts` fija `x-request-id` en cada página (en la petición al render y en la respuesta). Usa el del
    balanceador si es válido y, si no, genera uno;
  - hace lo mismo en cada llamada `/api/v1` reescrita hacia la API;
  - el servidor de Next lo reenvía en sus propias llamadas a la API: la marca del host (`branding/by-host`) y la subida
    de la importación;
  - lo pone en sus eventos (`request_id`).
- **Navegador:** sus eventos llevan el request id de la página (`page_request_id`) y, si el error es un 5xx de la API,
  el de esa llamada (`request_id`, del `requestId` del cuerpo).

Con el request id de un evento se encuentran sus líneas en los logs de la web y de la API.

## Cómo se prueba sin un servicio real

- **API:**
  - `test/support/error-reporting-capture.ts` es un transporte falso que guarda el sobre en memoria;
  - `test/error-reporting.e2e-spec.ts` provoca un 500 con cuerpo, query, cabeceras y datos del paciente, y comprueba que
    el evento lleva request id y tenant id sin nada de eso. También comprueba los 500 de Prisma y que los 4xx y el 503
    no se envían;
  - unit del scrubber, del init apagado, de las etiquetas, de la alarma y del vigía.
- **Web:**
  - `src/lib/error-reporting/*.test.ts`: el mismo transporte falso para el servidor (`onRequestError`) y para el
    navegador (error boundary con un 5xx de la API);
  - el scrubber, la configuración y el init apagado sin DSN;
  - la propagación del request id en `proxy.test.ts`, `branding.test.ts` e `import-upload-proxy.test.ts`.
