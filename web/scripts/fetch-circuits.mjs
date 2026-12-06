// The shielded pool's proving files: 0xbow's circuits and the keys from their trusted-setup ceremony, fetched from
// privacy-pools-core at a pinned commit into public/circuits and checked against their SHA-256 (the same hashes as
// CIRCUITS in backend/src/shielded.ts; a test keeps the two lists equal). Runs before every build; a file already
// there with the right hash is kept.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const COMMIT = "df4bf730214bf9d0c717a9258f7a74861758c269";
const BASE = `https://raw.githubusercontent.com/0xbow-io/privacy-pools-core/${COMMIT}/packages/circuits`;
export const FILES = [
  { name: "withdraw.wasm", path: "build/withdraw/withdraw_js/withdraw.wasm", sha256: "36cda22791def3d520a55c0fc808369cd5849532a75fab65686e666ed3d55c10" },
  { name: "withdraw.zkey", path: "trusted-setup/final-keys/withdraw.zkey", sha256: "2a893b42174c813566e5c40c715a8b90cd49fc4ecf384e3a6024158c3d6de677" },
  { name: "commitment.wasm", path: "build/commitment/commitment_js/commitment.wasm", sha256: "254d2130607182fd6fd1aee67971526b13cfe178c88e360da96dce92663828d8" },
  { name: "commitment.zkey", path: "trusted-setup/final-keys/commitment.zkey", sha256: "494ae92d64098fda2a5649690ddc5821fcd7449ca5fe8ef99ee7447544d7e1f3" },
];

const sha = (buf) => createHash("sha256").update(buf).digest("hex");

export async function fetchCircuits(dir) {
  mkdirSync(dir, { recursive: true });
  for (const f of FILES) {
    const dest = join(dir, f.name);
    if (existsSync(dest) && sha(readFileSync(dest)) === f.sha256) continue;
    const res = await fetch(`${BASE}/${f.path}`);
    if (!res.ok) throw new Error(`couldn't fetch ${f.name}: HTTP ${res.status}`);
    const buf = Buffer.from(await res.arrayBuffer());
    const got = sha(buf);
    if (got !== f.sha256) throw new Error(`${f.name} has the wrong hash (${got}); not saved`);
    writeFileSync(`${dest}.part`, buf);
    renameSync(`${dest}.part`, dest);
    console.log(`circuits: ${f.name} (${(buf.length / 1e6).toFixed(1)} MB) checked`);
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const dir = process.argv[2] ?? join(dirname(fileURLToPath(import.meta.url)), "../public/circuits");
  await fetchCircuits(dir);
}
