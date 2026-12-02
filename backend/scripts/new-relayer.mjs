// Make the relayer's key and write it into backend/.env, without ever printing it.
//   node scripts/new-relayer.mjs
// Prints only the address to fund. Refuses to replace a key that is already set.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";

const env = fileURLToPath(new URL("../.env", import.meta.url));
const example = fileURLToPath(new URL("../.env.example", import.meta.url));
let text = existsSync(env) ? readFileSync(env, "utf8") : readFileSync(example, "utf8");

const current = /^RELAYER_PRIVATE_KEY=(0x)?([0-9a-fA-F]{64})\s*$/m.exec(text);
if (current) {
  console.log("A relayer key is already set in backend/.env; nothing changed.");
  console.log("Relayer address:", privateKeyToAccount(`0x${current[2]}`).address);
  process.exit(0);
}

const key = generatePrivateKey();
text = /^RELAYER_PRIVATE_KEY=.*$/m.test(text) ? text.replace(/^RELAYER_PRIVATE_KEY=.*$/m, `RELAYER_PRIVATE_KEY=${key}`) : `${text.trimEnd()}\nRELAYER_PRIVATE_KEY=${key}\n`;
writeFileSync(env, text, { mode: 0o600 });
console.log("Relayer key written to backend/.env (not shown).");
console.log("Relayer address:", privateKeyToAccount(key).address);
