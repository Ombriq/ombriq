import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";
import { createBackups } from "../src/backup.ts";
import { openDb } from "../src/db.ts";
import { offsiteFromEnv, openBackup, s3Put, sealBackup, signV4, type OffsiteConfig } from "../src/offsite.ts";

const KEY_HEX = "11".repeat(32);
const KEY = Buffer.from(KEY_HEX, "hex");
const sha = (b: Buffer | string) => createHash("sha256").update(b).digest("hex");
const ENV = {
  BACKUP_S3_ENDPOINT: "https://acct.r2.cloudflarestorage.com",
  BACKUP_S3_BUCKET: "blockroom-backups",
  BACKUP_S3_ACCESS_KEY_ID: "AKID",
  BACKUP_S3_SECRET_ACCESS_KEY: "SECRET",
  BACKUP_ENCRYPTION_KEY: KEY_HEX,
};

describe("off-site backups", () => {
  it("signs requests exactly as AWS documents (Signature Version 4 examples for S3)", () => {
    const cred = { accessKeyId: "AKIAIOSFODNN7EXAMPLE", secretAccessKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY", region: "us-east-1", amzDate: "20130524T000000Z" };
    const get = signV4({ ...cred, method: "GET", url: "https://examplebucket.s3.amazonaws.com/test.txt", headers: { range: "bytes=0-9" }, payloadHash: sha("") });
    assert.equal(
      get.authorization,
      "AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE/20130524/us-east-1/s3/aws4_request, SignedHeaders=host;range;x-amz-content-sha256;x-amz-date, Signature=f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41",
    );
    const put = signV4({
      ...cred,
      method: "PUT",
      url: "https://examplebucket.s3.amazonaws.com/test$file.text",
      headers: { date: "Fri, 24 May 2013 00:00:00 GMT", "x-amz-storage-class": "REDUCED_REDUNDANCY" },
      payloadHash: sha("Welcome to Amazon S3."),
    });
    assert.match(put.authorization, /Signature=98ad721746da40c64f1a55b78f14c238d841ea1380cd77a1b5971af0ece108bd$/);
  });

  it("encrypts so only the key opens it, and any change to the file is caught", () => {
    const plain = Buffer.from("SQLite format 3\0".repeat(500));
    const a = sealBackup(plain, KEY);
    const b = sealBackup(plain, KEY);
    assert.notDeepEqual(a, b, "a fresh IV each time");
    assert.ok(a.length < plain.length, "compressed before it is encrypted");
    assert.ok(!a.includes(Buffer.from("SQLite")), "no plaintext in the file");
    assert.deepEqual(openBackup(a, KEY), plain);
    assert.throws(() => openBackup(a, Buffer.alloc(32, 2)), /unable to authenticate|auth/i);
    const flipped = Buffer.from(a);
    flipped[flipped.length - 5] ^= 1;
    assert.throws(() => openBackup(flipped, KEY));
    const header = Buffer.from(a);
    header[3] ^= 1;
    assert.throws(() => openBackup(header, KEY), /not an Ombriq backup/);
    assert.throws(() => sealBackup(plain, Buffer.alloc(16)), /32 bytes/);
  });

  it("reads its settings: none is off, some is an error, wrong values are refused", () => {
    assert.equal(offsiteFromEnv({}), null);
    assert.throws(() => offsiteFromEnv({ BACKUP_S3_BUCKET: "b" }), /missing BACKUP_S3_ENDPOINT, BACKUP_S3_ACCESS_KEY_ID, BACKUP_S3_SECRET_ACCESS_KEY, BACKUP_ENCRYPTION_KEY/);
    const c = offsiteFromEnv(ENV)!;
    assert.deepEqual(c.s3, { endpoint: ENV.BACKUP_S3_ENDPOINT, bucket: ENV.BACKUP_S3_BUCKET, region: "auto", accessKeyId: "AKID", secretAccessKey: "SECRET", prefix: "blockroom/" });
    assert.deepEqual(c.key, KEY);
    assert.equal(offsiteFromEnv({ ...ENV, BACKUP_S3_PREFIX: "/desk/prod", BACKUP_S3_REGION: "us-west-004" })!.s3.prefix, "desk/prod/");
    assert.equal(offsiteFromEnv({ ...ENV, BACKUP_S3_ENDPOINT: "https://acct.r2.cloudflarestorage.com/" })!.s3.endpoint, ENV.BACKUP_S3_ENDPOINT);
    assert.throws(() => offsiteFromEnv({ ...ENV, BACKUP_S3_ENDPOINT: "http://insecure.example" }), /https/);
    assert.throws(() => offsiteFromEnv({ ...ENV, BACKUP_S3_ENDPOINT: "https://host/bucket" }), /without a path/);
    assert.throws(() => offsiteFromEnv({ ...ENV, BACKUP_S3_BUCKET: "Bad_Bucket" }), /bucket name/);
    assert.throws(() => offsiteFromEnv({ ...ENV, BACKUP_ENCRYPTION_KEY: "abc" }), /64 hex/);
    assert.throws(() => offsiteFromEnv({ ...ENV, BACKUP_S3_PREFIX: "a b" }), /PREFIX/);
  });

  it("uploads with a path-style signed PUT, and reports the storage's refusal", async () => {
    const c = offsiteFromEnv(ENV)!;
    const body = Buffer.from("sealed bytes");
    let seen: { url: string; init: RequestInit } | null = null;
    const ok = (async (url: string, init: RequestInit) => {
      seen = { url, init };
      return new Response(null, { status: 200 });
    }) as unknown as typeof fetch;
    await s3Put(c.s3, "desk-x.db.gz.enc", body, ok, new Date("2026-11-27T12:00:00Z"));
    const s = seen as unknown as { url: string; init: RequestInit };
    assert.equal(s.url, "https://acct.r2.cloudflarestorage.com/blockroom-backups/blockroom/desk-x.db.gz.enc");
    assert.equal(s.init.method, "PUT");
    const h = s.init.headers as Record<string, string>;
    assert.equal(h["x-amz-content-sha256"], sha(body));
    assert.equal(h["x-amz-date"], "20261127T120000Z");
    assert.equal(h.host, undefined, "fetch sets the host");
    assert.match(h.authorization, /^AWS4-HMAC-SHA256 Credential=AKID\/20261127\/auto\/s3\/aws4_request, SignedHeaders=content-type;host;x-amz-content-sha256;x-amz-date, Signature=[0-9a-f]{64}$/);
    assert.deepEqual(Buffer.from(s.init.body as Uint8Array), body);
    const refused = (async () => new Response("<Error><Code>SignatureDoesNotMatch</Code><Message>x</Message></Error>", { status: 403 })) as unknown as typeof fetch;
    await assert.rejects(s3Put(c.s3, "k", body, refused), /storage answered 403 SignatureDoesNotMatch/);
  });

  it("backs up locally and off-site, shows the status, and alerts once when off-site fails and once when it recovers", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ombriq-offsite-"));
    const path = join(dir, "desk.db");
    const db = openDb(path);
    db.prepare("INSERT INTO rfqs (id, manage_hash, token, pay_token, buyer_enc_pubkey, expires_at, created_at) VALUES ('r1','h','t','p','k',1,1)").run();
    const c: OffsiteConfig = offsiteFromEnv(ENV)!;
    const stored: { key: string; body: Buffer }[] = [];
    const alerts: string[] = [];
    let fail = false;
    let t = 1_800_000_000_000;
    const b = createBackups(db, path, {
      offsite: c,
      put: async (_c, key, body) => {
        if (fail) throw new Error("storage answered 403 AccessDenied\nmore");
        stored.push({ key, body });
      },
      alert: async (text) => void alerts.push(text),
      nowMs: () => t,
    });
    assert.deepEqual(b.status(), { lastLocal: null, offsite: true, lastOffsite: null, offsiteError: null });

    const file = (await b.run())!;
    assert.ok(existsSync(file));
    assert.equal(stored.length, 1);
    assert.match(stored[0].key, /^desk-.*\.db\.gz\.enc$/);
    // what was stored opens back into the same database, data included
    const restored = join(dir, "restored.db");
    writeFileSync(restored, openBackup(stored[0].body, KEY));
    assert.deepEqual(readFileSync(restored), readFileSync(file));
    const r = new DatabaseSync(restored, { readOnly: true });
    assert.equal((r.prepare("SELECT id FROM rfqs").get() as { id: string }).id, "r1");
    r.close();
    assert.deepEqual(b.status(), { lastLocal: 1_800_000_000, offsite: true, lastOffsite: 1_800_000_000, offsiteError: null });

    fail = true;
    t += 1000;
    await assert.rejects(b.run(), /AccessDenied/);
    t += 1000;
    await assert.rejects(b.run());
    assert.equal(b.status().offsiteError, "storage answered 403 AccessDenied");
    assert.equal(b.status().lastLocal, 1_800_000_002, "the local copy is still taken");
    assert.equal(b.status().lastOffsite, 1_800_000_000);
    assert.deepEqual(alerts, ["off-site database backup failed: storage answered 403 AccessDenied"], "one alert, not one per try");

    fail = false;
    t += 1000;
    await b.run();
    assert.equal(b.status().offsiteError, null);
    assert.equal(alerts.at(-1), "off-site database backups work again");
    assert.equal(alerts.length, 2);

    // settings given but wrong: shown until fixed; local copies go on
    const misconfigured = createBackups(db, path, { configError: "settings: missing BACKUP_S3_BUCKET" });
    assert.deepEqual(misconfigured.status(), { lastLocal: null, offsite: false, lastOffsite: null, offsiteError: "settings: missing BACKUP_S3_BUCKET" });
    assert.ok(await misconfigured.run());
  });

  it("restores a downloaded backup with the script, checking the database", () => {
    const dir = mkdtempSync(join(tmpdir(), "ombriq-restore-"));
    const path = join(dir, "desk.db");
    const db = openDb(path);
    db.prepare("INSERT INTO rfqs (id, manage_hash, token, pay_token, buyer_enc_pubkey, expires_at, created_at) VALUES ('r1','h','t','p','k',1,1)").run();
    db.close();
    const sealed = join(dir, "desk-x.db.gz.enc");
    writeFileSync(sealed, sealBackup(readFileSync(path), KEY));
    const script = fileURLToPath(new URL("../scripts/restore-backup.mjs", import.meta.url));
    const out = join(dir, "restored.db");
    const run = (dst: string, key: string) => spawnSync(process.execPath, [script, sealed, dst], { env: { ...process.env, BACKUP_ENCRYPTION_KEY: key }, encoding: "utf8" });
    const ok = run(out, KEY_HEX);
    assert.equal(ok.status, 0, ok.stderr);
    assert.match(ok.stdout, /integrity ok, 1 postings/);
    assert.notEqual(run(out, KEY_HEX).status, 0, "never overwrites a file");
    assert.notEqual(run(join(dir, "other.db"), "22".repeat(32)).status, 0, "a wrong key opens nothing");
    assert.equal(existsSync(join(dir, "other.db")), false);
  });
});
