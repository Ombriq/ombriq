import { decodeEventLog, decodeFunctionData, getAddress, type Address, type Hex, type PublicClient } from "viem";
import { MakerDeskAbi } from "./abi/MakerDesk.ts";
import { OtcEscrowAbi } from "./abi/OtcEscrow.ts";
import { checkMakerDesk, deskTerms, quoteSigner, type FirmQuote } from "./firm.ts";
import { dealId, termsToJson, type Terms } from "./terms.ts";

/**
 * A public receipt for a settled deal, rebuilt from the chain alone: the settlement transaction's input
 * carries the full deal terms, and its Settled event carries the fee split. Nothing comes from our database.
 */
export interface DealReceipt {
  txHash: Hex;
  dealId: Hex;
  block: string;
  timestamp: number;
  /** which deposit completed the deal, or "fill" when a firm quote was filled in one transaction */
  settledBy: "depositPayment" | "depositTokens" | "depositTokensFor" | "fill";
  /** a filled firm quote: the maker's desk was both sides of the escrow deal, so these are the real ones */
  fill?: { desk: Address; taker: Address; to: Address; deskSells: boolean; takerKey: Address; /** who signed the quote for the desk */ signer?: Address };
  terms: ReturnType<typeof termsToJson>;
  protocolFee: string;
  referrerFee: string;
  relayerFee: string;
  sellerProceeds: string;
}

type TxLike = { to: Address | null; from?: Address; input: Hex };
type ReceiptLike = { status: "success" | "reverted"; blockNumber: bigint; logs: { address: Address; data: Hex; topics: Hex[] }[] };

/**
 * Pure part, so it can be tested without a chain. Throws when the tx isn't an Ombriq settlement. `deskOn` is given
 * when tx.to is a MakerDesk whose code was checked (firm.ts), with the chain it is on: then the call is a fill.
 */
export function parseReceipt(opts: { escrow: Address; txHash: Hex; tx: TxLike; receipt: ReceiptLike; timestamp: number; deskOn?: number | null }): DealReceipt {
  const { escrow, txHash, tx, receipt, timestamp, deskOn } = opts;
  if (receipt.status !== "success") throw new Error("this transaction failed");
  if (!tx.to || (!deskOn && getAddress(tx.to) !== getAddress(escrow))) throw new Error("not a transaction to the Ombriq escrow");

  type Settled = { dealId: Hex; protocolFee: bigint; referrerFee: bigint; relayerFee: bigint; sellerProceeds: bigint };
  let settled = null as Settled | null;
  for (const log of receipt.logs) {
    if (getAddress(log.address) !== getAddress(escrow)) continue;
    try {
      const ev = decodeEventLog({ abi: OtcEscrowAbi, data: log.data, topics: log.topics as [Hex, ...Hex[]] });
      if (ev.eventName === "Settled") settled = ev.args as unknown as Settled;
    } catch {
      /* other events */
    }
  }
  if (!settled) throw new Error("this transaction didn't settle a deal");

  let terms: Terms;
  let settledBy: DealReceipt["settledBy"];
  let fill: DealReceipt["fill"];
  if (deskOn) {
    const call = decodeFunctionData({ abi: MakerDeskAbi, data: tx.input });
    if (call.functionName !== "fill" && call.functionName !== "fillWithPermit") throw new Error("unexpected desk call");
    const [q, , take] = call.args as unknown as [FirmQuote, Hex, { to: Address; referrer: Address }];
    const desk = getAddress(tx.to);
    terms = deskTerms(deskOn, desk, q, getAddress(take.to), getAddress(take.referrer));
    settledBy = "fill";
    fill = { desk, taker: getAddress(tx.from!), to: getAddress(take.to), deskSells: q.deskSells, takerKey: getAddress(q.takerKey) };
  } else {
    const call = decodeFunctionData({ abi: OtcEscrowAbi, data: tx.input });
    if (call.functionName !== "depositPayment" && call.functionName !== "depositTokens" && call.functionName !== "depositTokensFor")
      throw new Error("unexpected escrow call");
    terms = (call.args as readonly unknown[])[0] as Terms;
    settledBy = call.functionName;
  }
  if (dealId(terms) !== settled.dealId) throw new Error("deal terms don't match the settlement event");

  return {
    txHash,
    dealId: settled.dealId,
    block: receipt.blockNumber.toString(),
    timestamp,
    settledBy,
    ...(fill ? { fill } : {}),
    terms: termsToJson(terms),
    protocolFee: settled.protocolFee.toString(),
    referrerFee: settled.referrerFee.toString(),
    relayerFee: settled.relayerFee.toString(),
    sellerProceeds: settled.sellerProceeds.toString(),
  };
}

export async function readReceipt(client: PublicClient, escrows: Address | Address[], txHash: Hex): Promise<DealReceipt> {
  const [tx, receipt] = await Promise.all([client.getTransaction({ hash: txHash }), client.getTransactionReceipt({ hash: txHash })]);
  const list = Array.isArray(escrows) ? escrows : [escrows];
  // the escrow this transaction went to, when it is one of ours (parseReceipt rejects anything else)
  const direct = list.find((a) => tx.to && a.toLowerCase() === tx.to.toLowerCase());
  // or a maker's desk settling on one of them: only a contract with exactly the published MakerDesk code counts
  let escrow = direct ?? list[0];
  let deskOn: number | null = null;
  if (!direct && tx.to) {
    for (const e of list) {
      if (!(await checkMakerDesk(client, tx.to, e)).ok) continue;
      [escrow, deskOn] = [e, tx.chainId ?? (await client.getChainId())];
      break;
    }
  }
  const block = await client.getBlock({ blockNumber: receipt.blockNumber });
  const r = parseReceipt({ escrow, txHash, tx, receipt, timestamp: Number(block.timestamp), deskOn });
  if (r.fill && deskOn) {
    // the desk took the quote only with its signer's signature, so whoever that recovers to stood behind it
    const [quote, sig] = decodeFunctionData({ abi: MakerDeskAbi, data: tx.input }).args as unknown as [FirmQuote, Hex];
    const signer = await quoteSigner(deskOn, { desk: r.fill.desk, quote, sig });
    if (signer) r.fill.signer = signer;
  }
  return r;
}
