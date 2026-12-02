import { dropZeros, trimEnd } from "../lib/text.ts";
/** Number formats for the room: dense, honest, readable at a glance. */

const SUB = "₀₁₂₃₄₅₆₇₈₉";
const sub = (n: number) => String(n).replace(/\d/g, (d) => SUB[Number(d)]);

/** A price: tiny ones as $0.0₄1079 (four zeros after the point), others to sensible precision. */
export function price(n: number | null | undefined, unit = "$"): string {
  if (n === null || n === undefined || !Number.isFinite(n)) return "–";
  if (n === 0) return `${unit}0`;
  if (n >= 1000) return `${unit}${n.toLocaleString("en-US", { maximumFractionDigits: 0 })}`;
  if (n >= 1) return `${unit}${n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  if (n >= 0.01) return `${unit}${dropZeros(n.toPrecision(4))}`;
  const zeros = Math.floor(-Math.log10(n)) - 1; // 0.000012 -> 4
  const digits = trimEnd(Math.round(n * 10 ** (zeros + 4)).toString().slice(0, 4), "0") || "0";
  return zeros >= 3 ? `${unit}0.0${sub(zeros)}${digits}` : `${unit}${n.toPrecision(3)}`;
}

/** $950, $12.4K, $3.1M, $2.0B */
export function usd(n: number | null | undefined): string {
  if (n === null || n === undefined || !Number.isFinite(n)) return "–";
  const a = Math.abs(n);
  if (a >= 1e9) return `$${(n / 1e9).toFixed(1)}B`;
  if (a >= 1e6) return `$${(n / 1e6).toFixed(1)}M`;
  if (a >= 1e3) return `$${(n / 1e3).toFixed(1)}K`;
  return `$${n.toFixed(0)}`;
}

/** 1.2K, 340 */
export function count(n: number | null | undefined): string {
  if (n === null || n === undefined || !Number.isFinite(n)) return "–";
  return n >= 1e4 ? `${(n / 1e3).toFixed(1)}K` : n.toLocaleString("en-US");
}

/** +12.3% / -4.0%, with its direction for colouring */
export function pct(n: number | null | undefined): { text: string; dir: "up" | "down" | "flat" } {
  if (n === null || n === undefined || !Number.isFinite(n)) return { text: "–", dir: "flat" };
  const t = `${n > 0 ? "+" : ""}${Math.abs(n) >= 100 ? n.toFixed(0) : n.toFixed(1)}%`;
  return { text: t, dir: n > 0.05 ? "up" : n < -0.05 ? "down" : "flat" };
}

/** How long ago, short: 42s, 7m, 3h, 2d */
export function ago(ms: number | null | undefined, now = Date.now()): string {
  if (!ms) return "–";
  const s = Math.max(0, Math.floor((now - ms) / 1000));
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m`;
  if (s < 86400) return `${Math.floor(s / 3600)}h`;
  return `${Math.floor(s / 86400)}d`;
}

/** Time left, short: 45m, 3h 10m */
export function left(sec: number): string {
  if (sec <= 0) return "closed";
  if (sec < 3600) return `${Math.max(1, Math.floor(sec / 60))}m`;
  return `${Math.floor(sec / 3600)}h ${Math.floor((sec % 3600) / 60)}m`;
}
