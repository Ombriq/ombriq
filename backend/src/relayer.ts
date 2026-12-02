import type { EscrowCheck } from "./escrow-check.ts";
import type { Desk } from "./desks.ts";
import { encodeFunctionData, verifyTypedData, zeroAddress, type Address, type Hex, type PublicClient } from "viem";
import { OtcEscrowAbi } from "./abi/OtcEscrow.ts";
import type { Sender } from "./chain.ts";
import type { Config } from "./config.ts";
import { dealId, type Terms } from "./terms.ts";

export interface Permit {
  deadline: bigint;
  v: number;
  r: Hex;
  s: Hex;
}

export const NO_PERMIT: Permit = { deadline: 0n, v: 0, r: `0x${"0".repeat(64)}`, s: `0x${"0".repeat(64)}` };

export class RelayError extends Error {
  status: 400 | 409 | 503;
  constructor(status: 400 | 409 | 503, message: string) {
    super(message);
    this.status = status;
  }
}

export interface Relayer {
  info(): {
    enabled: boolean;
    address: Address | null;
    problem: string | null;
    /** the least relayerFee it takes, per fee token (lowercase symbol -> base units): hype, kntq on Elysium; hype, usdc on HyperEVM */
    minFee: { hype: string; kntq?: string; usdc?: string };
    /** how its transactions reach Elysium */
    sendMode: Config["send"]["mode"];
  };
  relayDeposit(terms: Terms, permit: Permit, sellerSig: Hex, escrow?: Address): Promise<{ txHash: Hex; dealId: Hex }>;
}

/** EIP-712 typed data the seller (ghost wallet) signs so this relayer may deposit for it. */
export function depositTypedData(cfg: Pick<Config, "chainId" | "productName">, escrow: Address, id: Hex, relayer: Address) {
  return {
    domain: { name: cfg.productName, version: "1", chainId: cfg.chainId, verifyingContract: escrow },
    types: { Deposit: [{ name: "dealId", type: "bytes32" }, { name: "relayer", type: "address" }] },
    primaryType: "Deposit",
    message: { dealId: id, relayer },
  } as const;
}

/**
 * Gasless "ghost" deposit relayer.
 * It only relays when the buyer has already funded the deal, so the relayed deposit
 * settles in the same transaction and the relayer is paid `relayerFee` right away.
 * Otherwise a buyer who never pays would leave the relayer eating the gas.
 * On Elysium its transaction goes through the inbox on HyperEVM (see chain.ts), so it lands seconds later.
 */
export function createRelayer(
  cfg: Config,
  deps: {
    publicClient: PublicClient;
    sender: Sender | null;
    /** the escrow's code check (escrow-check.ts): null while it runs; without it the relayer trusts ESCROW_ADDRESS */
    escrowCheck?: () => EscrowCheck | null;
    /** relay on another desk's chain (desks.ts): its escrow, chain id, fee tokens and minimums; default the primary desk */
    desk?: Desk;
  },
): Relayer {
  const { publicClient, sender } = deps;
  const desk = deps.desk;
  const escrowAddr = desk ? desk.escrow : cfg.escrow;
  const chainId = desk ? desk.chainId : cfg.chainId;
  const sendMode = desk ? desk.send : cfg.send.mode;
  /** the pay tokens its fee may be in, with the least it takes (base units) */
  const minFees: Map<string, bigint> = desk
    ? desk.relayerMinFee
    : new Map<string, bigint>([[zeroAddress, cfg.relayerMinFee.hype], ...(cfg.kntq ? [[cfg.kntq.toLowerCase(), cfg.relayerMinFee.kntq] as [string, bigint]] : [])]);
  const feeSymbols = desk ? desk.payTokens.filter((t) => minFees.has(t.address.toLowerCase())).map((t) => t.symbol) : ["HYPE", "KNTQ"];
  const minFeeInfo = (): Record<string, string> => {
    const out: Record<string, string> = {};
    for (const t of desk?.payTokens ?? [{ symbol: "HYPE", address: zeroAddress }, ...(cfg.kntq ? [{ symbol: "KNTQ", address: cfg.kntq }] : [])]) {
      const v = minFees.get(t.address.toLowerCase());
      if (v !== undefined) out[t.symbol.toLowerCase()] = v.toString();
    }
    return out;
  };
  const checkProblem = () => {
    if (!deps.escrowCheck) return null;
    const c = deps.escrowCheck();
    if (!c) return "checking the escrow's code";
    return c.ok ? null : `the escrow failed its code check: ${c.problems.join("; ")}`;
  };
  const enabled = Boolean(sender && escrowAddr);

  return {
    info: () => ({
      enabled,
      address: sender?.address ?? null,
      problem: cfg.relayerKeyProblem ?? (cfg.relayerKey && !escrowAddr ? (desk ? `waiting for ${desk.name}'s escrow` : "waiting for ESCROW_ADDRESS") : escrowAddr ? checkProblem() : null),
      minFee: minFeeInfo() as { hype: string; kntq?: string; usdc?: string },
      sendMode,
    }),

    async relayDeposit(terms, permit, sellerSig, wanted) {
      if (!enabled || !sender || !escrowAddr) throw new RelayError(503, "relayer is not configured");
      if (wanted && wanted.toLowerCase() !== escrowAddr.toLowerCase()) throw new RelayError(400, "unknown escrow");
      const problem = checkProblem();
      if (problem) throw new RelayError(503, problem);
      const escrow = escrowAddr;
      const id = dealId(terms);
      const now = BigInt(Math.floor(Date.now() / 1000));
      // an inbox post runs seconds (sometimes minutes) after it is sent: leave room; a direct send needs less
      const margin = sendMode === "inbox" ? 300n : 120n;
      if (terms.deadline <= now + margin) throw new RelayError(400, sendMode === "inbox" ? "deal deadline too close (needs 5 minutes for Elysium's inbox)" : "deal deadline too close (needs 2 minutes)");

      const minFee = minFees.get(terms.payToken.toLowerCase());
      if (minFee === undefined) {
        throw new RelayError(400, `veil delivery is only available for deals paid in ${feeSymbols.join(" or ")}`);
      }
      if (terms.relayerFee < minFee) throw new RelayError(400, `relayerFee below minimum ${minFee}`);

      const ok = await verifyTypedData({
        address: terms.seller,
        ...depositTypedData({ chainId, productName: cfg.productName }, escrow, id, sender.address),
        signature: sellerSig,
      });
      if (!ok) throw new RelayError(400, "seller signature does not authorize this relayer");

      const [status, buyerFunded, sellerFunded] = await publicClient.readContract({
        address: escrow,
        abi: OtcEscrowAbi,
        functionName: "deals",
        args: [id],
      });
      if (status > 1 || sellerFunded) throw new RelayError(409, "deal already settled, refunded or seller-funded");
      if (!buyerFunded) throw new RelayError(409, "buyer has not deposited yet; relay after the buyer funds the deal");

      // Simulate first: a revert costs nothing here.
      await publicClient.simulateContract({
        account: sender.address,
        address: escrow,
        abi: OtcEscrowAbi,
        functionName: "depositTokensFor",
        args: [terms, permit, sellerSig],
      });
      const data = encodeFunctionData({ abi: OtcEscrowAbi, functionName: "depositTokensFor", args: [terms, permit, sellerSig] });
      const txHash = await sender.send({ to: escrow, data });
      return { txHash, dealId: id };
    },
  };
}
