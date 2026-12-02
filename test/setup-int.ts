import { loadTestEnvAndAssertDatabase } from './support/test-db-guard';

// DX-071: igual que setup-e2e.ts, antes de que el spec abra ninguna conexión.
// También cubre el `npx jest --config ./test/jest-int.json` sin dotenv-cli.
loadTestEnvAndAssertDatabase();

// DX-021-bis: las clínicas nuevas nacen exigiendo el MFA a sus ADMIN. Las suites
// registran clínicas y entran con contraseña, igual que las e2e (setup-e2e.ts).
process.env.NEW_CLINIC_REQUIRE_ADMIN_MFA ??= 'false';
