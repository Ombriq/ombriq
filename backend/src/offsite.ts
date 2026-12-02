/**
 * Database backups off the server: each local copy (backup.ts) is gzipped, encrypted with AES-256-GCM, and
 * uploaded to S3-compatible object storage (Cloudflare R2, Backblaze B2, AWS S3, MinIO, ...). The storage only
 * ever holds ciphertext: the key (BACKUP_ENCRYPTION_KEY) stays in the server's settings and in backend/.env on
 * the machine that deploys, never next to the backups. `scripts/restore-backup.mjs` decrypts one.
 *
 * Settings (all of the S3 ones, or none):
 *   BACKUP_S3_ENDPOINT          https://<account>.r2.cloudflarestorage.com, https://s3.us-west-004.backblazeb2.com, ...
 *   BACKUP_S3_BUCKET            the bucket (path-style requests: <endpoint>/<bucket>/<key>)
 *   BACKUP_S3_REGION            the signing region (default "auto", which R2 uses; B2/AWS: the bucket's region)
 *   BACKUP_S3_ACCESS_KEY_ID     an access key that may only write to that bucket
 *   BACKUP_S3_SECRET_ACCESS_KEY
 *   BACKUP_S3_PREFIX            folder for the files (default "blockroom/")
 *   BACKUP_ENCRYPTION_KEY       32 bytes, as 64 hex characters (node scripts/new-backup-key.mjs makes one)
 * How many copies to keep there is the bucket's lifecycle rule (e.g. delete after 30 days).
 */
import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes } from "node:crypto";
import { gunzipSync, gzipSync } from "node:zlib";
import { trimEnd } from "./text.ts";

/** file format: MAGIC (8 bytes) ‖ IV (12) ‖ GCM tag (16) ‖ ciphertext of gzip(database) */
const MAGIC = Buffer.from("BRBKUP01", "ascii");

export function parseBackupKey(v: string | undefined): Buffer | null {
  const s = v?.trim();
  if (!s) return null;
  if (!/^(0x)?[0-9a-fA-F]{64}$/.test(s)) throw new Error("BACKUP_ENCRYPTION_KEY must be 32 bytes as 64 hex characters");
  return Buffer.from(s.replace(/^0x/, ""), "hex");
}

/** gzip, then AES-256-GCM with a fresh IV. The header is authenticated too. */
export function sealBackup(plain: Buffer, key: Buffer): Buffer {
  if (key.length !== 32) throw new Error("the backup key must be 32 bytes");
  const iv = randomBytes(12);
  const c = createCipheriv("aes-256-gcm", key, iv);
  c.setAAD(MAGIC);
  const body = Buffer.concat([c.update(gzipSync(plain)), c.final()]);
  return Buffer.concat([MAGIC, iv, c.getAuthTag(), body]);
}

/** The database back from a sealed backup; throws on a wrong key or any change to the file. */
export function openBackup(sealed: Buffer, key: Buffer): Buffer {
  if (sealed.length < MAGIC.length + 28 || !sealed.subarray(0, MAGIC.length).equals(MAGIC)) throw new Error("not an Ombriq backup");
  const iv = sealed.subarray(8, 20);
  const tag = sealed.subarray(20, 36);
  const d = createDecipheriv("aes-256-gcm", key, iv);
  d.setAAD(MAGIC);
  d.setAuthTag(tag);
  return gunzipSync(Buffer.concat([d.update(sealed.subarray(36)), d.final()]));
}

export interface S3Target {
  endpoint: string;
  bucket: string;
  region: string;
  accessKeyId: string;
  secretAccessKey: string;
  prefix: string;
}

export interface OffsiteConfig {
  s3: S3Target;
  key: Buffer;
}

/** The off-site settings, null when none are set; throws when only some are (a half setup must not pass silently). */
export function offsiteFromEnv(env: Record<string, string | undefined>): OffsiteConfig | null {
  const v = (k: string) => env[k]?.trim() || undefined;
  const need = ["BACKUP_S3_ENDPOINT", "BACKUP_S3_BUCKET", "BACKUP_S3_ACCESS_KEY_ID", "BACKUP_S3_SECRET_ACCESS_KEY", "BACKUP_ENCRYPTION_KEY"];
  const set = need.filter((k) => v(k));
  if (set.length === 0) return null;
  if (set.length < need.length) throw new Error(`off-site backups need all of ${need.join(", ")}; missing ${need.filter((k) => !v(k)).join(", ")}`);
  const endpoint = trimEnd(v("BACKUP_S3_ENDPOINT")!, "/");
  if (!/^https:\/\/[^/\s]+$/.test(endpoint)) throw new Error("BACKUP_S3_ENDPOINT must be https://host, without a path");
  const bucket = v("BACKUP_S3_BUCKET")!;
  if (!/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(bucket)) throw new Error("BACKUP_S3_BUCKET is not a valid bucket name");
  const prefix = (v("BACKUP_S3_PREFIX") ?? "blockroom/").replace(/^\/+/, "");
  if (!/^[\w./-]*$/.test(prefix)) throw new Error("BACKUP_S3_PREFIX may hold letters, digits, _ . / - only");
  return {
    s3: { endpoint, bucket, region: v("BACKUP_S3_REGION") ?? "auto", accessKeyId: v("BACKUP_S3_ACCESS_KEY_ID")!, secretAccessKey: v("BACKUP_S3_SECRET_ACCESS_KEY")!, prefix: prefix && !prefix.endsWith("/") ? `${prefix}/` : prefix },
    key: parseBackupKey(v("BACKUP_ENCRYPTION_KEY"))!,
  };
}

const sha256 = (b: Buffer | string) => createHash("sha256").update(b).digest("hex");
const hmac = (k: Buffer | string, s: string) => createHmac("sha256", k).update(s).digest();
/** RFC 3986 encoding of a path segment, as SigV4 wants it */
const encodeSegment = (s: string) => encodeURIComponent(s).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);

/**
 * AWS Signature Version 4 for one request with no query string: returns the headers to send, authorization
 * included. `headers` are the extra ones to sign (lowercase names). Pure on its inputs, for tests.
 */
export function signV4(o: {
  method: string;
  url: string;
  headers?: Record<string, string>;
  payloadHash: string;
  accessKeyId: string;
  secretAccessKey: string;
  region: string;
  service?: string;
  amzDate: string; // YYYYMMDDTHHMMSSZ
}): Record<string, string> {
  const u = new URL(o.url);
  const service = o.service ?? "s3";
  const date = o.amzDate.slice(0, 8);
  const all: Record<string, string> = { ...(o.headers ?? {}), host: u.host, "x-amz-content-sha256": o.payloadHash, "x-amz-date": o.amzDate };
  const names = Object.keys(all)
    .map((n) => n.toLowerCase())
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)); // byte order, as SigV4 requires (not locale order)
  const lower = Object.fromEntries(Object.entries(all).map(([k, val]) => [k.toLowerCase(), val]));
  const canonicalHeaders = names.map((n) => `${n}:${lower[n].trim().replace(/\s+/g, " ")}\n`).join("");
  const signedHeaders = names.join(";");
  const path = u.pathname.split("/").map((s) => encodeSegment(decodeURIComponent(s))).join("/");
  const canonical = [o.method, path, "", canonicalHeaders, signedHeaders, o.payloadHash].join("\n");
  const scope = `${date}/${o.region}/${service}/aws4_request`;
  const toSign = ["AWS4-HMAC-SHA256", o.amzDate, scope, sha256(canonical)].join("\n");
  const kSigning = hmac(hmac(hmac(hmac(`AWS4${o.secretAccessKey}`, date), o.region), service), "aws4_request");
  const signature = createHmac("sha256", kSigning).update(toSign).digest("hex");
  return { ...all, authorization: `AWS4-HMAC-SHA256 Credential=${o.accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}` };
}

export const amzDateOf = (d: Date) => d.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");

/** PUT one object. Throws with the storage's status (and its error code, if it gives one) when it refuses. */
export async function s3Put(t: S3Target, key: string, body: Buffer, fetchFn: typeof fetch = fetch, now = new Date()): Promise<void> {
  const url = `${t.endpoint}/${t.bucket}/${t.prefix}${key}`;
  const headers = signV4({
    method: "PUT",
    url,
    headers: { "content-type": "application/octet-stream" },
    payloadHash: sha256(body),
    accessKeyId: t.accessKeyId,
    secretAccessKey: t.secretAccessKey,
    region: t.region,
    amzDate: amzDateOf(now),
  });
  delete headers.host; // fetch sets it
  const res = await fetchFn(url, { method: "PUT", headers, body: new Uint8Array(body), signal: AbortSignal.timeout(120_000) });
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    const code = /<Code>([^<]{1,64})<\/Code>/.exec(text)?.[1];
    throw new Error(`storage answered ${res.status}${code ? ` ${code}` : ""}`);
  }
}
