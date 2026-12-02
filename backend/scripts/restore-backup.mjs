// Open an off-site backup (desk-<time>.db.gz.enc, downloaded from the bucket) back into a SQLite database.
//   node scripts/restore-backup.mjs desk-2026-11-27T12-00-00-000Z.db.gz.enc restored.db
// The key is BACKUP_ENCRYPTION_KEY from the environment, else from backend/.env. Refuses to overwrite a file.
// To put it back on the server: stop the container, copy restored.db over /data/blockroom.db, start it.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { openBackup, parseBackupKey } from "../src/offsite.ts";

const [src, dst] = process.argv.slice(2);
if (!src || !dst) throw new Error("usage: node scripts/restore-backup.mjs <backup.db.gz.enc> <restored.db>");
if (existsSync(dst)) throw new Error(`${dst} already exists; pick a new file name`);
let raw = process.env.BACKUP_ENCRYPTION_KEY;
if (!raw) {
  const env = fileURLToPath(new URL("../.env", import.meta.url));
  raw = existsSync(env) ? /^BACKUP_ENCRYPTION_KEY=(.*)$/m.exec(readFileSync(env, "utf8"))?.[1] : undefined;
}
const key = parseBackupKey(raw);
if (!key) throw new Error("no BACKUP_ENCRYPTION_KEY in the environment or backend/.env");
const db = openBackup(readFileSync(src), key);
writeFileSync(dst, db, { mode: 0o600 });
// check it is a whole, readable database before anyone relies on it
const check = new DatabaseSync(dst, { readOnly: true });
const ok = check.prepare("PRAGMA integrity_check").get();
const rfqs = check.prepare("SELECT COUNT(*) AS n FROM rfqs").get();
check.close();
if (ok?.integrity_check !== "ok") throw new Error(`restored, but the database fails its integrity check: ${JSON.stringify(ok)}`);
console.log(`restored ${dst}: ${db.length} bytes, integrity ok, ${rfqs.n} postings`);
