import { useEffect, useMemo, useState } from "react";
import { createWalletClient, erc20Abi, formatUnits, getAddress, http, isAddress, parseUnits, zeroAddress, type Address, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { api, type ServerConfig } from "../lib/api.ts";
import { chainFor, connectWallet, explorerAddr, explorerTx, publicClient, tokenInfo, waitLanded, type TokenInfo } from "../lib/chain.ts";
import { GHOST_GAS, balanceOf, ghostSend, ghostSwap, launchPool, legs, minOutOf, quote, type LaunchPool, type Side } from "../lib/ghostswap.ts";
import { ghosts, type SavedGhost } from "../lib/ghosts.ts";
import { allMarkets } from "../lib/tokens.ts";
import { Copy, Err, short, useAction } from "../lib/ui.tsx";

const SLIPPAGE_BPS = 100; // 1%
const HYPE = zeroAddress as Address;
const fmt = (v: bigint | null | undefined, d: number, max = 6) => (v == null ? "…" : Number(formatUnits(v, d)).toLocaleString("en-US", { maximumFractionDigits: max }));

/** A wallet client for a ghost key, on Elysium through the desk's RPC (which posts into Elysium's inbox). */
function ghostClient(cfg: ServerConfig, key: Hex) {
  const chain = chainFor(cfg);
  return createWalletClient({ chain, account: privateKeyToAccount(key), transport: http(chain.rpcUrls.default.http[0]) });
}

/**
 * /swap — Ghost swap: buy or sell a Montra launch from a one-time wallet made in this browser. Your main wallet
 * only sends it what it spends; the trade, and what it buys, live on the veil wallet.
 */
export function Swap() {
  const [cfg, setCfg] = useState<ServerConfig | null>(null);
  const [hot, setHot] = useState<{ symbol: string; address: Address }[]>([]);
  useEffect(() => {
    api.config().then(setCfg, () => {});
    api.markets().then((rows) => setHot(rows.filter((r) => r.trending).map((r) => ({ symbol: r.symbol, address: getAddress(r.address) }))), () => {});
  }, []);
  const montra = cfg?.network?.montra ?? null;

  // crypto launches only: a ghost swap trades a token on its own Montra pool (KNTQ is a pair asset, not a launch)
  const choices = useMemo(() => {
    const fixed = allMarkets().filter((m) => m.kind === "crypto" && m.symbol !== "KNTQ").map((m) => ({ symbol: m.symbol, address: m.address }));
    const seen = new Set(fixed.map((m) => m.address.toLowerCase()));
    return [...fixed, ...hot.filter((h) => !seen.has(h.address.toLowerCase()))];
  }, [hot]);

  const [side, setSide] = useState<Side>("buy");
  const [picked, setPicked] = useState<string>("");
  const [custom, setCustom] = useState("");
  const pastes = picked === "custom";
  const token: Address | null = pastes ? (isAddress(custom.trim()) ? getAddress(custom.trim()) : null) : ((picked as Address) || choices[0]?.address || null);
  const [pool, setPool] = useState<LaunchPool | null>(null);
  const [poolErr, setPoolErr] = useState<string | null>(null);
  const [tok, setTok] = useState<TokenInfo | null>(null);
  const [pairTok, setPairTok] = useState<TokenInfo | null>(null);

  useEffect(() => {
    setPool(null);
    setPoolErr(null);
    setTok(null);
    setPairTok(null);
    if (!token || !montra?.lens) return;
    let alive = true;
    (async () => {
      const c = await publicClient();
      const p = await launchPool(c, montra.lens!, token);
      const [t, pt] = await Promise.all([tokenInfo(token), tokenInfo(p.pair)]);
      if (alive) (setPool(p), setTok(t), setPairTok(pt));
    })().catch((e) => alive && setPoolErr((e as Error).message));
    return () => {
      alive = false;
    };
  }, [token, montra?.lens]);

  const inTok = side === "buy" ? pairTok : tok;
  const outTok = side === "buy" ? tok : pairTok;
  const [amount, setAmount] = useState("");
  let wei: bigint | null = null;
  try {
    wei = inTok && amount.trim() ? parseUnits(amount.trim(), inTok.decimals) : null;
  } catch {
    wei = null;
  }

  const [quoted, setQuoted] = useState<bigint | null>(null);
  useEffect(() => {
    setQuoted(null);
    if (!pool || !wei || wei <= 0n || !montra?.router) return;
    let alive = true;
    const t = setTimeout(async () => {
      try {
        const q = await quote(await publicClient(), montra.router!, pool, side, wei!);
        if (alive) setQuoted(q);
      } catch {
        if (alive) setQuoted(null);
      }
    }, 350);
    return () => {
      alive = false;
      clearTimeout(t);
    };
  }, [pool, side, wei?.toString(), montra?.router]);

  const [list, setList] = useState<SavedGhost[]>(() => ghosts.list());
  const [useGhost, setUseGhost] = useState<string>("new");
  const [step, setStep] = useState<string | null>(null);
  const [done, setDone] = useState<{ hash: Hex; ghost: Address } | null>(null);

  const run = useAction(async () => {
    if (!cfg || !montra?.router || !pool || !inTok || !outTok) throw new Error("Pick a Montra launch first.");
    if (!wei || wei <= 0n) throw new Error("Enter an amount.");
    const c = await publicClient();
    const q = await quote(c, montra.router, pool, side, wei);
    if (q <= 0n) throw new Error("The pool can't fill this size.");
    const g = useGhost === "new" ? ghosts.create() : list.find((x) => x.address === useGhost);
    if (!g) throw new Error("That veil wallet isn't in this browser anymore.");
    setList(ghosts.list());
    const tokenIn = legs(pool, side).tokenIn;

    // 1. top the ghost up from the main wallet: what it spends (minus what it holds), plus gas
    setStep("funding the veil wallet from your wallet");
    const [haveIn, haveGas] = await Promise.all([balanceOf(c, tokenIn, g.address), balanceOf(c, HYPE, g.address)]);
    const needIn = tokenIn === HYPE ? (wei + GHOST_GAS > haveIn ? wei + GHOST_GAS - haveIn : 0n) : wei > haveIn ? wei - haveIn : 0n;
    const needGas = tokenIn === HYPE ? 0n : haveGas < GHOST_GAS ? GHOST_GAS - haveGas : 0n;
    if (needIn > 0n || needGas > 0n) {
      const { wallet } = await connectWallet();
      if (tokenIn !== HYPE && needIn > 0n) {
        const h = await wallet.writeContract({ address: tokenIn, abi: erc20Abi, functionName: "transfer", args: [g.address, needIn] });
        await waitLanded(c, h);
      }
      const hype = tokenIn === HYPE ? needIn : needGas;
      if (hype > 0n) await waitLanded(c, await wallet.sendTransaction({ to: g.address, value: hype }));
    }

    // 2. the veil wallet trades on the token's own Montra pool
    const hash = await ghostSwap({
      client: c,
      ghost: ghostClient(cfg, g.key),
      router: montra.router,
      pool,
      side,
      amountIn: wei,
      minOut: minOutOf(q, SLIPPAGE_BPS),
      wait: (h) => waitLanded(c, h),
      onStep: setStep,
    });
    ghosts.remember(g.address, pool.token);
    setList(ghosts.list());
    setUseGhost(g.address);
    setDone({ hash, ghost: g.address });
    setStep(null);
    setAmount("");
  });

  const ready = !!(cfg && montra?.router && montra?.lens);
  return (
    <div className="doc bridge">
      <span className="label">Veil swap</span>
      <h1>
        Swap from a burner. <span className="copper">Keep your main clean.</span>
      </h1>
      <p className="lede">
        Buy or sell any Montra launch from a one-time wallet made in your browser. Your main wallet only tops it up with what it spends; the trade and the
        tokens it buys stay on the veil wallet. Gas on Elysium is a fraction of a cent.
      </p>

      <section className="card bridge-card">
        {!ready && <p className="muted small">{cfg ? "Veil swaps aren't available on this server." : "Loading…"}</p>}
        <div className="seg" role="tablist" aria-label="Side">
          <button role="tab" aria-selected={side === "buy"} className={side === "buy" ? "on" : ""} onClick={() => setSide("buy")}>
            Buy
          </button>
          <button role="tab" aria-selected={side === "sell"} className={side === "sell" ? "on" : ""} onClick={() => setSide("sell")}>
            Sell
          </button>
        </div>

        <label className="field">
          <span>Token (a Montra launch)</span>
          <select value={pastes ? "custom" : (token ?? "")} onChange={(e) => setPicked(e.target.value)}>
            {choices.map((c) => (
              <option key={c.address} value={c.address}>
                {c.symbol}
              </option>
            ))}
            <option value="custom">Paste an address…</option>
          </select>
        </label>
        {pastes && (
          <label className="field">
            <span>Token address (any Montra launch)</span>
            <input className="mono" placeholder="0x…" value={custom} onChange={(e) => setCustom(e.target.value)} />
          </label>
        )}
        {poolErr && <p className="warn small">{poolErr}</p>}
        {pool && tok && pairTok && (
          <p className="muted small">
            {tok.symbol} trades against {pairTok.symbol} on its Montra pool.
          </p>
        )}

        <label className="field">
          <span>{side === "buy" ? `Spend (${inTok?.symbol ?? "…"})` : `Sell (${inTok?.symbol ?? "…"})`}</span>
          <input inputMode="decimal" placeholder="0.0" value={amount} onChange={(e) => setAmount(e.target.value)} />
        </label>
        <div className="bridge-bal">
          <div>
            <span className="muted small">You get about</span>
            <b className="mono">
              {quoted !== null && outTok ? `${fmt(quoted, outTok.decimals)} ${outTok.symbol}` : "—"}
            </b>
          </div>
          <div>
            <span className="muted small">Minimum (1% slippage)</span>
            <b className="mono">{quoted !== null && outTok ? fmt(minOutOf(quoted, SLIPPAGE_BPS), outTok.decimals) : "—"}</b>
          </div>
        </div>

        <label className="field">
          <span>Veil wallet</span>
          <select value={useGhost} onChange={(e) => setUseGhost(e.target.value)}>
            <option value="new">A new one-time wallet</option>
            {list.map((g) => (
              <option key={g.address} value={g.address}>
                {short(g.address)} · made {new Date(g.createdAt).toISOString().slice(0, 10)}
              </option>
            ))}
          </select>
        </label>

        <button className="btn primary" disabled={!ready || run.busy || !pool || !wei} onClick={() => run.run()}>
          {run.busy ? (step ? `${step[0].toUpperCase()}${step.slice(1)}…` : "Working…") : side === "buy" ? `Buy ${tok?.symbol ?? ""} through the veil` : `Sell ${tok?.symbol ?? ""} through the veil`}
        </button>
        <Err msg={run.error} />
        {done && (
          <p className="ok small">
            Done. The veil wallet {short(done.ghost)} holds the result.{" "}
            <a href={explorerTx(done.hash)} target="_blank" rel="noreferrer">
              View the swap ↗
            </a>
          </p>
        )}
        <p className="muted small">
          Your wallet signs one or two transfers to the veil wallet (what it spends, plus 0.005 HYPE for its gas). The veil wallet then signs the
          trade itself, in this browser. Each step waits for Elysium, usually under 30 seconds.
        </p>
      </section>

      {list.length > 0 && <GhostList list={list} cfg={cfg} onChange={() => setList(ghosts.list())} />}

      <section className="doc-grid">
        <article>
          <h3>What stays off your wallet</h3>
          <p>The trade and the tokens it buys. Your main wallet never touches the pool, and the tokens never show in its history or holdings.</p>
        </article>
        <article>
          <h3>What is still public</h3>
          <p>
            The top-up from your wallet into the veil wallet. Anyone who looks at the veil wallet can see where its money came from. Wait a while,
            and fund it in round amounts, to make that link less obvious.
          </p>
        </article>
        <article>
          <h3>The key is in this browser</h3>
          <p>Each veil wallet's key lives only here. Export it to keep it, or import it into a wallet app. Clearing this site's data loses it.</p>
        </article>
        <article>
          <h3>Whale size? Go dark</h3>
          <p>
            Whale size gets wrecked by pool slippage. Take it to the <a href="/otc">dark pool</a> instead: one fixed price, and veil delivery for sellers.
          </p>
        </article>
      </section>
    </div>
  );
}

function GhostList({ list, cfg, onChange }: { list: SavedGhost[]; cfg: ServerConfig | null; onChange: () => void }) {
  return (
    <section className="card bridge-card">
      <h3 style={{ margin: 0 }}>Your veil wallets</h3>
      {list.map((g) => (
        <GhostRow key={g.address} g={g} cfg={cfg} onChange={onChange} />
      ))}
    </section>
  );
}

function GhostRow({ g, cfg, onChange }: { g: SavedGhost; cfg: ServerConfig | null; onChange: () => void }) {
  const [bals, setBals] = useState<{ asset: Address; symbol: string; decimals: number; v: bigint }[] | null>(null);
  const [showKey, setShowKey] = useState(false);
  const [to, setTo] = useState("");
  const [asset, setAsset] = useState<Address>(HYPE);
  const load = async () => {
    const c = await publicClient();
    const assets = [HYPE, ...g.tokens];
    const out = await Promise.all(
      assets.map(async (a) => {
        const [t, v] = await Promise.all([tokenInfo(a), balanceOf(c, a, g.address)]);
        return { asset: a, symbol: t.symbol, decimals: t.decimals, v };
      }),
    );
    setBals(out);
  };
  useEffect(() => {
    load().catch(() => {});
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [g.address, g.tokens.join()]);

  const send = useAction(async () => {
    if (!cfg) throw new Error("Still loading.");
    if (!isAddress(to.trim())) throw new Error("Enter the address to send to.");
    const c = await publicClient();
    const b = bals?.find((x) => x.asset === asset);
    if (!b || b.v === 0n) throw new Error("Nothing to send.");
    // HYPE: send everything but what this transfer's gas needs
    const amount = asset === HYPE ? (b.v > 200_000_000_000_000n ? b.v - 200_000_000_000_000n : 0n) : b.v;
    if (amount === 0n) throw new Error("Only gas money left on this wallet.");
    await ghostSend({ client: c, ghost: createWalletClient({ chain: chainFor(cfg), account: privateKeyToAccount(g.key), transport: http(chainFor(cfg).rpcUrls.default.http[0]) }), asset, to: getAddress(to.trim()), amount, wait: (h) => waitLanded(c, h) });
    await load();
  });

  const empty = bals !== null && bals.every((b) => b.v === 0n);
  return (
    <div className="ghost-row">
      <div className="ghost-head">
        <a className="mono" href={explorerAddr(g.address)} target="_blank" rel="noreferrer">
          {short(g.address)} ↗
        </a>
        <span className="mono small">{bals ? bals.filter((b) => b.v > 0n).map((b) => `${fmt(b.v, b.decimals, 4)} ${b.symbol}`).join(" · ") || "empty" : "…"}</span>
      </div>
      <div className="field-row">
        <select value={asset} onChange={(e) => setAsset(e.target.value as Address)}>
          {(bals ?? []).map((b) => (
            <option key={b.asset} value={b.asset}>
              {b.symbol}
            </option>
          ))}
        </select>
        <input className="mono" placeholder="Send all to 0x…" value={to} onChange={(e) => setTo(e.target.value)} />
        <button className="btn ghost sm" disabled={send.busy} onClick={() => send.run()}>
          {send.busy ? "Sending…" : "Send"}
        </button>
      </div>
      <Err msg={send.error} />
      <div className="field-row">
        <button type="button" className="btn ghost sm" onClick={() => setShowKey((v) => !v)}>
          {showKey ? "Hide key" : "Export key"}
        </button>
        {showKey && (
          <>
            <code className="mono break small">{g.key}</code>
            <Copy text={g.key} />
          </>
        )}
        {empty && (
          <button
            type="button"
            className="btn ghost sm"
            onClick={() => {
              if (confirm("Forget this empty veil wallet? Its key is deleted from this browser.")) {
                ghosts.remove(g.address);
                onChange();
              }
            }}
          >
            Forget
          </button>
        )}
      </div>
    </div>
  );
}
