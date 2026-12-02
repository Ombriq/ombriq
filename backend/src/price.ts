import {
  BaseError,
  ContractFunctionRevertedError,
  ContractFunctionZeroDataError,
  erc20Abi,
  getAddress,
  parseAbi,
  stringToHex,
  zeroAddress,
  type Address,
  type PublicClient,
} from "viem";
import { MontraLensAbi, MontraRegistryAbi } from "./abi/Montra.ts";
import { ELYSIUM_ADDRESSES } from "./elysium.ts";

/**
 * Reference prices read straight from Elysium. No third-party price API.
 *  - "montra": a token launched on Montra, priced from its Uniswap v4 pool through Montra's LaunchLens
 *              (the lens address is read from Montra's registry, never typed in).
 */

export interface PriceQuote {
  token: Address;
  /** the pool's other side: an ERC-20, or "HYPE" for native HYPE */
  quote: Address | "HYPE";
  /** price of 1 whole token in whole quote units */
  price: number;
  source: string;
  blockNumber: string;
}

export type PriceSource = { kind: "montra"; address: Address };

export function parseSource(s: string): PriceSource {
  const m = /^montra:(0x[0-9a-fA-F]{40})$/.exec(s);
  if (!m) throw new Error("source must look like montra:0xToken (a token launched on Montra)");
  return { kind: "montra", address: getAddress(m[1]) };
}

async function decimals(client: PublicClient, token: Address): Promise<number> {
  if (token === zeroAddress) return 18;
  return client.readContract({ address: token, abi: erc20Abi, functionName: "decimals" });
}

const lensCache = new WeakMap<PublicClient, Promise<Address>>();
function montraLens(client: PublicClient): Promise<Address> {
  let p = lensCache.get(client);
  if (!p) {
    p = client.readContract({ address: ELYSIUM_ADDRESSES.montraRegistry, abi: MontraRegistryAbi, functionName: "get", args: [stringToHex("lens", { size: 32 })] });
    lensCache.set(client, p);
    p.catch(() => lensCache.delete(client));
  }
  return p;
}

export async function readPrice(client: PublicClient, token: Address, src: PriceSource): Promise<PriceQuote> {
  const blockNumber = await client.getBlockNumber();
  token = getAddress(token);
  if (src.address !== token) throw new Error("source token differs from the token priced");
  const lens = await montraLens(client);
  const view = await client.readContract({ address: lens, abi: MontraLensAbi, functionName: "tokenView", args: [token] });
  const { currency0, currency1 } = view.key;
  if (token !== getAddress(currency0) && token !== getAddress(currency1)) throw new Error("token is not in its Montra pool");
  const [d0, d1] = await Promise.all([decimals(client, currency0), decimals(client, currency1)]);
  // price of currency0 in currency1, adjusted for decimals
  const sqrt = Number(view.sqrtPriceX96) / 2 ** 96;
  const p0in1 = sqrt * sqrt * 10 ** (d0 - d1);
  const isToken0 = token === getAddress(currency0);
  const other = isToken0 ? currency1 : currency0;
  return {
    token,
    quote: other === zeroAddress ? "HYPE" : getAddress(other),
    price: isToken0 ? p0in1 : 1 / p0in1,
    source: `montra:${token}`,
    blockNumber: blockNumber.toString(),
  };
}

const permitProbeAbi = parseAbi([
  "function nonces(address) view returns (uint256)",
  "function DOMAIN_SEPARATOR() view returns (bytes32)",
]);

export interface TokenInfo {
  address: Address;
  isContract: boolean;
  name: string | null;
  symbol: string | null;
  decimals: number | null;
  totalSupply: string | null;
  /** Has EIP-2612 permit (needed for gasless veil-delivery deposits). */
  permit: boolean;
  blockNumber: string;
}

/** Basic ERC-20 facts read from chain, for checking an address before trusting it. */
export async function readTokenInfo(client: PublicClient, address: Address): Promise<TokenInfo> {
  address = getAddress(address);
  // A revert (or no such function) means "not supported": null. A network error is rethrown, so the
  // request fails and nothing wrong gets cached (e.g. permit:false during an RPC outage).
  const read = <T>(p: Promise<T>) =>
    p.then(
      (v) => v,
      (e) => {
        const reverted = e instanceof BaseError && !!e.walk((x) => x instanceof ContractFunctionRevertedError || x instanceof ContractFunctionZeroDataError);
        if (reverted) return null;
        throw e;
      },
    );
  // code and every field in one parallel round (reads on a non-contract simply come back null)
  // Reads use "latest" rather than pinning a block number: load-balanced RPCs can lag a block behind and
  // reject a number they haven't seen yet ("unsupported block number").
  const [blockNumber, code, name, symbol, dec, supply, nonce, sep] = await Promise.all([
        client.getBlockNumber(),
        client.getCode({ address }),
        read(client.readContract({ address, abi: erc20Abi, functionName: "name" })),
        read(client.readContract({ address, abi: erc20Abi, functionName: "symbol" })),
        read(client.readContract({ address, abi: erc20Abi, functionName: "decimals" })),
        read(client.readContract({ address, abi: erc20Abi, functionName: "totalSupply" })),
        read(client.readContract({ address, abi: permitProbeAbi, functionName: "nonces", args: [address] })),
        read(client.readContract({ address, abi: permitProbeAbi, functionName: "DOMAIN_SEPARATOR" })),
      ]);
  const isContract = !!code && code !== "0x";
  return {
    address,
    isContract,
    name,
    symbol,
    decimals: dec,
    totalSupply: supply === null ? null : supply.toString(),
    permit: nonce !== null && sep !== null,
    blockNumber: blockNumber.toString(),
  };
}
