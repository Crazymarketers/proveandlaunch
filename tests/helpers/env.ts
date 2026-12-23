const SU = process.env.TEST_SUPERUSER_URL ?? "postgres://postgres@localhost:54329/postgres";
const host = new URL(SU).host;
process.env.MIGRATION_DATABASE_URL = `postgres://proveandlaunch_owner:owner-test-pw@${host}/proveandlaunch_test`;
process.env.DATABASE_URL = `postgres://proveandlaunch_app:app-test-pw@${host}/proveandlaunch_test`;
process.env.MFA_ENCRYPTION_KEY = Buffer.alloc(32, 7).toString("base64");
process.env.BREACHED_PASSWORD_CHECK = "false";
process.env.CONTEXT_SIGNING_KEY = Buffer.alloc(32, 9).toString("base64");
process.env.VAULT_ENCRYPTION_KEY = Buffer.alloc(32, 5).toString("base64");
process.env.CONNECTIONS_ENCRYPTION_KEY = Buffer.alloc(32, 3).toString("base64");
process.env.RECORDINGS_ENCRYPTION_KEY = Buffer.alloc(32, 11).toString("base64");

// Apollo, Lusha and Treg are limited to named businesses in production; most tests use fresh businesses, so they allow all.
// platform/tests/integrations/rulebook.test.ts checks the limit itself.
process.env.APOLLO_TENANTS = "*";
process.env.LUSHA_TENANTS = "*";
process.env.TREG_TENANTS = "*";
