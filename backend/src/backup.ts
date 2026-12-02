/**
 * Copies of the SQLite database, taken while the server runs (`VACUUM INTO`, a consistent snapshot even while
 * requests write), into a `backups` folder next to the database. The newest `keep` copies are kept. Postings,
 * encrypted quotes and accepted deal terms live only in this file, so losing the volume would lose them; with
 * off-site settings (offsite.ts) every copy also goes, encrypted, to object storage away from this server.
 */
import { mkdirSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { s3Put, sealBackup, type OffsiteConfig } from "./offsite.ts";

export function backupDir(dbPath: string): string | null {
  if (!dbPath || dbPath === ":memory:") return null;
  return join(dirname(resolve(dbPath)), "backups");
}

/** Take one backup now and prune old ones. Returns the new file's path. */
export function backupNow(db: DatabaseSync, dbPath: string, keep = 8, nowMs = Date.now()): string | null {
  const dir = backupDir(dbPath);
  if (!dir) return null;
  mkdirSync(dir, { recursive: true });
  const stamp = new Date(nowMs).toISOString().replace(/[:.]/g, "-");
  const file = join(dir, `desk-${stamp}.db`);
  // the path is ours (a timestamp in our own folder); quotes are escaped anyway
  db.exec(`VACUUM INTO '${file.replace(/'/g, "''")}'`);
  const all = readdirSync(dir)
    .filter((f) => /^desk-.*\.db$/.test(f))
    .sort();
  for (const old of all.slice(0, Math.max(0, all.length - keep))) rmSync(join(dir, old), { force: true });
  return file;
}

export interface BackupStatus {
  /** unix seconds of the last local copy */
  lastLocal: number | null;
  /** off-site storage is set up */
  offsite: boolean;
  /** unix seconds of the last copy stored off-site */
  lastOffsite: number | null;
  /** why the last off-site upload failed (null once one succeeds again) */
  offsiteError: string | null;
}

export interface BackupOptions {
  keep?: number;
  offsite?: OffsiteConfig | null;
  /** uploads a sealed copy; defaults to s3Put */
  put?: (o: OffsiteConfig, key: string, body: Buffer) => Promise<void>;
  /** one alert line when off-site uploads start failing, and when they work again */
  alert?: (text: string) => Promise<void>;
  /** the off-site settings were given but are wrong: shown as the off-site error until fixed */
  configError?: string | null;
  nowMs?: () => number;
}

/** Local copies plus, when set up, encrypted off-site copies; `run` takes one backup now. */
export function createBackups(db: DatabaseSync, dbPath: string, o: BackupOptions = {}) {
  const now = o.nowMs ?? (() => Date.now());
  const put = o.put ?? ((c: OffsiteConfig, key: string, body: Buffer) => s3Put(c.s3, key, body));
  const status: BackupStatus = { lastLocal: null, offsite: !!o.offsite, lastOffsite: null, offsiteError: o.configError ?? null };
  const say = (text: string) => void o.alert?.(text).catch(() => {});

  async function run(): Promise<string | null> {
    const file = backupNow(db, dbPath, o.keep ?? 8, now());
    if (!file) return null;
    status.lastLocal = Math.floor(now() / 1000);
    if (o.offsite) {
      try {
        await put(o.offsite, `${basename(file)}.gz.enc`, sealBackup(readFileSync(file), o.offsite.key));
        const wasFailing = status.offsiteError !== null;
        status.lastOffsite = Math.floor(now() / 1000);
        status.offsiteError = null;
        if (wasFailing) say("off-site database backups work again");
      } catch (e) {
        const msg = ((e as Error).message ?? String(e)).split(/\r?\n/)[0].slice(0, 160);
        if (status.offsiteError === null) say(`off-site database backup failed: ${msg}`);
        status.offsiteError = msg;
        throw e;
      }
    }
    return file;
  }
  return { run, status: (): BackupStatus => ({ ...status }) };
}

/** Back up every `hours` (0 turns it off), first one a minute after start. */
export function scheduleBackups(db: DatabaseSync, dbPath: string, hours: number, o: BackupOptions = {}) {
  const b = createBackups(db, dbPath, o);
  if (!hours || hours <= 0 || !backupDir(dbPath)) return b;
  const tick = () =>
    b.run().then(
      (f) => f && console.log(`backup: ${f}${o.offsite ? " (and off-site)" : ""}`),
      (e) => console.warn(`backup failed: ${(e as Error).message}`),
    );
  setTimeout(tick, 60_000).unref();
  setInterval(tick, hours * 3_600_000).unref();
  return b;
}
