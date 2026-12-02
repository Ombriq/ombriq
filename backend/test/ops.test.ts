import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, it } from "node:test";
import { parseEther } from "viem";
import { backupDir, backupNow } from "../src/backup.ts";
import { createMonitor } from "../src/monitor.ts";

const RELAYER = "0x5555555555555555555555555555555555555555";

describe("relayer monitor", () => {
  it("flags low balances once, says when they're back, and reports them", async () => {
    let l1 = parseEther("1");
    let l2 = parseEther("1");
    const alerts: string[] = [];
    const m = createMonitor({
      relayer: RELAYER,
      hyperEvm: { getBalance: async () => l1 },
      elysium: { getBalance: async () => l2 },
      alert: async (t) => void alerts.push(t),
      now: () => 1_800_000_000,
    });
    assert.deepEqual((await m.check()).low, []);
    l1 = parseEther("0.01");
    assert.deepEqual((await m.check()).low, ["hyperEvm"]);
    await m.check(); // still low: no second alert
    assert.equal(alerts.length, 1);
    assert.match(alerts[0], /low on HYPE on HyperEVM/);
    l1 = parseEther("2");
    l2 = parseEther("0.001");
    const s = await m.check();
    assert.deepEqual(s.low, ["elysium"]);
    assert.equal(s.hyperEvm, parseEther("2").toString());
    assert.equal(alerts.length, 3, "HyperEVM back, Elysium low");
    assert.match(alerts[1], /back/);
    assert.equal(m.status().checkedAt, 1_800_000_000);
  });

  it("keeps the last reading when a read fails, and does nothing without a relayer", async () => {
    let fail = false;
    const m = createMonitor({ relayer: RELAYER, hyperEvm: { getBalance: async () => (fail ? Promise.reject(new Error("down")) : 5n) }, elysium: { getBalance: async () => 6n } });
    await m.check();
    fail = true;
    assert.equal((await m.check()).hyperEvm, "5");
    const none = createMonitor({ relayer: null, hyperEvm: { getBalance: async () => 0n }, elysium: { getBalance: async () => 0n } });
    assert.deepEqual((await none.check()).low, []);
  });
});

describe("database backups", () => {
  it("snapshots the database next to it and keeps the newest copies", () => {
    const dir = mkdtempSync(join(tmpdir(), "desk-db-"));
    const path = join(dir, "desk.db");
    const db = new DatabaseSync(path);
    db.exec("CREATE TABLE t (x INTEGER); INSERT INTO t VALUES (42);");
    for (let i = 0; i < 4; i++) backupNow(db, path, 2, 1_800_000_000_000 + i * 1000);
    const files = readdirSync(backupDir(path)!);
    assert.equal(files.length, 2, "only the newest two are kept");
    const copy = new DatabaseSync(join(backupDir(path)!, files[1]));
    assert.equal((copy.prepare("SELECT x FROM t").get() as { x: number }).x, 42);
    assert.equal(backupNow(db, ":memory:"), null);
    assert.equal(existsSync(join(dir, "backups")), true);
  });
});
