/**
 * Sending signed actions to Hyperliquid's exchange endpoint. Orders are signed by an approved agent key (L1 action);
 * approveAgent and spotSend by the wallet itself (user-signed). Nonces are milliseconds, strictly increasing per
 * process, as Hyperliquid wants (unique, within a day of now). Answers are read strictly: an IOC order that didn't
 * fill, or any per-order error, is an error here, never a silent success.
 */
import { HL_EXCHANGE } from "./market.ts";
import { signL1Action, signUserAction, type Signature, type TypedSigner, type UserSignedType } from "./signing.ts";
import type { Packable } from "./msgpack.ts";

let last = 0;
/** a fresh nonce: now in ms, and always above the last one handed out */
export function nextNonce(nowMs = Date.now()): number {
  last = Math.max(nowMs, last + 1);
  return last;
}

export class HyperliquidError extends Error {}

type Post = (body: object) => Promise<unknown>;
const defaultPost: Post = async (body) => {
  const r = await fetch(HL_EXCHANGE, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), signal: AbortSignal.timeout(15_000) });
  const text = await r.text();
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    throw new HyperliquidError(`Hyperliquid answered ${r.status}: ${text.slice(0, 200)}`);
  }
  return json;
};

/** {"status":"ok", response} or {"status":"err", response: "reason"} */
function unwrap(res: unknown): { type?: string; data?: unknown } {
  const r = res as { status?: string; response?: unknown };
  if (r?.status !== "ok") throw new HyperliquidError(typeof r?.response === "string" ? r.response : `Hyperliquid refused: ${JSON.stringify(res).slice(0, 200)}`);
  return (r.response ?? {}) as { type?: string; data?: unknown };
}

export interface Fill {
  totalSz: string;
  avgPx: string;
  oid: number;
}

/** The order statuses of an "order" answer: each must have filled (an IOC never rests). */
export function readFills(res: unknown): Fill[] {
  const r = unwrap(res);
  const statuses = (r.data as { statuses?: unknown[] } | undefined)?.statuses;
  if (!Array.isArray(statuses)) throw new HyperliquidError("unexpected answer to an order");
  return statuses.map((s) => {
    const x = s as { filled?: Fill; resting?: { oid: number }; error?: string };
    if (x.error) throw new HyperliquidError(x.error);
    if (x.filled) return x.filled;
    if (x.resting) throw new HyperliquidError("the order rested on the book instead of filling");
    throw new HyperliquidError(`unexpected order status ${JSON.stringify(s).slice(0, 120)}`);
  });
}

export function createExchange(post: Post = defaultPost) {
  return {
    /** an L1 action (orders, cancels) signed by `agent` */
    async l1(agent: TypedSigner, action: Packable, nonce = nextNonce()) {
      const signature: Signature = await signL1Action(agent, action, nonce);
      return post({ action, nonce, signature, vaultAddress: null });
    },
    /** a user-signed action (approveAgent, spotSend), signed by the wallet; its nonce is the action's own */
    async user(wallet: TypedSigner, primaryType: UserSignedType, action: Record<string, unknown> & { signatureChainId: `0x${string}` }, nonce: number) {
      const signature = await signUserAction(wallet, primaryType, action);
      return unwrap(await post({ action, nonce, signature }));
    },
    /** place an IOC order and return its fill */
    async ioc(agent: TypedSigner, action: Packable): Promise<Fill> {
      const [fill] = readFills(await this.l1(agent, action));
      return fill;
    },
  };
}
export type Exchange = ReturnType<typeof createExchange>;
