import { useState } from "react";
import { formatEther, getAddress, isAddress, parseAbi, parseEther, type Address, type Hex } from "viem";
import { useAccount } from "wagmi";
import { api } from "../lib/api.ts";
import { connectWallet, EXPLORER, explorerTx, hyperEvmClient, publicClient, waitLanded } from "../lib/chain.ts";
import { Err, short, useAction, usePoll } from "../lib/ui.tsx";

const INBOX_ABI = parseAbi(["function depositEth() payable returns (uint256)"]);
const ARBSYS = "0x0000000000000000000000000000000000000064" as Address;
const ARBSYS_ABI = parseAbi(["function withdrawEth(address destination) payable returns (uint256)"]);
/** left on HyperEVM for gas, including the claim of a withdrawal a day later */
const KEEP_L1 = parseEther("0.01");

const fmt = (v: bigint | null | undefined) => (v === null || v === undefined ? "…" : Number(formatEther(v)).toLocaleString("en-US", { maximumFractionDigits: 4 }));

/**
 * /bridge — HYPE onto Elysium and back, through Elysium's own bridge. Nothing here holds funds: each step is a
 * transaction from the visitor's wallet.
 *  - In: `depositEth()` on Elysium's inbox on HyperEVM; the same address is credited on Elysium within seconds.
 *  - Out: `withdrawEth(destination)` on Elysium's ArbSys; claimable on HyperEVM after the rollup's challenge
 *    period (about a day).
 */
export function Bridge() {
  const { address } = useAccount();
  const [dir, setDir] = useState<"in" | "out">("in");
  const [amount, setAmount] = useState("");
  const [dest, setDest] = useState("");
  const [done, setDone] = useState<{ hash: Hex; url: string; note: string } | null>(null);

  const balances = usePoll(
    async () => {
      if (!address) return null;
      const [l1, l2] = await Promise.all([hyperEvmClient(), publicClient()]);
      const [onL1, onL2, code] = await Promise.all([l1.getBalance({ address }), l2.getBalance({ address }), l1.getCode({ address })]);
      return { onL1, onL2, smart: !!code && code !== "0x" };
    },
    10_000,
    [address],
  );
  const b = balances.data;

  let wei: bigint | null = null;
  try {
    wei = amount.trim() ? parseEther(amount.trim()) : null;
  } catch {
    wei = null;
  }

  const deposit = useAction(async () => {
    if (!wei || wei <= 0n) throw new Error("Enter an amount of HYPE.");
    const cfg = await api.config();
    const inbox = cfg.network?.hyperEvm.inbox;
    const l1Id = cfg.network?.hyperEvm.chainId ?? 999;
    if (!inbox) throw new Error("The bridge isn't configured on this server.");
    const { wallet, account } = await connectWallet(l1Id);
    const l1 = await hyperEvmClient();
    const [code, bal] = await Promise.all([l1.getCode({ address: account }), l1.getBalance({ address: account })]);
    // the rollup's bridge credits a deposit from an account with code to an address no key controls
    if (code && code !== "0x") throw new Error("Deposit from a plain wallet: a smart or delegated wallet's deposit would be credited to an address no key controls.");
    if (bal < wei + KEEP_L1) throw new Error(`Keep about 0.01 HYPE on HyperEVM for gas. You can deposit up to ${fmt(bal > KEEP_L1 ? bal - KEEP_L1 : 0n)} HYPE.`);
    const hash = await wallet.writeContract({ address: inbox, abi: INBOX_ABI, functionName: "depositEth", value: wei });
    await l1.waitForTransactionReceipt({ hash, timeout: 120_000 });
    setDone({ hash, url: `${cfg.network?.hyperEvm.explorer ?? "https://hyperevmscan.io"}/tx/${hash}`, note: "Deposited on HyperEVM. It shows on Elysium at the same address within seconds." });
    setAmount("");
  });

  const withdraw = useAction(async () => {
    if (!wei || wei <= 0n) throw new Error("Enter an amount of HYPE.");
    const { wallet, account } = await connectWallet();
    const to = dest.trim() ? (isAddress(dest.trim()) ? getAddress(dest.trim()) : null) : account;
    if (!to) throw new Error("The destination isn't a valid address.");
    const c = await publicClient();
    const hash = await wallet.writeContract({ address: ARBSYS, abi: ARBSYS_ABI, functionName: "withdrawEth", args: [to], value: wei });
    await waitLanded(c, hash);
    setDone({ hash, url: explorerTx(hash), note: `Withdrawal started to ${short(to)}. It can be claimed on HyperEVM in about a day.` });
    setAmount("");
  });

  const act = dir === "in" ? deposit : withdraw;
  const max = dir === "in" ? (b ? (b.onL1 > KEEP_L1 ? b.onL1 - KEEP_L1 : 0n) : null) : b ? b.onL2 : null;

  return (
    <div className="doc bridge">
      <span className="label">Bridge</span>
      <h1>
        Cross to Elysium <span className="copper">in one signature.</span>
      </h1>
      <p className="lede">
        Elysium is a rollup on HyperEVM, Hyperliquid's EVM, with HYPE as gas. A deposit into its inbox on HyperEVM arrives on Elysium at the same
        address within seconds. Leaving takes about a day: the rollup's challenge period, then a claim on HyperEVM.
      </p>

      <section className="card bridge-card">
        <div className="seg" role="tablist" aria-label="Direction">
          <button role="tab" aria-selected={dir === "in"} className={dir === "in" ? "on" : ""} onClick={() => setDir("in")}>
            HyperEVM → Elysium
          </button>
          <button role="tab" aria-selected={dir === "out"} className={dir === "out" ? "on" : ""} onClick={() => setDir("out")}>
            Elysium → HyperEVM
          </button>
        </div>

        <div className="bridge-bal">
          <div>
            <span className="muted small">On HyperEVM</span>
            <b className="mono">{address ? fmt(b?.onL1) : "—"} HYPE</b>
          </div>
          <div>
            <span className="muted small">On Elysium</span>
            <b className="mono">{address ? fmt(b?.onL2) : "—"} HYPE</b>
          </div>
        </div>

        <label className="field">
          <span>Amount (HYPE)</span>
          <div className="field-row">
            <input inputMode="decimal" placeholder="0.0" value={amount} onChange={(e) => setAmount(e.target.value)} />
            {max !== null && max > 0n && (
              <button type="button" className="btn ghost sm" onClick={() => setAmount(formatEther(max))}>
                Max
              </button>
            )}
          </div>
        </label>
        {dir === "out" && (
          <label className="field">
            <span>Destination on HyperEVM (optional; defaults to your wallet)</span>
            <input className="mono" placeholder="0x…" value={dest} onChange={(e) => setDest(e.target.value)} />
          </label>
        )}

        {b?.smart && dir === "in" && <p className="warn small">This wallet has code on HyperEVM. Deposit from a plain wallet instead.</p>}

        <button className="btn primary" disabled={act.busy || !wei} onClick={() => act.run()}>
          {act.busy ? (dir === "in" ? "Depositing…" : "Withdrawing…") : address ? (dir === "in" ? "Deposit to Elysium" : "Withdraw to HyperEVM") : "Connect wallet"}
        </button>
        <Err msg={act.error} />
        {done && (
          <p className="ok small">
            {done.note}{" "}
            <a href={done.url} target="_blank" rel="noreferrer">
              View transaction ↗
            </a>
          </p>
        )}
        <p className="muted small">
          {dir === "in"
            ? "Fee: HyperEVM gas only. Keep about 0.01 HYPE on HyperEVM: it pays gas there, including the claim of a withdrawal later."
            : "Fee: Elysium gas. Once the challenge period is over, claim it on HyperEVM from your wallet (Montra's bridge page lists claimable withdrawals)."}
        </p>
      </section>

      <section className="doc-grid">
        <article>
          <h3>HYPE on Hyperliquid?</h3>
          <p>HYPE in your Hyperliquid trading account is on HyperCore. Move it to HyperEVM in Hyperliquid's app first, to this same wallet, then deposit here.</p>
        </article>
        <article>
          <h3>From another chain</h3>
          <p>
            Bring ETH, USDC or USDT to HyperEVM as HYPE with a fast bridge such as{" "}
            <a href="https://relay.link" target="_blank" rel="noreferrer">
              Relay
            </a>
            , to your own wallet, then deposit here. Never send from an exchange straight to the bridge: the exchange's address would be credited.
          </p>
        </article>
        <article>
          <h3>Need it out sooner?</h3>
          <p>
            A fast bridge gets HYPE back to HyperEVM in minutes for a fee. Claimable withdrawals of the canonical bridge are listed on{" "}
            <a href="https://montramarkets.xyz/bridge" target="_blank" rel="noreferrer">
              Montra's bridge
            </a>
            .
          </p>
        </article>
        <article>
          <h3>See it on chain</h3>
          <p>
            Every step is a transaction from your wallet:{" "}
            <a href={EXPLORER} target="_blank" rel="noreferrer">
              Elysium explorer
            </a>{" "}
            ·{" "}
            <a href="https://hyperevmscan.io" target="_blank" rel="noreferrer">
              HyperEVMScan
            </a>
            .
          </p>
        </article>
      </section>
    </div>
  );
}
