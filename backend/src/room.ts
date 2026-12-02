/**
 * The private room: requests only makers holding enough of the platform token can see and quote.
 *
 * A maker signs one plain message with their wallet. The desk checks the signature and their balance of the
 * platform token on Elysium, then hands back a pass good for a few hours. The pass carries no secret of the
 * maker's: it is the address, an expiry and an HMAC only this server can make. A pass from before a restart
 * simply stops working, and the maker signs again.
 *
 * What the room hides is the request itself (token, size, side) from everyone without a pass. Prices were never
 * visible to anyone but the requester.
 */
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { formatUnits, getAddress, isAddress, parseUnits, type Address, type Hex } from "viem";

/** The exact text a maker signs for a pass (the site and the SDK build the same). */
export const roomMessage = (address: Address, issuedAt: number) => `Ombriq private room\nWallet: ${getAddress(address)}\nIssued: ${issuedAt}`;

export interface RoomOptions {
  /** the platform token, and how much of it (whole tokens) a maker must hold; either null turns the room off */
  token: Address | null;
  minWhole: string | null;
  decimals?: number;
  balanceOf: (holder: Address) => Promise<bigint>;
  /** is `signature` the wallet's over `message`? (plain wallets offline, smart wallets on-chain) */
  verify: (address: Address, message: string, signature: Hex) => Promise<boolean>;
  now: () => number;
  /** seconds a pass lasts; default 6 hours */
  ttl?: number;
  secret?: Buffer;
}

export class RoomError extends Error {
  status: 400 | 403;
  constructor(status: 400 | 403, message: string) {
    super(message);
    this.status = status;
  }
}

/** How far the signed time may be from the server's clock, either way. */
const SKEW = 10 * 60;

export function createRoom(o: RoomOptions) {
  const secret = o.secret ?? randomBytes(32);
  const ttl = o.ttl ?? 6 * 60 * 60;
  const decimals = o.decimals ?? 18;
  const min = o.token && o.minWhole && /^\d+(\.\d+)?$/.test(o.minWhole) ? parseUnits(o.minWhole, decimals) : null;
  const enabled = !!o.token && min !== null && min > 0n;
  const mac = (body: string) => createHmac("sha256", secret).update(body).digest("base64url");

  return {
    enabled,
    /** what the room asks, for /health and error messages */
    info: () => (enabled ? { enabled: true, token: o.token, minHolding: formatUnits(min!, decimals) } : { enabled: false, token: null, minHolding: null }),

    /** Check a signed request for a pass; throws RoomError with what is wrong. */
    async issue(body: { address?: unknown; issuedAt?: unknown; signature?: unknown }): Promise<{ pass: string; address: Address; expiresAt: number }> {
      if (!enabled) throw new RoomError(400, "the private room isn't open on this desk");
      const { address, issuedAt, signature } = body;
      if (typeof address !== "string" || !isAddress(address)) throw new RoomError(400, "address must be a wallet address");
      if (typeof issuedAt !== "number" || !Number.isInteger(issuedAt)) throw new RoomError(400, "issuedAt must be unix seconds");
      if (Math.abs(o.now() - issuedAt) > SKEW) throw new RoomError(400, "the signed time is too far from now; sign again");
      if (typeof signature !== "string" || !/^0x[0-9a-fA-F]+$/.test(signature)) throw new RoomError(400, "signature must be hex");
      const who = getAddress(address);
      const ok = await o.verify(who, roomMessage(who, issuedAt), signature as Hex).catch(() => false);
      if (!ok) throw new RoomError(403, "the signature isn't this wallet's");
      const held = await o.balanceOf(who).catch(() => {
        throw new RoomError(400, "couldn't read the wallet's balance right now; try again");
      });
      if (held < min!) throw new RoomError(403, `the private room is for wallets holding at least ${formatUnits(min!, decimals)}; this one holds ${formatUnits(held, decimals)}`);
      const expiresAt = o.now() + ttl;
      const bodyStr = `${who.toLowerCase()}.${expiresAt}`;
      return { pass: `${bodyStr}.${mac(bodyStr)}`, address: who, expiresAt };
    },

    /** The wallet a pass was issued to, while it is valid; null for anything else. */
    check(pass: string | undefined | null): Address | null {
      if (!enabled || !pass) return null;
      const m = /^(0x[0-9a-f]{40})\.(\d{1,12})\.([\w-]{43})$/.exec(pass);
      if (!m) return null;
      const [, addr, exp, tag] = m;
      if (Number(exp) <= o.now()) return null;
      const want = Buffer.from(mac(`${addr}.${exp}`));
      const got = Buffer.from(tag);
      if (want.length !== got.length || !timingSafeEqual(want, got)) return null;
      return getAddress(addr);
    },
  };
}

export type Room = ReturnType<typeof createRoom>;
