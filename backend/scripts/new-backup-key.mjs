// Make the key off-site backups are encrypted with and write it into backend/.env, without printing it.
//   node scripts/new-backup-key.mjs
// Refuses to replace a key that is already set: backups made with it could no longer be opened.
// Keep a copy of backend/.env somewhere safe that isn't the server: without the key, no backup can be restored.
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const env = fileURLToPath(new URL("../.env", import.meta.url));
let text = existsSync(env) ? readFileSync(env, "utf8") : "";
const lines = [...text.matchAll(/^BACKUP_ENCRYPTION_KEY=(.*)$/gm)];
if (lines.length > 1) throw new Error("backend/.env has more than one BACKUP_ENCRYPTION_KEY line; keep exactly one");
if (lines.length === 1 && lines[0][1].trim()) {
  console.log("A backup key is already set in backend/.env; nothing changed.");
  process.exit(0);
}
const key = randomBytes(32).toString("hex");
text = lines.length ? text.replace(/^BACKUP_ENCRYPTION_KEY=.*$/m, `BACKUP_ENCRYPTION_KEY=${key}`) : `${text.trimEnd()}\nBACKUP_ENCRYPTION_KEY=${key}\n`;
writeFileSync(env, text, { mode: 0o600 });
console.log("Backup key written to backend/.env (not shown). Send it to the server with: deploy/deploy.sh --env");
