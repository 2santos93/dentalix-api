# Qué revisar en este repo

Señala solo problemas con un caso concreto que falle. El formato y lo que ya comprueban lint, tipos y `src/architecture/` no hace falta comentarlo.

## Bloquea la fusión
- Datos de una clínica visibles o modificables desde otra; consultas que se salten RLS.
- Rutas sin control de rol, o datos de pacientes en logs, errores o enlaces públicos.
- Dinero: moneda implícita, redondeo propio, o saldo que cambia sin dejar movimiento.
- Historia clínica o auditoría que se pueda modificar o borrar.
- Migraciones que bloqueen tablas grandes, no admitan la versión anterior de la app en marcha o pierdan datos.
- Carreras: leer y luego escribir sin transacción, bloqueo o restricción en la base.

## Importante
- Fechas calculadas con la zona del servidor en vez de la zona de la sede.
- Supuestos de un país concreto.
- Cambios de contrato que rompan la web de main.
- Comportamiento nuevo sin una prueba que falle al quitarlo.
