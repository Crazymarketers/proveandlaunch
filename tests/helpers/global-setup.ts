import { bootstrap } from "../../shared/db/bootstrap";
import { migrate } from "../../shared/db/migrate";
import { installContextKey } from "../../shared/db/context-key";

const SU = process.env.TEST_SUPERUSER_URL ?? "postgres://postgres@localhost:54329/postgres";
const DB = "proveandlaunch_test";

export default async function setup() {
  await bootstrap({ superuserUrl: SU, database: DB, ownerPassword: "owner-test-pw", appPassword: "app-test-pw", smsGatewayPassword: "smsgw-test-pw", dropExisting: true });
  const host = new URL(SU);
  const ownerUrl = `postgres://proveandlaunch_owner:owner-test-pw@${host.host}/${DB}`;
  const appUrl = `postgres://proveandlaunch_app:app-test-pw@${host.host}/${DB}`;
  await migrate(ownerUrl);
  await installContextKey(ownerUrl, Buffer.alloc(32, 9).toString("base64"));
  process.env.MIGRATION_DATABASE_URL = ownerUrl;
  process.env.DATABASE_URL = appUrl;
  // The SMS gateway's own role (migration 0085): may only call the messaging.gw_* functions.
  process.env.SMSGW_TEST_DATABASE_URL = `postgres://proveandlaunch_smsgw:smsgw-test-pw@${host.host}/${DB}`;
  process.env.MFA_ENCRYPTION_KEY = Buffer.alloc(32, 7).toString("base64");
  process.env.BREACHED_PASSWORD_CHECK = "false";
}
