-- DX-565-ter: la lista de fechas del aviso de una serie pasa a ser la
-- variable `{fechas}` del texto de la clínica, obligatoria (antes iba fija
-- debajo del texto). Un texto ya guardado sin ella dejaría de ser válido y
-- saldría el de por defecto: aquí se le añade al final, con el mismo rótulo
-- de siempre, para que el email siga saliendo igual que hoy.
--
-- Solo datos (sin DDL): las filas de la serie y de su variante del
-- responsable que no llevan `{fechas}` y en las que cabe (tope de 2000). Una
-- que no cabe se queda como está: Ajustes › Mensajes la marca «No válido» con
-- el motivo y sale el texto por defecto hasta que la clínica la acorte. No
-- cambia quién ni cuándo la guardó (no es un cambio de la clínica).
--
-- Vuelta atrás: no hace falta. Con la API anterior, `{fechas}` es una
-- variable desconocida y sale el texto por defecto (con su lista fija).

SET LOCAL lock_timeout = '5s';

UPDATE "message_templates"
SET "body" = "body" || CASE "language"
    WHEN 'en' THEN E'\n\nDates and times:\n{fechas}'
    ELSE E'\n\nFechas y horas:\n{fechas}'
  END
WHERE "key" IN ('appointment-series', 'appointment-series-guardian')
  AND "channel" = 'EMAIL'
  AND "body" NOT LIKE '%{fechas}%'
  AND char_length("body") + CASE "language" WHEN 'en' THEN 27 ELSE 26 END <= 2000;
