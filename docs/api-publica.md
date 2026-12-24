# API pública de la clínica

Lectura de citas, huecos libres, datos de contacto de pacientes y cobros, y avisos (webhooks) cuando cambian una cita o un cobro. No escribe nada y nunca devuelve historia clínica, odontograma, recetas ni documentos.

## Clave

La crea un ADMIN con verificación en dos pasos en **Ajustes › Integraciones**. Se ve entera una sola vez. Cada clave tiene permisos, sedes y, si se quiere, caducidad. Revocarla corta el acceso en la siguiente petición.

```bash
curl https://<tu-clínica>/api/v1/public/v1/appointments?limit=50 \
  -H "Authorization: Bearer $DENTALIX_API_KEY"
```

La clave solo vale en la dirección de su clínica. Guárdala en el servidor: quien la tenga puede leer datos personales.

## Rutas

| Ruta | Permiso |
| --- | --- |
| `GET /public/v1/locations` (sedes y quién atiende) | `appointments:read` o `availability:read` |
| `GET /public/v1/appointments` y `/:id` | `appointments:read` |
| `GET /public/v1/availability` | `availability:read` |
| `GET /public/v1/patients` y `/:id` | `patients:read` |
| `GET /public/v1/payments` y `/:id` | `payments:read` |

- **Páginas:** `limit` de 1 a 100 (50 si no se indica). Pide la siguiente con `cursor=<nextCursor>`; en la última, `nextCursor` es `null`.
- **Fechas:** `from` (incluido) y `to` (sin incluir), con hora y zona: `2027-03-01T00:00:00-04:00`. En una URL, escribe el `+` como `%2B`. Las respuestas van en UTC.
- **Importes:** texto con dos decimales y su moneda: `{"amount": "45.00", "currency": "USD"}`.
- **Cobros anulados:** siguen saliendo, con `status: "VOIDED"`.
- **Sedes:** con una clave limitada, un paciente sale si tiene una cita o un cobro en esas sedes.

## Errores

| Código | Significado |
| --- | --- |
| 400 | Un parámetro no es válido; `message` dice cuál. |
| 401 `API_KEY_INVALID` | Falta la clave, no existe, caducó, se revocó o es de otra clínica. |
| 403 `API_KEY_SCOPE_REQUIRED` | La clave no tiene ese permiso. |
| 403 `LOCATION_NOT_ALLOWED` | La sede no es de la clave. |
| 404 | No existe o no es de las sedes de la clave. |
| 429 | Demasiadas peticiones (120 por minuto y clave). Espera los segundos de `Retry-After`. |

## Avisos

Eventos: `appointment.created`, `appointment.updated`, `appointment.cancelled`, `payment.created` y `payment.voided`. El aviso solo lleva identificadores; el detalle se lee con la clave.

```json
{
  "id": "0b6f3a52-7d0e-4c38-9d5c-0f6f3c1f2a10",
  "type": "appointment.created",
  "occurredAt": "2027-03-01T14:30:00.000Z",
  "data": { "id": "…", "locationId": "…" }
}
```

- Responde con un 2xx en menos de 10 segundos. Cualquier otra cosa, también una redirección, cuenta como fallo.
- Se intenta 8 veces en unas dos horas, con esperas crecientes. Después se puede reenviar desde Ajustes.
- El mismo aviso puede llegar más de una vez y en otro orden: descarta los `id` repetidos y lee el estado actual.
- `appointment.updated` avisa de cambios de hora, profesional, sede, sillón, tipo o estado. Las citas importadas de otro sistema no avisan.
- Una cita borrada avisa con `appointment.cancelled` y después responde 404.
- El destino tiene que ser una dirección pública con `https` y certificado válido.

### Comprobar la firma

`Dentalix-Signature: t=<segundos unix>,v1=<hex>`, donde `v1` es el HMAC-SHA256 de `<t>.<cuerpo>` con el secreto del destino. Usa el cuerpo tal como llega, sin volver a serializarlo.

```js
import { createHmac, timingSafeEqual } from 'node:crypto';

export function isFromDentalix(rawBody, header, secret) {
  const match = /^t=(\d+),v1=([0-9a-f]{64})$/.exec(header ?? '');
  if (!match) return false;
  const [, t, v1] = match;
  if (Math.abs(Date.now() / 1000 - Number(t)) > 300) return false;
  const expected = createHmac('sha256', secret).update(`${t}.${rawBody}`).digest();
  return timingSafeEqual(Buffer.from(v1, 'hex'), expected);
}
```
