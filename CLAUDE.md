# dentalix-api

NestJS 11, Prisma 6, Postgres 16 con RLS por clínica. Mensajes, commits y PR en español.
Si esto y el código discrepan, manda el código: corrige este fichero.

## Comandos
- `scripts/check.sh`: tipos, lint, guardas y tests de lo cambiado. El hook Stop lo ejecuta.
- `npx jest`: unitarias completas. En macOS fallan `backup-*.spec` (bash 3.2); en CI pasan.
- `npm run test:int` y `npm run test:e2e`: necesitan un `.env.test` apuntando a una base propia `*_test`. Pasa el fichero concreto; la suite entera la reparte la CI.
- `npm run db:lint-migrations` y `npm run db:drift:check`: tras tocar `prisma/`.

## Código
- Un módulo por dominio en `src/modules/`; lo transversal, en `src/shared/`.
- `src/architecture/` son guardas ejecutables. Si una falla, corrige el código; no añadas excepciones para que pase.
- Toda consulta va acotada a la clínica. Una ruta nueva con `:param` entra en `test/tenant-isolation-matrix.e2e-spec.ts` y debe dar 404 desde otra clínica.
- Dinero con su moneda explícita y las utilidades de redondeo existentes; nunca aritmética de coma flotante.
- Fechas en la zona de la sede, no en la del servidor.
- Nada específico de un país. Ejemplos: Venezuela y USD.
- En DTO de entrada, el valor por defecto va en `description`, no en `default`: `default` hace el campo obligatorio en los tipos de la web.

## Cambios que afectan a la web
- El e2e de la web corre contra la API de main: antes de cambiar un formato, una validación o un rol, busca su uso en `dentalix-web`.
- Si cambia Swagger: fusiona la API y regenera enseguida `src/lib/api/schema.d.ts` en la web.
