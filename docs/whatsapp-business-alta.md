# Alta del número de WhatsApp Business (DX-126)

Guía paso a paso para que una clínica active los **recordatorios automáticos
por WhatsApp** con botones *Confirmar*, *Cancelar* y *Llamarme*. Dentalix usa
la **Cloud API de Meta** directamente (sin intermediario). El alta del número
la hace la clínica en Meta; Dentalix solo guarda las credenciales (cifradas) y
recibe el webhook.

> Sin canal configurado, nada cambia: los recordatorios siguen saliendo por
> email (DX-026) y recepción sigue teniendo el botón wa.me manual.

## Lo que hace falta antes de empezar

- Una cuenta de **Meta Business** verificada de la clínica
  (business.facebook.com).
- Un **número de teléfono** que no esté en uso en la app de WhatsApp (ni
  normal ni Business). Puede ser fijo o móvil; recibirá un código por SMS o
  llamada. Ejemplo: `+58 212 555 0101`.
- Un método de pago en Meta: los mensajes de plantilla *utility* se facturan
  por mensaje según la tabla de precios de Meta para el país del paciente.

## 1. Crear la app de Meta

1. Entra en **developers.facebook.com › Mis apps › Crear app**.
2. Tipo: **Empresa** (Business). Asóciala a la cuenta de Meta Business de la
   clínica.
3. En el panel de la app, añade el producto **WhatsApp**.
4. Anota, en **Configuración de la app › Básica**, el **App secret** (32
   caracteres hexadecimales). Dentalix lo usa para comprobar que cada aviso
   del webhook viene de verdad de Meta.

## 2. Añadir el número

1. En **WhatsApp › Configuración de la API**, pulsa **Añadir número de
   teléfono** y sigue la verificación (SMS o llamada).
2. Anota el **Phone number ID** (solo dígitos, p. ej. `106540352242922`) y,
   si quieres, el **WhatsApp Business Account ID** (WABA ID).

## 3. Crear un token de acceso permanente

El token temporal de la consola caduca en 24 h. Para producción:

1. En **Meta Business › Configuración del negocio › Usuarios del sistema**,
   crea un usuario del sistema con rol **Administrador**.
2. Asígnale la app y la cuenta de WhatsApp con control total.
3. **Generar token** con los permisos `whatsapp_business_messaging` y
   `whatsapp_business_management`, sin caducidad.
4. Cópialo completo: Dentalix lo guarda cifrado y solo vuelve a mostrar sus
   últimos 4 caracteres.

## 4. Crear la plantilla del recordatorio (categoría *Utility*)

En **WhatsApp Manager › Plantillas de mensajes › Crear plantilla**:

- **Categoría:** *Utility* (utilidad). No la marques como *Marketing*.
- **Nombre:** en minúsculas y con guiones bajos, p. ej. `recordatorio_cita`.
- **Idioma:** el de tus sedes (p. ej. *Español* = `es`). Si tienes sedes en
  otro idioma, crea la misma plantilla en ese idioma con el MISMO nombre:
  Dentalix elige el idioma por el *locale* de la sede de cada cita (o el que
  fijes en Ajustes).
- **Cuerpo**, con exactamente estas cuatro variables y en este orden:

  ```
  Hola {{1}}, te recordamos tu cita del {{2}} a las {{3}} en {{4}}.
  ¿Nos confirmas tu asistencia?
  ```

  | Variable | Qué pone Dentalix | Ejemplo |
  |---|---|---|
  | `{{1}}` | Nombre de pila del paciente | María José |
  | `{{2}}` | Fecha, en la zona de la sede | jueves 17 de diciembre |
  | `{{3}}` | Hora, con el reloj (12/24 h) de la sede | 10:00 a. m. |
  | `{{4}}` | Nombre de la sede | Sede Altamira |

  No añadas otras variables ni datos clínicos (tratamiento, motivo,
  profesional): Dentalix no los envía.
- **Botones:** tres de **respuesta rápida** (*Quick reply*), en este orden:
  1. `Confirmar`
  2. `Cancelar`
  3. `Llamarme`

  El texto del botón puede traducirse; el orden no puede cambiar (Dentalix
  envía el código de cada botón por su posición).

Envíala a revisión. Meta suele aprobar las plantillas *utility* en minutos u
horas. Hasta que esté **Aprobada**, los envíos fallan con el motivo «La
plantilla no existe o no está aprobada en ese idioma».

## 5. Configurar el webhook

1. Inventa un **verify token**: una cadena de 16 a 256 caracteres sin
   espacios (p. ej. `dentalix-altamira-7f3k9q2m`). No es una contraseña de
   Meta: es un secreto compartido entre Meta y Dentalix para el alta.
2. En la app de Meta, **WhatsApp › Configuración › Webhook › Editar**:
   - **URL de devolución de llamada:**
     `https://<host-de-la-api>/api/v1/public/whatsapp/webhook`
     (el mismo para todas las clínicas: Dentalix reconoce la clínica por el
     número de destino de cada mensaje y comprueba la firma con su app
     secret).
   - **Token de verificación:** el verify token del paso 1.
3. **Antes de pulsar «Verificar y guardar»**, guarda el canal en Dentalix
   (paso 6): Meta llama al webhook al verificar y Dentalix solo responde si
   ya conoce ese verify token.
4. En **Campos del webhook**, suscríbete a **`messages`** (trae los estados
   *enviado / entregado / leído / fallido* y las respuestas del paciente).

## 6. Guardar el canal en Dentalix

**Ajustes › Recordatorios › WhatsApp Business** (solo un administrador):

| Campo | Dónde sale |
|---|---|
| Phone number ID | Paso 2 |
| WABA ID (opcional) | Paso 2 |
| Número de la clínica (opcional) | El número en formato `+58…` |
| Token de acceso | Paso 3 |
| App secret | Paso 1 |
| Verify token | Paso 5 |
| Nombre de la plantilla | Paso 4 (`recordatorio_cita`) |
| Idioma de la plantilla (opcional) | Vacío = el de cada sede |
| Tarifa por mensaje (opcional) | USD por mensaje *utility*, para el coste estimado |

Los tres secretos se guardan cifrados y nunca se vuelven a mostrar. Para
cambiar uno, escríbelo de nuevo; si dejas el campo vacío se conserva el
guardado.

Después, en la misma pantalla, activa WhatsApp en cada **sede** con sus
antelaciones (por defecto 48 h y 2 h antes) y, si quieres, un **tope mensual**
de mensajes. Al llegar al tope, la sede deja de enviar hasta el mes siguiente
y el panel *Mensajes* lo avisa.

## 7. Qué pacientes lo reciben

Solo los que tienen, en su ficha:

- **Canal de contacto: WhatsApp** (DX-128),
- el **consentimiento de WhatsApp** registrado (opt-in),
- un **móvil** válido en formato internacional,
- y **no** se han dado de baja de los recordatorios.

Una cita confirmada solo recibe el recordatorio del mismo día. Una cita
cancelada, pasada o reprogramada no recibe el de su hora vieja (la nueva
hora tiene el suyo).

## Qué pasa con las respuestas

| El paciente… | Dentalix… |
|---|---|
| pulsa **Confirmar** | confirma la cita en la agenda al momento |
| pulsa **Cancelar** | la cancela (si es tarde según la política de cancelación de la sede, no la cancela y marca «Respondió por WhatsApp» para que recepción llame) |
| pulsa **Llamarme** | marca la cita con el aviso «Pide que lo llamen» |
| escribe un texto | marca la cita con «Respondió por WhatsApp» y el texto, con el botón wa.me para contestar desde el teléfono de la clínica |
| escribe **BAJA** o **STOP** | lo da de baja de los recordatorios automáticos |

Todo queda en la auditoría con el origen **WhatsApp**.

## Problemas frecuentes

- **Meta no verifica el webhook:** guarda primero el canal en Dentalix con el
  mismo verify token, y comprueba que la URL termina en
  `/api/v1/public/whatsapp/webhook`.
- **«El token de acceso del canal caducó o no es válido»:** usaste el token
  temporal (24 h). Crea el permanente del paso 3.
- **«El número del paciente no está en la lista de números de prueba»:** la
  app está en modo desarrollo; pásala a modo **Activo** en Meta.
- **El panel no muestra entregados:** revisa que el webhook está suscrito al
  campo `messages`.

## Para la plataforma (operación)

- `WHATSAPP_TRANSPORT=meta` en producción (por defecto). `console` / `file`
  solo en desarrollo y e2e: no llaman a Meta.
- `WHATSAPP_UTILITY_RATE_USD`: tarifa por defecto para el coste estimado.
- Las credenciales se cifran con claves derivadas de `MFA_ENCRYPTION_KEY`:
  rotarla deja ilegibles los canales guardados (hay que volver a escribir los
  secretos en Ajustes).
