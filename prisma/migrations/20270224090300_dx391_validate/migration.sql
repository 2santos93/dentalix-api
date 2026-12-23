-- DX-391: valida el CHECK NOT VALID de 20270224090200 (sin autor ⇔ aviso
-- automático). VALIDATE toma SHARE UPDATE EXCLUSIVE: no bloquea las escrituras.
-- Todos los contactos anteriores llevan autor y ninguno es NOTICE_SENT.
--
-- Vuelta atrás: ALTER TABLE public."recall_contacts"
--   DROP CONSTRAINT "recall_contacts_author_check";

SET LOCAL lock_timeout = '5s';

ALTER TABLE "recall_contacts" VALIDATE CONSTRAINT "recall_contacts_author_check";
