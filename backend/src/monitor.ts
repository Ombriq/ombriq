/**
 * Keeps an eye on what the desk needs to keep working: the relayer key's HYPE on HyperEVM (it pays every inbox
 * post, so without it /api/rpc, veil delivery and auto-burn all stop) and on Elysium (it pays the relayer's own
 * transactions). Low balances show in /api/health and, when ALERT_WEBHOOK_URL is set, go to a webhook once,
 * with a second message when the balance is back.
 */
import { formatEther, parseEther, type Address, type PublicClient } from "viem";

export interface OpsStatus {
  relayer: Address | null;
  /** wei, as strings; null until read or when the read failed */
  hyperEvm: string | null;
  elysium: string | null;
  /** what is running low, e.g. ["hyperEvm"] */
  low: ("hyperEvm" | "elysium")[];
  /** unix seconds of the last successful read */
  checkedAt: number | null;
}

export interface MonitorOptions {
  relayer: Address | null;
  elysium: Pick<PublicClient, "getBalance">;
  hyperEvm: Pick<PublicClient, "getBalance">;
  /** below this, a balance is low (wei) */
  minHyperEvm?: bigint;
  minElysium?: bigint;
  /** sends one alert line; defaults to a webhook POST when a URL is given */
  alert?: (text: string) => Promise<void>;
  now?: () => number;
}

export const DEFAULT_MIN_HYPEREVM = parseEther("0.05");
export const DEFAULT_MIN_ELYSIUM = parseEther("0.02");

/** A webhook sender that works with Discord (`content`), Slack (`text`) and most generic receivers. */
export function webhookAlert(url: string, name = "desk"): (text: string) => Promise<void> {
  return async (text) => {
    await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ content: `[${name}] ${text}`, text: `[${name}] ${text}` }),
      signal: AbortSignal.timeout(8000),
    });
  };
}

export function createMonitor(o: MonitorOptions) {
  const minL1 = o.minHyperEvm ?? DEFAULT_MIN_HYPEREVM;
  const minL2 = o.minElysium ?? DEFAULT_MIN_ELYSIUM;
  const now = o.now ?? (() => Math.floor(Date.now() / 1000));
  let status: OpsStatus = { relayer: o.relayer, hyperEvm: null, elysium: null, low: [], checkedAt: null };
  const alerted = new Set<string>();

  const say = async (text: string) => {
    console.warn(`ops: ${text}`);
    if (o.alert) await o.alert(text).catch((e) => console.warn(`ops alert failed: ${(e as Error).message}`));
  };

  /** One check: read both balances, update the status, alert on a change. */
  async function check(): Promise<OpsStatus> {
    if (!o.relayer) return status;
    const [l1, l2] = await Promise.all([o.hyperEvm.getBalance({ address: o.relayer }).catch(() => null), o.elysium.getBalance({ address: o.relayer }).catch(() => null)]);
    const low: OpsStatus["low"] = [];
    if (l1 !== null && l1 < minL1) low.push("hyperEvm");
    if (l2 !== null && l2 < minL2) low.push("elysium");
    status = {
      relayer: o.relayer,
      hyperEvm: l1 === null ? status.hyperEvm : l1.toString(),
      elysium: l2 === null ? status.elysium : l2.toString(),
      low,
      checkedAt: l1 !== null || l2 !== null ? now() : status.checkedAt,
    };
    for (const [k, bal, min, where] of [
      ["hyperEvm", l1, minL1, "HyperEVM (pays every inbox post: /api/rpc, veil delivery and burns stop without it)"],
      ["elysium", l2, minL2, "Elysium (pays the relayer's own transactions)"],
    ] as const) {
      if (bal === null) continue;
      if (bal < min && !alerted.has(k)) {
        alerted.add(k);
        await say(`relayer ${o.relayer} is low on HYPE on ${where}: ${formatEther(bal)} HYPE left, top it up above ${formatEther(min)}.`);
      } else if (bal >= min && alerted.has(k)) {
        alerted.delete(k);
        await say(`relayer HYPE on ${k === "hyperEvm" ? "HyperEVM" : "Elysium"} is back to ${formatEther(bal)}.`);
      }
    }
    return status;
  }

  return { check, status: () => status };
}
