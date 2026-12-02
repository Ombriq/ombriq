/**
 * The escrow code check (escrow-check.ts) against real deployments on anvil: Ombriq's OtcEscrow passes with any
 * constructor values (they are immutables, zeroed before hashing) and then has those values checked; another
 * contract, an empty address, or an escrow deployed for another name, token or vault fails. And the written
 * fingerprint must match the current forge build, so it can't go stale after a contract change.
 */
import assert from "node:assert/strict";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { after, before, describe, it } from "node:test";
import { createPublicClient, createWalletClient, getAddress, http, type Abi, type Address, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { foundry } from "viem/chains";
import { checkEscrow, maskedCodeHash } from "../src/escrow-check.ts";
import { ESCROW_FINGERPRINT } from "../src/escrow-fingerprint.ts";

const OUT = new URL("../../contracts/out/", import.meta.url);
const ART = new URL("OtcEscrow.sol/OtcEscrow.json", OUT);
const PORT = 8641;
const RPC = `http://127.0.0.1:${PORT}`;
const DEPLOYER = "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80";
const canRun = existsSync(ART) && spawnSync("anvil", ["--version"]).status === 0;
// the constructor wants KNTQ and the platform token to be contracts (and different): stand-in tokens, deployed below
let KNTQ: Address;
let OMBRIQ: Address;
const VAULT: Address = "0x00000000000000000000000000000000000000b2";

let anvil: ChildProcess | undefined;
const pc = createPublicClient({ chain: foundry, transport: http(RPC) });
const wallet = createWalletClient({ chain: foundry, account: privateKeyToAccount(DEPLOYER), transport: http(RPC) });
const art = (file: string, name: string) => {
  const j = JSON.parse(readFileSync(new URL(`${file}/${name}.json`, OUT), "utf8"));
  return { abi: j.abi as Abi, bytecode: j.bytecode.object as Hex };
};
const deploy = async (file: string, name: string, args: unknown[]) => {
  const { abi, bytecode } = art(file, name);
  const hash = await wallet.deployContract({ abi, bytecode, args });
  return (await pc.waitForTransactionReceipt({ hash })).contractAddress as Address;
};

before(async () => {
  if (!canRun) return;
  anvil = spawn("anvil", ["--port", String(PORT), "--silent"], { stdio: "ignore" });
  for (let i = 0; ; i++) {
    try {
      await pc.getChainId();
      break;
    } catch {
      if (i > 50) throw new Error("anvil did not start");
      await new Promise((r) => setTimeout(r, 200));
    }
  }
  KNTQ = await deploy("Mocks.sol", "MockToken", ["Kinetiq", "KNTQ", 18]);
  OMBRIQ = await deploy("Mocks.sol", "MockToken", ["Ombriq", "OMBRIQ", 18]);
});
after(() => anvil?.kill());

describe("escrow code check", { skip: !canRun && "anvil or forge build output missing" }, () => {
  it("the written fingerprint is the current build's", async () => {
    const script = "../scripts/escrow-fingerprint.mjs"; // a plain .mjs (no types): imported by name
    const { fingerprintOf } = (await import(script)) as { fingerprintOf: (artifact: unknown) => unknown };
    assert.deepEqual(fingerprintOf(JSON.parse(readFileSync(ART, "utf8"))), JSON.parse(JSON.stringify(ESCROW_FINGERPRINT)), "run node scripts/escrow-fingerprint.mjs after changing OtcEscrow.sol");
  });

  it("passes Ombriq's escrow with its expected values, whatever they are", async () => {
    const escrow = await deploy("OtcEscrow.sol", "OtcEscrow", ["Ombriq", KNTQ, VAULT, OMBRIQ]);
    const r = await checkEscrow(pc, escrow, { chainId: 31337, productName: "Ombriq", quoteToken: KNTQ, burnToken: OMBRIQ, feeRecipient: VAULT });
    assert.deepEqual(r, { address: getAddress(escrow), code: true, ok: true, problems: [] });
    // the same code deployed with other constructor values is still the escrow's code: then the values decide
    // another desk's deployment: other name, the tokens swapped, fees to someone else
    const other = await deploy("OtcEscrow.sol", "OtcEscrow", ["Other desk", OMBRIQ, "0x00000000000000000000000000000000000000d4", KNTQ]);
    const o = await checkEscrow(pc, other, { chainId: 31337, productName: "Ombriq", quoteToken: KNTQ, burnToken: OMBRIQ, feeRecipient: VAULT });
    assert.equal(o.code, true, "it is the escrow's code");
    assert.equal(o.ok, false);
    assert.equal(o.problems.length, 5, o.problems.join("; "));
    assert.match(o.problems.join("; "), /different product name/);
    assert.match(o.problems.join("; "), /signing domain/);
    assert.match(o.problems.join("; "), /quote token/);
    assert.match(o.problems.join("; "), /platform token/);
    assert.match(o.problems.join("; "), /fees go to/);
    // on another chain id the signing domain is wrong
    assert.match((await checkEscrow(pc, escrow, { chainId: 99901, productName: "Ombriq" })).problems.join(), /signing domain/);
  });

  it("fails another contract, an empty address, and tampered code", async () => {
    const token = await deploy("Mocks.sol", "MockToken", ["Fake", "FAKE", 18]);
    const t = await checkEscrow(pc, token, { chainId: 31337, productName: "Ombriq" });
    assert.equal(t.ok, false);
    assert.equal(t.code, false);
    assert.match(t.problems[0], /not Ombriq's escrow/);
    const empty = await checkEscrow(pc, "0x000000000000000000000000000000000000dEaD", { chainId: 31337, productName: "Ombriq" });
    assert.match(empty.problems[0], /no contract/);
    // one changed byte outside the immutable slots changes the hash
    const code = (await pc.getCode({ address: await deploy("OtcEscrow.sol", "OtcEscrow", ["Ombriq", KNTQ, VAULT, OMBRIQ]) }))!;
    assert.equal(maskedCodeHash(code), ESCROW_FINGERPRINT.maskedCodeHash);
    const i = 2 + 2 * 100; // byte 100, before the first immutable slot
    const tampered = `${code.slice(0, i)}${code.slice(i, i + 2) === "00" ? "01" : "00"}${code.slice(i + 2)}` as Hex;
    assert.notEqual(maskedCodeHash(tampered), ESCROW_FINGERPRINT.maskedCodeHash);
    assert.equal(maskedCodeHash(`${code}00`), null, "a different length");
  });
});
