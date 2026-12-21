---
paths:
  - "test/**"
  - "**/*.spec.ts"
---
# Pruebas

- Citas y «hoy»: usa `test/support/sede-clock.ts`. «Ahora + N» falla de madrugada y en fin de semana.
- `FAKE_NOW` mueve el reloj de Node, no el `now()` de Postgres: siembra relativo al día de la base.
- Tras insertar en bloque y antes de medir un plan o una consulta pesada: `ANALYZE`.
- Rendimiento: comprueba el plan o las filas leídas, no milisegundos.
- Las apps de Nest se arrancan con el helper común (escucha en 127.0.0.1, puerto 0).
- `test/owner-nosu/*` cambia roles de todo el clúster: solo en CI.
- Antes de llamar «intermitente» a un fallo, comprueba si depende de la fecha o del orden de las suites.
