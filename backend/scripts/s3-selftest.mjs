// Off-site backup against a real S3-compatible server (MinIO), end to end: create a bucket, upload a sealed
// database with the server's own s3Put, download it, open it, check the database. Run inside the Ombriq image:
//   S3_ENDPOINT=http://minio:9000 S3_KEY=... S3_SECRET=... node scripts/s3-selftest.mjs
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { amzDateOf, openBackup, s3Put, sealBackup, signV4 } from "../src/offsite.ts";

const endpoint = process.env.S3_ENDPOINT;
const accessKeyId = process.env.S3_KEY;
const secretAccessKey = process.env.S3_SECRET;
const region = process.env.S3_REGION ?? "us-east-1";
const sha = (b) => createHash("sha256").update(b).digest("hex");
const signed = async (method, path, body = Buffer.alloc(0), secret = secretAccessKey) => {
  const url = `${endpoint}${path}`;
  const h = signV4({ method, url, payloadHash: sha(body), accessKeyId, secretAccessKey: secret, region, amzDate: amzDateOf(new Date()) });
  delete h.host;
  return fetch(url, { method, headers: h, body: method === "GET" ? undefined : new Uint8Array(body) });
};

const bucket = `selftest-${randomBytes(4).toString("hex")}`;
const mk = await signed("PUT", `/${bucket}`);
if (!mk.ok) throw new Error(`create bucket: ${mk.status} ${await mk.text()}`);
console.log("bucket created:", bucket);

const dir = mkdtempSync(join(tmpdir(), "s3-"));
const dbPath = join(dir, "desk.db");
const db = new DatabaseSync(dbPath);
db.exec("CREATE TABLE rfqs (id TEXT PRIMARY KEY, note TEXT)");
for (let i = 0; i < 500; i++) db.prepare("INSERT INTO rfqs VALUES (?, ?)").run(`r${i}`, "x".repeat(200));
db.close();
const plain = readFileSync(dbPath);
const key = randomBytes(32);
const sealedFile = sealBackup(plain, key);

const t = { endpoint, bucket, region, accessKeyId, secretAccessKey, prefix: "blockroom/" };
await s3Put(t, "desk-selftest.db.gz.enc", sealedFile);
console.log(`uploaded with s3Put: ${sealedFile.length} bytes (database ${plain.length})`);

const got = await signed("GET", `/${bucket}/blockroom/desk-selftest.db.gz.enc`);
if (!got.ok) throw new Error(`download: ${got.status}`);
const back = Buffer.from(await got.arrayBuffer());
if (!back.equals(sealedFile)) throw new Error("downloaded bytes differ from what was uploaded");
const restored = join(dir, "restored.db");
writeFileSync(restored, openBackup(back, key));
const r = new DatabaseSync(restored, { readOnly: true });
const ok = r.prepare("PRAGMA integrity_check").get().integrity_check;
const n = r.prepare("SELECT COUNT(*) AS n FROM rfqs").get().n;
r.close();
if (ok !== "ok" || n !== 500) throw new Error(`restored database: integrity ${ok}, ${n} rows`);
console.log(`downloaded, identical, decrypted: integrity ${ok}, ${n} rows`);

try {
  await s3Put({ ...t, secretAccessKey: "wrong-secret-0000000000000000000000000000" }, "x", Buffer.from("x"));
  throw new Error("a wrong secret was accepted");
} catch (e) {
  if (!/storage answered 403/.test(e.message)) throw e;
  console.log("wrong secret refused:", e.message);
}
console.log("S3 SELFTEST PASSED");
